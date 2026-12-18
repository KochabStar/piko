import { cp, lstat, mkdir, rename } from "node:fs/promises";
import { dirname, join } from "node:path";
import { checkpoint } from "../journal.ts";
import { npmContext, type NpmContext } from "../npm.ts";
import { npmCompatibility } from "../npm-runtime.ts";
import { report } from "../progress.ts";
import {
  installScriptChoices,
  type NpmScript,
  npmSnapshotPath,
  npmTreeHash,
  rebuildNpm,
  scriptPlan,
} from "../scripts.ts";
import { atomicJson, capture, fail, noLinks, removeTree } from "../util.ts";
import { exactNpm, installed } from "./shared.ts";
import type { Install } from "../types.ts";
import type { PackagesContext } from "./context.ts";

export type ScriptPlan = Awaited<ReturnType<typeof scriptPlan>>;

async function buildInStage(
  root: string,
  context: NpmContext,
  stage: string,
  install: Install,
  plan: ScriptPlan,
): Promise<void> {
  await rebuildNpm(context, stage, dirname(stage), plan, install);
  const build = install.npmBuild!;
  build.currentHash = await npmTreeHash(stage);
  build.lastRun = {
    at: new Date().toISOString(),
    node: await capture(context.node, ["--version"], { env: context.env }),
    npm: context.version,
    paths: plan.scripts.filter((s) => s.approved).map((s) => s.path),
  };
  if (
    (await npmTreeHash(npmSnapshotPath(root, plan.inputHash))) !==
    plan.inputHash
  )
    fail("npm snapshot changed during rebuild; refusing replacement");
  install.runtimeVersion = build.lastRun.node;
  for (const bin of Object.values(install.bins)) {
    const path = join(stage, bin.path);
    await noLinks(path);
    if (!(await lstat(path)).isFile()) fail("Rebuild removed a CLI executable");
  }
}

export async function runInstallScripts(
  ops: PackagesContext,
  context: NpmContext,
  stage: string,
  install: Install,
  scripts: NpmScript[],
): Promise<void> {
  if (ops.reviewNpmScripts === false) return;
  const choices = installScriptChoices(install, scripts);
  if (!choices.length) return;

  const spec = `npm:${install.name}@${install.version}`;
  report({ kind: "pause" });
  if (!ops.reviewNpmScripts) {
    const count = choices.length;
    console.error(
      `Skipped install scripts for ${count} ${count === 1 ? "package" : "packages"} in ${spec}. Review with piko scripts list ${spec}`,
    );
    return;
  }

  const selected = new Set(await ops.reviewNpmScripts(spec, choices));
  if (!selected.size) return;
  const approved = choices.filter((s) => selected.has(s.binding));
  if (selected.size !== approved.length)
    fail("Script approval contents changed; review the exact package again");

  const approvedAt = new Date().toISOString();
  for (const { path, binding } of approved)
    install.npmBuild!.approvals[path] = { binding, approvedAt };

  // Recheck both trees after interactive review. Build the unpublished copy
  // so a failed script cannot replace the selected CLI or its commands.
  report({ kind: "stage", label: "Verify approved scripts", detail: spec });
  const plan = await scriptPlan(ops.root, install, stage);
  if (plan.scripts.filter((s) => s.approved).length !== approved.length)
    fail("Script approval contents changed; review the exact package again");
  report({ kind: "stage", label: "Run approved scripts", detail: spec });
  await checkpoint(ops.store, "npm/scripts", () =>
    buildInStage(ops.root, context, stage, install, plan),
  );
}

export async function scriptInventory(
  ops: PackagesContext,
  spec: string,
): Promise<NonNullable<Install["scripts"]>> {
  const state = await ops.store.read(),
    match = installed(state, spec);
  const installation = match.request
    ? match.installs.find((i) => i.version === match.request)
    : match.installs.length === 1
      ? match.installs[0]
      : undefined;
  if (!installation || installation.kind !== "npm")
    fail("Select an exact installed npm package version");
  return installation.scripts ?? [];
}

export async function inspectScripts(
  ops: PackagesContext,
  spec: string,
): Promise<ScriptPlan> {
  return await scriptPlan(ops.root, exactNpm(await ops.store.read(), spec));
}

function recordApproval(
  install: Install,
  plan: ScriptPlan,
  path: string,
  binding: string,
): void {
  const script = plan.scripts.find((s) => s.path === path);
  if (!script || script.binding !== binding)
    fail(
      "Script approval contents changed; inspect again and confirm the exact binding",
    );
  if (plan.graph.filter((g) => g.resolved === script.resolved).length !== 1)
    fail("Duplicate resolved package cannot be approved at path granularity");
  install.npmBuild!.approvals[path] = {
    binding,
    approvedAt: new Date().toISOString(),
  };
  script.approved = true;
  delete script.installOnly;
}

export async function approveScripts(
  ops: PackagesContext,
  spec: string,
  path: string,
  binding: string,
  rebuild = false,
): Promise<void> {
  if (rebuild) return rebuildScripts(ops, spec, { path, binding });
  await ops.store.mutate(async (state) => {
    const install = exactNpm(state, spec);
    recordApproval(install, await scriptPlan(ops.root, install), path, binding);
  });
}

export async function revokeScripts(
  ops: PackagesContext,
  spec: string,
  path: string,
): Promise<void> {
  await ops.store.mutate(async (state) => {
    const install = exactNpm(state, spec);
    if (!install.npmBuild?.approvals[path])
      fail("No script approval exists at this exact path");
    delete install.npmBuild.approvals[path];
  });
}

export async function rebuildScripts(
  ops: PackagesContext,
  spec: string,
  approval?: { path: string; binding: string },
): Promise<void> {
  await ops.store.mutate(async (state) => {
    const before = exactNpm(state, spec),
      after = structuredClone(before),
      plan = await scriptPlan(ops.root, before);
    if (approval) recordApproval(after, plan, approval.path, approval.binding);
    const context = await npmContext(ops.root, state, before.name);
    if (context.registry !== before.source.url)
      fail(
        "npm registry changed; refusing to rebuild against a different source",
      );
    const operation = "npm-rebuild-" + crypto.randomUUID(),
      control = join(ops.root, "staging", operation),
      stage = join(control, "app"),
      live = join(ops.root, before.dir),
      backup = join(control, "old");
    await noLinks(control);
    await mkdir(control, { recursive: true });
    let journaled = false;
    try {
      await cp(npmSnapshotPath(ops.root, plan.inputHash), stage, {
        recursive: true,
        errorOnExist: true,
        force: false,
      });
      if ((await npmTreeHash(stage)) !== plan.inputHash)
        fail("npm snapshot changed while preparing rebuild");
      await buildInStage(ops.root, context, stage, after, plan);
      after.npmCompatibility = await npmCompatibility(stage, context.node);
      await atomicJson(join(stage, ".piko-install.json"), after);
      if ((await npmTreeHash(live)) !== before.npmBuild!.currentHash)
        fail(
          "Original npm installation changed during rebuild; refusing replacement",
        );
      await atomicJson(ops.store.rebuildPath, { operation, before, after });
      journaled = true;
      await rename(live, backup);
      await rename(stage, live);
      state.installs[after.id] = after;
    } finally {
      if (!journaled) await removeTree(control);
    }
  });
}
