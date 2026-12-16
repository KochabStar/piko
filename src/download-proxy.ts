import { join } from "node:path";

let settings: string | undefined;

function internetSettings(): string {
  if (settings !== undefined) return settings;
  settings = "";
  if (process.platform !== "win32") return settings;
  try {
    const result = Bun.spawnSync(
      [
        join(process.env.SystemRoot ?? "C:\\Windows", "System32", "reg.exe"),
        "query",
        String.raw`HKCU\Software\Microsoft\Windows\CurrentVersion\Internet Settings`,
      ],
      { timeout: 3000 },
    );
    if (result.success) settings = result.stdout.toString();
  } catch {
    // A restricted Windows session may not permit registry queries.
  }
  return settings;
}

export function downloadProxy(
  url: URL,
  env: NodeJS.ProcessEnv = process.env,
  readSettings = internetSettings,
): string | false | undefined {
  const host = url.hostname;
  if (
    host === "localhost" ||
    host === "[::1]" ||
    /^127\.\d+\.\d+\.\d+$/.test(host)
  )
    return false;
  // Let Bun handle explicit environment proxies (including their exclusions).
  if (env.HTTPS_PROXY || env.https_proxy || env.HTTP_PROXY || env.http_proxy)
    return undefined;
  const raw = readSettings();
  if (!/^\s*ProxyEnable\s+REG_DWORD\s+0x1\s*$/im.test(raw)) return undefined;
  const server = /^\s*ProxyServer[ \t]+REG_SZ[ \t]+(.+)$/im
    .exec(raw)?.[1]
    ?.trim();
  if (!server) return undefined;
  const overrides =
    /^\s*ProxyOverride[ \t]+REG_SZ[ \t]+(.+)$/im.exec(raw)?.[1] ?? "";
  const exclusions = (env.NO_PROXY ?? env.no_proxy ?? "").split(",");
  for (const item of exclusions) {
    const domain = item.trim().toLowerCase().replace(/^\./, "");
    if (
      domain &&
      (domain === "*" ||
        host === domain ||
        host.endsWith("." + domain) ||
        url.host === domain)
    )
      return false;
  }
  for (const item of overrides.split(";")) {
    const pattern = item.trim().toLowerCase();
    if (!pattern) continue;
    if (pattern === "<local>" && !/[.:]/.test(host)) return false;
    const regex = new RegExp(
      "^" +
        pattern
          .split("*")
          .map((part) => RegExp.escape(part))
          .join(".*") +
        "$",
    );
    if (regex.test(host) || regex.test(url.host)) return false;
  }
  const protocol = url.protocol.slice(0, -1) + "=";
  const address = server.includes("=")
    ? server
        .split(";")
        .map((item) => item.trim())
        .find((item) => item.toLowerCase().startsWith(protocol))
        ?.slice(protocol.length)
    : server;
  if (!address || !/^(?:https?:\/\/)?[\w.\[\]:-]+\/?$/i.test(address))
    return undefined;
  try {
    return new URL(address.includes("://") ? address : "http://" + address)
      .origin;
  } catch {
    return undefined;
  }
}
