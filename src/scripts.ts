import {
  cp,
  lstat,
  mkdir,
  readFile,
  readdir,
  writeFile,
} from "node:fs/promises";
import { join, dirname } from "node:path";
import { createReadStream } from "node:fs";
import { createHash } from "node:crypto";
import {
  capture,
  exists,
  fail,
  json,
  networkUrl,
  noLinks,
  record,
  relativeFile,
  sha256,
} from "./util.ts";
import type { Install } from "./types.ts";
import type { NpmContext } from "./npm.ts";

export type NpmScript = NonNullable<Install["scripts"]>[number] & {
  resolved: string;
  integrity: string;
};

const installHooks = ["preinstall", "install", "postinstall"];

// Registry installs run these hooks, including npm's implicit native build.
// Keep prepare in the inventory for explicit approval, even when a publisher
// omitted its development tools from the distributed tarball.
function installEvents(events: Record<string, string>) {
  return Object.fromEntries(
    Object.entries(events).filter(
      ([event, command]) => installHooks.includes(event) && command.trim(),
    ),
  );
}

export async function readNpmGraph(
  root: string,
  packages: Record<string, unknown>,
) {
  const graph: { path: string; resolved: string; integrity: string }[] = [];
  const scripts: NpmScript[] = [];
  for (const [path, entry] of Object.entries(packages)) {
    if (!path) continue;
    relativeFile(path);
    if (
      !record(entry) ||
      entry.link ||
      typeof entry.resolved !== "string" ||
      typeof entry.integrity !== "string" ||
      !/^sha(256|384|512)-/.test(entry.integrity)
    )
      fail("Unverifiable npm graph");
    networkUrl(entry.resolved);
    const file = join(root, path, "package.json");
    await noLinks(file);
    if (!(await exists(file))) {
      if (entry.optional === true) continue;
      fail("Missing required npm package");
    }
    const pkg = await json(file);
    const source = {
      path,
      resolved: entry.resolved,
      integrity: entry.integrity,
    };
    graph.push(source);
    const events: Record<string, string> = {};
    for (const event of [...installHooks, "prepare"])
      if (typeof pkg.scripts?.[event] === "string")
        events[event] = pkg.scripts[event];
    if (
      pkg.gypfile !== false &&
      !events.preinstall &&
      !events.install &&
      (await exists(join(root, path, "binding.gyp")))
    )
      events.install = "node-gyp rebuild";
    if (Object.keys(events).length)
      scripts.push({
        ...source,
        name: String(pkg.name ?? path),
        version: String(pkg.version ?? entry.version),
        events,
      });
  }
  return { graph, scripts };
}

// A directory digest includes names, file bytes and empty directories, not mtimes.
// The root receipt is Piko metadata, never package input. No links or special files.
export async function npmTreeHash(root: string): Promise<string> {
  await noLinks(root);
  const hash = createHash("sha256");
  const walk = async (dir: string, prefix: string): Promise<void> => {
    const names = (await readdir(dir))
      .sort()
      .filter((name) => prefix || name !== ".piko-install.json");
    // Read at most sixteen files at once, but fold records in the original
    // lexical traversal order. Existing snapshot hashes/approvals stay valid.
    for (let offset = 0; offset < names.length; offset += 16) {
      const entries = await Promise.all(
        names.slice(offset, offset + 16).map(async (name) => {
          const path = prefix ? `${prefix}/${name}` : name;
          relativeFile(path);
          const full = join(dir, name),
            info = await lstat(full),
            directory = info.isDirectory();
          if (
            info.isSymbolicLink() ||
            (!info.isFile() && !directory) ||
            (info.isFile() && info.nlink > 1)
          )
            fail("Linked or special npm content is not supported");
          let digest = "";
          if (!directory) {
            const fileHash = createHash("sha256");
            for await (const chunk of createReadStream(full))
              fileHash.update(chunk);
            digest = fileHash.digest("hex");
          }
          return { path, full, directory, digest };
        }),
      );
      for (const entry of entries) {
        hash.update(
          JSON.stringify([entry.path, entry.directory ? "directory" : "file"]),
        );
        if (entry.directory) await walk(entry.full, entry.path);
        else hash.update(entry.digest);
      }
    }
  };
  await walk(root, "");
  return hash.digest("hex");
}
export function npmSnapshotPath(root: string, hash: string): string {
  if (!/^[a-f0-9]{64}$/.test(hash)) fail("Invalid npm snapshot hash");
  return join(root, "cache", "npm-input", hash);
}
export async function saveNpmSnapshot(
  root: string,
  stage: string,
): Promise<string> {
  const hash = await npmTreeHash(stage),
    target = npmSnapshotPath(root, hash);
  await noLinks(target);
  if (!(await exists(target))) {
    await mkdir(dirname(target), { recursive: true });
    await cp(stage, target, {
      recursive: true,
      errorOnExist: true,
      force: false,
    });
  }
  if ((await npmTreeHash(target)) !== hash)
    fail("npm snapshot content changed; inspect cache before retrying");
  return hash;
}
function scriptBinding(
  install: Install,
  script: NpmScript,
  events = script.events,
): string {
  return sha256(
    JSON.stringify([
      install.id,
      install.source.identity,
      install.npmBuild!.inputHash,
      script.path,
      script.resolved,
      script.integrity,
      events,
    ]),
  );
}

export function installScriptChoices(install: Install, scripts: NpmScript[]) {
  const choices = scripts.flatMap((script) => {
    const events = installEvents(script.events);
    if (!Object.keys(events).length) return [];
    return [
      { ...script, events, binding: scriptBinding(install, script, events) },
    ];
  });
  const top = choices.findIndex(
    (s) => s.path === "node_modules/" + install.name,
  );
  if (top > 0) choices.unshift(...choices.splice(top, 1));
  return choices;
}

export async function scriptPlan(
  root: string,
  install: Install,
  directory = join(root, install.dir),
) {
  if (install.kind !== "npm" || !install.npmBuild)
    fail(
      "This installation has no verified npm snapshot; uninstall and reinstall it before approving scripts",
    );
  const snapshot = npmSnapshotPath(root, install.npmBuild.inputHash);
  if ((await npmTreeHash(snapshot)) !== install.npmBuild.inputHash)
    fail("npm snapshot content changed; approval refused");
  if ((await npmTreeHash(directory)) !== install.npmBuild.currentHash)
    fail(
      "Installed npm content changed; reinstall before approving or rebuilding",
    );
  const lock = await json(join(snapshot, "package-lock.json"));
  if (
    sha256(JSON.stringify(lock)) !== install.checksum ||
    !record(lock.packages)
  )
    fail("npm lock contents differ from verified installation");
  const inventory = await readNpmGraph(snapshot, lock.packages);
  const scripts = inventory.scripts.map((script) => {
    const binding = scriptBinding(install, script);
    const approved = install.npmBuild!.approvals[script.path]?.binding;
    // A normal install can approve only its install hooks. A later manual
    // rebuild must not turn that approval into permission to run prepare.
    const installOnly =
      !!approved &&
      approved !== binding &&
      approved === scriptBinding(install, script, installEvents(script.events));
    return {
      ...script,
      binding,
      approved: approved === binding || installOnly,
      ...(installOnly ? { installOnly: true } : {}),
    };
  });
  return {
    install: install.id,
    inputHash: install.npmBuild.inputHash,
    warning:
      "Approved scripts run with your user permissions, not in a sandbox. Approval does not automatically allow dependency lifecycle scripts.",
    scripts,
    graph: inventory.graph,
  };
}
export async function rebuildNpm(
  context: NpmContext,
  stage: string,
  control: string,
  plan: Awaited<ReturnType<typeof scriptPlan>>,
  install: Install,
): Promise<void> {
  const approved = plan.scripts.filter((s) => s.approved);
  if (!approved.length)
    fail(
      "No content-bound script approvals; inspect and approve a specific package first",
    );
  for (const script of approved) {
    const events = script.installOnly
      ? installEvents(script.events)
      : script.events;
    if (
      !Object.keys(events).length ||
      install.npmBuild?.approvals[script.path]?.binding !==
        scriptBinding(install, script, events)
    )
      fail("Script approval contents changed; review the exact package again");
  }
  const policy: Record<string, boolean> = {};
  for (const item of plan.graph) {
    const allowed = approved.some((s) => s.path === item.path);
    if (
      allowed &&
      plan.graph.filter((g) => g.resolved === item.resolved).length !== 1
    )
      fail(
        "npm cannot approve only one occurrence of this resolved package; duplicate source granularity is unsupported",
      );
    if (!Object.hasOwn(policy, item.resolved) || !allowed)
      policy[item.resolved] = allowed;
  }

  if (await exists(join(stage, ".npmrc")))
    fail("Unexpected project npm configuration");
  await (await import("./npm-policy.ts")).verifyNpmPolicy(context, control);
  const packageFile = join(stage, "package.json"),
    original = await readFile(packageFile),
    pkg = JSON.parse(original.toString("utf8"));
  pkg.allowScripts = policy;
  await writeFile(packageFile, JSON.stringify(pkg));
  const config = join(control, "empty.npmrc");
  await writeFile(config, "");
  const globalConfig = join(control, "global.npmrc");
  await writeFile(globalConfig, "");
  const shell = join(
    process.env.SystemRoot ?? "C:\\Windows",
    "System32",
    "cmd.exe",
  );
  await noLinks(shell);
  const baseArgs = [
    "--global=false",
    "--workspaces=false",
    "--dangerously-allow-all-scripts=false",
    "--offline=true",
    "--no-audit",
    "--no-fund",
    "--update-notifier=false",
    "--userconfig=" + config,
    "--globalconfig=" + globalConfig,
    "--script-shell=" + shell,
    "--registry=" + context.registry,
  ];
  // Generate only private dependency command launchers with lifecycle disabled.
  // This never exposes transitive binaries in Piko's global shims directory.
  await capture(
    context.node,
    [
      context.npm,
      "rebuild",
      "--prefix=" + stage,
      "--ignore-scripts=true",
      "--bin-links=true",
      ...baseArgs,
    ],
    { cwd: stage, env: context.env },
  );
  await capture(
    context.node,
    [
      context.npm,
      "rebuild",
      "--prefix=" + stage,
      "--global=false",
      "--workspaces=false",
      "--strict-allow-scripts=true",
      "--ignore-scripts=false",
      "--dangerously-allow-all-scripts=false",
      "--bin-links=false",
      "--rebuild-bundle=false",
      "--offline=true",
      "--no-audit",
      "--no-fund",
      "--update-notifier=false",
      "--userconfig=" + config,
      "--globalconfig=" + globalConfig,
      "--script-shell=" + shell,
      "--registry=" + context.registry,
    ],
    { cwd: stage, env: context.env },
  );
  for (const item of approved.filter(
    (s) => !s.installOnly && s.events.prepare,
  )) {
    const directory = join(stage, item.path);
    await capture(
      context.node,
      [
        context.npm,
        "run",
        "prepare",
        "--prefix=" + directory,
        "--ignore-scripts=true",
        ...baseArgs,
      ],
      { cwd: directory, env: context.env },
    );
  }
  await noLinks(packageFile);
  await writeFile(packageFile, original);
  if (await exists(join(stage, ".npmrc")))
    fail("Rebuild introduced project npm configuration; refusing commit");
  // Registry prepare is run explicitly above with --ignore-scripts, so npm
  // executes that one event but not preprepare/postprepare or dependency scripts.
  const outputLock = await json(join(stage, "package-lock.json"));
  const input = npmSnapshotPath(dirname(dirname(control)), plan.inputHash);
  if (
    JSON.stringify(outputLock) !==
    JSON.stringify(await json(join(input, "package-lock.json")))
  )
    fail("Rebuild changed the resolved npm graph; refusing commit");
  for (const item of plan.graph) {
    const path = join(item.path, "package.json");
    await noLinks(join(stage, path));
    if (
      JSON.stringify(await json(join(stage, path))) !==
      JSON.stringify(await json(join(input, path)))
    )
      fail("Rebuild changed a package manifest; refusing commit");
  }
}
