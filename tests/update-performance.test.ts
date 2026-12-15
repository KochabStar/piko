import { afterAll, expect, test } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Packages } from "../src/packages.ts";
import { samePayload } from "../src/package-resolution.ts";
import { sha256 } from "../src/util.ts";
import type { Manifest, State } from "../src/types.ts";

const work = await mkdtemp(join(tmpdir(), "piko-update-performance-"));
const names = ["alpha", "beta", "gamma"];
const bytes = Buffer.from("verified portable fixture");
const hash = sha256(bytes);
afterAll(() =>
  rm(work, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }),
);

async function fixture(packageNames = names) {
  let latest = "1.0.0";
  let unavailable = false;
  let changedManifest = false;
  let relocated = false;
  const requests = new Map<string, number>();
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request): Response {
      const path = new URL(request.url).pathname;
      requests.set(path, (requests.get(path) ?? 0) + 1);
      if (path === "/index.json")
        return unavailable
          ? new Response("unavailable", { status: 503 })
          : Response.json({
              schemaVersion: 1,
              packages: Object.fromEntries(
                packageNames.map((name) => [
                  name,
                  {
                    latest,
                    versions: {
                      "1.0.0": `${name}-1.0.0.json`,
                      "1.1.0": `${name}-1.1.0.json`,
                    },
                  },
                ]),
              ),
            });
      if (path === "/file.exe") return new Response(bytes);
      if (path === "/relocated.exe") return new Response(bytes);
      const match = /^\/(alpha|beta|gamma|delta)-(1\.[01]\.0)\.json$/.exec(
        path,
      );
      if (!match) return new Response("missing", { status: 404 });
      const [, name, version] = match;
      return Response.json({
        schemaVersion: 1,
        name,
        version,
        platforms: {
          "windows-x64": {
            url: `http://127.0.0.1:${server.port}/${relocated ? "relocated.exe" : "file.exe"}`,
            sha256: changedManifest ? "0".repeat(64) : hash,
            format: "file",
            file: `${name}.exe`,
            bin: { [name!]: `${name}.exe` },
          },
        },
      });
    },
  });
  try {
    const root = await mkdtemp(join(work, "home-"));
    const packages = new Packages(root);
    await packages.addSource("main", `http://127.0.0.1:${server.port}/`);
    for (const name of packageNames) {
      await packages.install(`main/${name}`);
      await packages.use(`main/${name}@latest`);
    }
    expect(requests.get("/index.json")).toBe(1);
    requests.clear();
    return {
      packages,
      server,
      requests,
      publish() {
        latest = "1.1.0";
      },
      failSource() {
        unavailable = true;
      },
      changeManifest() {
        changedManifest = true;
      },
      relocate() {
        relocated = true;
      },
    };
  } catch (error) {
    server.stop(true);
    throw error;
  }
}

function expectSourceMetadataOnly(before: State, after: State) {
  const sources = structuredClone(after.sources);
  for (const [alias, source] of Object.entries(sources)) {
    expect(source.fetchedAt).toBeDefined();
    expect(Date.parse(source.fetchedAt!)).toBeGreaterThanOrEqual(
      Date.parse(
        before.sources[alias]?.fetchedAt ?? "1970-01-01T00:00:00.000Z",
      ),
    );
    if (before.sources[alias]?.fetchedAt === undefined) delete source.fetchedAt;
    else source.fetchedAt = before.sources[alias]!.fetchedAt;
  }
  expect({ ...after, revision: before.revision, sources }).toEqual(before);
}

test("unchanged batches refresh once and persist only source metadata without reselecting", async () => {
  const f = await fixture();
  try {
    const before = await f.packages.store.read();
    let commits = 0;
    const commit = f.packages.store.commit.bind(f.packages.store);
    f.packages.store.commit = async (...args) => {
      commits++;
      return commit(...args);
    };
    const rows = await f.packages.updateAll();
    expect(rows.map((row) => row.status)).toEqual(names.map(() => "unchanged"));
    expect(f.requests.get("/index.json")).toBe(1);
    expect(f.requests.has("/file.exe")).toBe(false);
    for (const name of names)
      expect(f.requests.get(`/${name}-1.0.0.json`)).toBe(1);
    expect(commits).toBeLessThanOrEqual(1);
    expectSourceMetadataOnly(before, await f.packages.store.read());

    f.requests.clear();
    f.publish();
    expect((await f.packages.updateAll()).map((row) => row.status)).toEqual(
      names.map(() => "updated"),
    );
    expect(f.requests.get("/index.json")).toBe(1);
    const state = await f.packages.store.read();
    expect(Object.keys(state.installs)).toHaveLength(6);
    for (const selection of Object.values(state.defaults))
      expect(state.installs[selection.id]?.version).toBe("1.1.0");

    f.requests.clear();
    const after = await f.packages.store.read();
    expect((await f.packages.updateAll()).map((row) => row.status)).toEqual(
      names.map(() => "unchanged"),
    );
    expect(f.requests.get("/index.json")).toBe(1);
    expectSourceMetadataOnly(after, await f.packages.store.read());
  } finally {
    f.server.stop(true);
  }
});

test("a failed source does not block another source in previews or updates", async () => {
  const f = await fixture();
  const other = await fixture(["delta"]);
  try {
    await f.packages.addSource(
      "other",
      `http://127.0.0.1:${other.server.port}/`,
    );
    await f.packages.install("other/delta");
    await f.packages.use("other/delta@latest");
    f.failSource();
    other.publish();
    const preview = await f.packages.updateAll(true);
    expect(preview.find((r) => r.package === "other/delta")?.candidate).toBe(
      "1.1.0",
    );
    expect(f.requests.get("/index.json")).toBe(1);
    const rows = await f.packages.updateAll();
    expect(rows.filter((r) => r.status === "failed")).toHaveLength(
      names.length,
    );
    expect(rows.find((r) => r.package === "other/delta")).toMatchObject({
      status: "updated",
      version: "1.1.0",
    });
    expect(f.requests.get("/index.json")).toBe(2);
    await f.packages.update("other/delta");
  } finally {
    f.server.stop(true);
    other.server.stop(true);
  }
});

test("source failures are shared within a batch, never fall back to stale metadata, and retry next invocation", async () => {
  const f = await fixture();
  try {
    const before = await readFile(f.packages.store.statePath, "utf8");
    f.failSource();
    expect((await f.packages.updateAll()).map((row) => row.status)).toEqual(
      names.map(() => "failed"),
    );
    expect(f.requests.get("/index.json")).toBe(1);
    expect(f.requests.size).toBe(1);
    expect(await readFile(f.packages.store.statePath, "utf8")).toBe(before);
    expect(
      (await f.packages.updateAll()).every((r) => r.status === "failed"),
    ).toBe(true);
    expect(f.requests.get("/index.json")).toBe(2);
    expect(await readFile(f.packages.store.statePath, "utf8")).toBe(before);
  } finally {
    f.server.stop(true);
  }
});

test("same-payload relocation requires identical digests and install declarations", () => {
  const manifest: Manifest = {
    schemaVersion: 1,
    name: "tool",
    version: "1.0.0",
    platforms: {
      "windows-x64": {
        url: "https://old.example/tool-1.0.0.zip",
        sha256: hash,
        format: "zip",
        bin: { tool: "tool.exe" },
      },
    },
  };
  const withPlatform = (platform: Manifest["platforms"][string]): Manifest => ({
    ...manifest,
    platforms: { "windows-x64": platform },
  });
  expect(
    samePayload(
      manifest,
      withPlatform({
        url: "https://new.example/tool-1.0.0.zip",
        sha256: hash,
        format: "zip",
        bin: { tool: "tool.exe" },
      }),
    ),
  ).toBe(true);
  expect(
    samePayload(
      manifest,
      withPlatform({
        url: "https://new.example/tool-1.0.0.zip",
        sha256: "0".repeat(64),
        format: "zip",
        bin: { tool: "tool.exe" },
      }),
    ),
  ).toBe(false);
  expect(
    samePayload(
      manifest,
      withPlatform({
        url: "https://new.example/tool-1.0.0.zip",
        sha256: hash,
        format: "zip",
        bin: { tool: "other.exe" },
      }),
    ),
  ).toBe(false);
  expect(
    samePayload(manifest, {
      ...manifest,
      version: "1.0.1",
    }),
  ).toBe(false);
});

test("a digest-identical relocation re-signs the receipt without reinstalling", async () => {
  const f = await fixture();
  try {
    const before = await f.packages.store.read();
    const id = Object.values(before.installs).find(
      (install) => install.name === "alpha",
    )!.id;
    const previous = before.installs[id]!;
    f.relocate();
    const rows = await f.packages.updateAll();
    expect(rows.map((row) => row.status)).toEqual(names.map(() => "unchanged"));
    expect(f.requests.has("/file.exe")).toBe(false);
    const after = await f.packages.store.read();
    const current = after.installs[id]!;
    expect(current.manifestHash).not.toBe(previous.manifestHash);
    expect(current.checksum).toBe(previous.checksum);
    expect(current.bins).toEqual(previous.bins);
    expect(Object.values(after.defaults).map((s) => s.id)).toEqual(
      Object.values(before.defaults).map((s) => s.id),
    );
  } finally {
    f.server.stop(true);
  }
});

test("single and batch no-op updates still reject changed manifests without changing defaults", async () => {
  const f = await fixture();
  try {
    const before = await f.packages.store.read();
    f.changeManifest();
    await expect(f.packages.update("main/alpha")).rejects.toThrow(
      "different manifest content",
    );
    f.requests.clear();
    const rows = await f.packages.updateAll();
    expect(rows.every((row) => row.status === "failed")).toBe(true);
    expect(
      rows.every(
        (row) =>
          "error" in row && row.error?.includes("different manifest content"),
      ),
    ).toBe(true);
    expect(f.requests.get("/index.json")).toBe(1);
    expectSourceMetadataOnly(before, await f.packages.store.read());
  } finally {
    f.server.stop(true);
  }
});
