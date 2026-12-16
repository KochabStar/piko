import { expect, test } from "bun:test";
import {
  flClashServicePath,
  migrateFlClashHelper,
  protectFlClashHelper,
} from "../src/flclash.ts";
import { retainFlClashRecipe } from "../src/package-resolution.ts";
import type {
  AdminDeclaration,
  Install,
  State,
  Manifest,
} from "../src/types.ts";

test("existing FlClash 0.9.6 only retains its old script for identical payloads", () => {
  const manifest = (path: string, sha256 = "a".repeat(64)) =>
    ({
      name: "flclash",
      version: "0.9.6",
      platforms: {
        "windows-x64": {
          sha256,
          admin: { install: { path } },
          configFiles: { [path]: "script" },
        },
      },
    }) as unknown as Manifest;
  const old = manifest("piko-service.ps1");
  expect(retainFlClashRecipe(old, manifest("piko-flclash-helper.ps1"))).toBe(
    true,
  );
  expect(
    retainFlClashRecipe(
      old,
      manifest("piko-flclash-helper.ps1", "b".repeat(64)),
    ),
  ).toBe(false);
});

const root = "D:\\Piko Test";
const install = {
  name: "flclash",
  dir: "apps/flclash/0.9.5",
  id: "old",
} as Install;
const command =
  '"D:\\Piko Test\\apps\\flclash\\0.9.5\\FlClashHelperService.exe" --owner-sid S-1-5-21-1';
const legacy = async () => flClashServicePath(command);
const admin = {
  install: { path: "piko-flclash-helper.ps1" },
} as AdminDeclaration;

test("a stopped legacy helper protects only the registered installation", async () => {
  expect(flClashServicePath(command.replaceAll('"', ""))).toBe(await legacy());
  await expect(protectFlClashHelper(root, install, legacy)).rejects.toThrow(
    "still references",
  );
  await protectFlClashHelper(
    root,
    { ...install, dir: "apps/flclash/0.9.6" },
    legacy,
  );
  await protectFlClashHelper(root, install, async () => undefined);
});

test("FlClash only migrates configured helpers and requires a compatible recipe", async () => {
  const state = {} as State;
  expect(await migrateFlClashHelper(root, state, install, admin, legacy)).toBe(
    true,
  );
  await expect(
    migrateFlClashHelper(root, state, install, undefined, legacy),
  ).rejects.toThrow("updated helper recipe");
  for (const path of [undefined, "d:\\other\\flclashhelperservice.exe"]) {
    expect(
      await migrateFlClashHelper(root, state, install, admin, async () => path),
    ).toBe(false);
  }
  expect(
    await migrateFlClashHelper(root, state, install, admin, async () =>
      `${process.env.ProgramFiles ?? "C:\\Program Files"}\\FlClashHelperService\\FlClashHelperService.exe`.toLowerCase(),
    ),
  ).toBe(true);
});
