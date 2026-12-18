import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { scriptReviewText, scriptSelection } from "../src/npm-review.ts";
import { readNpmGraph } from "../src/scripts.ts";

const choices = ["tool", "dependency"].map((name) => ({
  name,
  path: "node_modules/" + name,
  version: "1.0.0",
  resolved: `https://registry.invalid/${name}.tgz?secret=hidden`,
  integrity: "sha512-fixture",
  binding: name + "-binding",
  events: { postinstall: "node build.cjs" },
}));

test("interactive npm review defaults to skip and requires specific choices for multiple packages", () => {
  const one = choices.slice(0, 1);
  expect(scriptSelection(one, " Y ")).toEqual(["tool-binding"]);
  expect(scriptSelection(one, "yes")).toEqual(["tool-binding"]);
  for (const answer of ["", "  ", "N", "no"])
    expect(scriptSelection(choices, answer)).toEqual([]);
  for (const answer of ["yes", "all", "0", "1,3", "-1", "1,", "2a", "1.5"])
    expect(scriptSelection(choices, answer)).toBeUndefined();
  expect(scriptSelection(choices, "2")).toEqual(["dependency-binding"]);
  expect(scriptSelection(choices, "1, 2, 2")).toEqual([
    "tool-binding",
    "dependency-binding",
  ]);
});

test("review identifies each path and shows untrusted script text without terminal control sequences", () => {
  const view = scriptReviewText("npm:tool@1.0.0", [
    ...choices,
    {
      ...choices[1]!,
      path: "node_modules/other/node_modules/dependency",
      events: { postinstall: "node x\r\n\x1b[2J\u202e" },
    },
  ]);
  expect(view).toContain("npm:tool@1.0.0");
  expect(view).toContain("tool@1.0.0 (CLI)");
  expect(view).toContain("dependency@1.0.0 (dependency)");
  expect(view).toContain("node_modules/other/node_modules/dependency");
  expect(view).toContain("node build.cjs");
  expect(view).toContain("https://registry.invalid/tool.tgz");
  expect(view).not.toMatch(/secret|hidden|\r|\x1b|\u202e/);
});

test("native packages with prepare still have an implicit install hook unless gypfile is disabled", async () => {
  const root = await mkdtemp(join(tmpdir(), "piko-script-graph-"));
  try {
    const path = "node_modules/addon";
    const packages = {
      [path]: {
        resolved: "https://registry.invalid/addon.tgz",
        integrity: "sha512-fixture",
      },
    };
    await mkdir(join(root, path), { recursive: true });
    await writeFile(join(root, path, "binding.gyp"), "{}");
    const scripts = { prepare: "node dev.js" };
    for (const gypfile of [true, false]) {
      await writeFile(
        join(root, path, "package.json"),
        JSON.stringify({ name: "addon", version: "1.0.0", scripts, gypfile }),
      );
      const result = await readNpmGraph(root, packages);
      expect(result.scripts[0]?.events).toEqual(
        gypfile ? { ...scripts, install: "node-gyp rebuild" } : scripts,
      );
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
