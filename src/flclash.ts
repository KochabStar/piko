import { win32 } from "node:path";
import { WindowsServiceBackend } from "./service.ts";
import type { AdminDeclaration, Install, State } from "./types.ts";
import { fail } from "./util.ts";

const service = "FlClashHelperService";
const helper = service + ".exe";

export function flClashServicePath(command: string): string | undefined {
  const match = /^(?:"([^"]+)"|([^"\r\n]+?\.exe))(?:\s|$)/i.exec(command);
  const path = match?.[1] ?? match?.[2];
  return path && win32.isAbsolute(path)
    ? win32.normalize(path).toLowerCase()
    : undefined;
}

async function registeredPath() {
  const snapshot = await new WindowsServiceBackend().query(service);
  if (!snapshot) return undefined;
  return (
    flClashServicePath(snapshot.config.binaryPath) ??
    fail("Cannot identify the registered FlClash helper path")
  );
}

// A helper installed by the GUI has no Piko receipt. Restart Manager also
// misses stopped services, so protect their executable before removal.
export async function protectFlClashHelper(
  root: string,
  install: Install,
  read = registeredPath,
) {
  if (install.kind === "npm" || install.name !== "flclash") return;
  if ((await read()) === win32.join(root, install.dir, helper).toLowerCase())
    fail(
      "FlClashHelperService still references this version. Migrate the helper before removing it.",
    );
}

export async function migrateFlClashHelper(
  root: string,
  state: State,
  previous: Install,
  next: AdminDeclaration | undefined,
  read = registeredPath,
) {
  if (previous.kind === "npm" || previous.name !== "flclash") return false;
  const managed = state.admin?.[previous.id]?.action === "install";
  if (!managed) {
    const path = await read();
    if (!path) return false;
    const folder = win32.dirname(win32.join(root, previous.dir)).toLowerCase();
    const relative = win32.relative(folder, path);
    const legacy = /^\d+(?:\.\d+)+\\FlClashHelperService\.exe$/i.test(relative);
    const official = win32
      .join(process.env.ProgramFiles ?? "C:\\Program Files", service, helper)
      .toLowerCase();
    if (!legacy && path !== official) return false;
  }
  if (next?.install.path !== "piko-flclash-helper.ps1")
    fail(
      "FlClash service migration requires the updated helper recipe. Refresh the source before upgrading.",
    );
  return true;
}
