import { downloadProxy } from "./download-proxy.ts";
import { createHash } from "node:crypto";
import {
  isQQDownload,
  QQDownloadSession,
  validateQQDownload,
} from "./qq-download.ts";
import { report } from "./progress.ts";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import {
  lstat,
  readdir,
  mkdir,
  readFile,
  rename,
  rm,
  statfs,
  writeFile,
} from "node:fs/promises";

export function fail(message: string): never {
  throw new Error(message);
}
// Transient failures (connection drops, stalled transfers, proxy error pages)
// are worth retrying; policy failures stay plain `fail` errors and never are.
export function failTransient(message: string): never {
  throw Object.assign(new Error(message), { transient: true });
}
export function isTransient(error: unknown): boolean {
  return (
    error instanceof Error && "transient" in error && error.transient === true
  );
}
// Retry a flaky network operation with backoff. Non-transient errors and the
// final attempt rethrow unchanged.
export async function withRetries<T>(
  operation: () => Promise<T>,
  attempts = 3,
): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await operation();
    } catch (error) {
      if (!isTransient(error) || attempt >= attempts) throw error;
      report({
        kind: "stage",
        label: "Retry",
        detail: `attempt ${attempt + 1} of ${attempts}`,
      });
      await Bun.sleep(Math.min(1000 * 2 ** (attempt - 1), 4000));
    }
  }
}
export function record(value: unknown): value is Record<string, any> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
export function component(value: string): string {
  if (
    ["constructor", "prototype", "__proto__"].includes(value.toLowerCase()) ||
    !/^[a-z0-9][a-z0-9._-]{0,79}$/i.test(value) ||
    /[. ]$/.test(value) ||
    /^(con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/i.test(value) ||
    [".", ".."].includes(value)
  )
    fail(`Unsafe name: ${value}`);
  return value.toLowerCase();
}
export function npmName(value: string): string {
  if (
    typeof value !== "string" ||
    value.length > 214 ||
    !/^(@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/.test(value) ||
    value
      .split("/")
      .some((x) => ["constructor", "prototype", "__proto__"].includes(x))
  )
    fail("Invalid npm package name");
  return value;
}
export function commandName(value: string): string {
  // Command names such as clang++ are valid Windows filenames; package/source
  // component names retain their stricter grammar.
  component(value.replaceAll("+", "-"));
  const name = value.toLowerCase();
  if (name === "piko" || /\.(exe|cmd|bat|ps1)$/i.test(name))
    fail(`Reserved command: ${value}`);
  return name;
}
export function relativeFile(value: string): string {
  if (
    typeof value !== "string" ||
    !value ||
    isAbsolute(value) ||
    /[\\:\x00-\x1f]/.test(value)
  )
    fail(`Unsafe relative path: ${value}`);
  const parts = value.split("/");
  for (const part of parts) {
    if (
      !part ||
      part === "." ||
      part === ".." ||
      /[<>"|?*]/.test(part) ||
      /[. ]$/.test(part) ||
      /^(con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/i.test(part)
    )
      fail(`Unsafe relative path: ${value}`);
  }
  return value;
}
export function inside(root: string, path: string): string {
  const full = resolve(path),
    rel = relative(resolve(root), full);
  if (!rel || rel.startsWith(`..${sep}`) || rel === ".." || isAbsolute(rel))
    fail(`Path escapes managed directory: ${path}`);
  return full;
}
export function sha256(value: string | Uint8Array): string {
  return createHash("sha256").update(value).digest("hex");
}
export function versionKey(version: string): string {
  if (
    typeof version !== "string" ||
    !version ||
    version.length > 100 ||
    /[\x00-\x1f]/.test(version)
  )
    fail("Invalid version identifier");
  if (/^\d+\.\d+\.\d+(?:-[a-z0-9.-]+)?$/i.test(version))
    return version.toLowerCase();
  return `v-${sha256(version).slice(0, 20)}`;
}
export async function exists(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch (e: any) {
    if (e.code === "ENOENT") return false;
    throw e;
  }
}
export async function noLinks(path: string): Promise<void> {
  const full = resolve(path),
    parent = dirname(full);
  if (parent !== full) await noLinks(parent);
  if (await exists(full)) {
    const stat = await lstat(full);
    if (stat.isSymbolicLink()) fail(`Refusing linked managed path: ${full}`);
  }
}
export async function noLinksTree(path: string): Promise<void> {
  await noLinks(path);
  if (!(await exists(path))) return;
  const info = await lstat(path);
  if (!info.isDirectory()) fail(`Persistent data is not a directory: ${path}`);
  for (const entry of await readdir(path, { withFileTypes: true })) {
    const child = resolve(path, entry.name),
      stat = await lstat(child);
    if (stat.isSymbolicLink())
      fail(`Refusing linked persistent data: ${child}`);
    if (stat.isDirectory()) await noLinksTree(child);
  }
}
export async function atomicJson(path: string, value: unknown): Promise<void> {
  await noLinks(dirname(path));
  await mkdir(dirname(path), { recursive: true });
  const temp = `${path}.${crypto.randomUUID()}.tmp`;
  try {
    await writeFile(temp, JSON.stringify(value, null, 2) + "\n", {
      flag: "wx",
    });
    await rename(temp, path);
  } finally {
    await rm(temp, { force: true });
  }
}
export async function json(path: string): Promise<any> {
  return JSON.parse(await readFile(path, "utf8"));
}
export async function removeTree(path: string): Promise<void> {
  await noLinks(path);
  await rm(path, {
    recursive: true,
    force: true,
    maxRetries: 8,
    retryDelay: 100,
  });
}
export function networkUrl(value: string): URL {
  const url = new URL(value);
  const loopback = ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname);
  if (
    url.username ||
    url.password ||
    (url.protocol !== "https:" && !(url.protocol === "http:" && loopback))
  )
    fail(
      "Only HTTPS (or loopback HTTP for local sources) is allowed; credentials must not be embedded in URLs",
    );
  return url;
}
export function publicEndpoint(value: string | URL): string {
  const url = new URL(value);
  url.username = "";
  url.password = "";
  url.search = "";
  url.hash = "";
  return url.href;
}
// Slow links are normal, silence is not. Only the wait for response headers
// is bounded outright; a body is bounded by the time since its last byte.
// Timeouts are transient, so callers retry instead of reporting a dead end.
export const CONNECT_TIMEOUT = 60000;
export const IDLE_TIMEOUT = 120000;
export type TransferWatch = {
  signal: AbortSignal;
  // Re-arm the idle timer after a received chunk.
  touch(): void;
  stalled(): boolean;
  dispose(): void;
};
// Abort a transfer only when it stops making progress; a slow connection that
// keeps delivering bytes runs to completion.
export function transferWatch(idle = IDLE_TIMEOUT): TransferWatch {
  const controller = new AbortController();
  let stalled = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const arm = () => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      stalled = true;
      controller.abort(
        Object.assign(new Error("The operation timed out."), {
          name: "TimeoutError",
        }),
      );
    }, idle);
    timer.unref?.();
  };
  arm();
  return {
    signal: controller.signal,
    touch: arm,
    stalled: () => stalled,
    dispose: () => clearTimeout(timer),
  };
}
export function stallMessage(value: string | URL): string {
  return `Download stalled (no data for ${IDLE_TIMEOUT / 1000}s): ${publicEndpoint(value)}`;
}
export type ReadChunk =
  { done: true; value?: undefined } | { done: false; value: Uint8Array };
type Followed = { response: Response; url: URL };
async function followRedirects(
  value: string,
  options: {
    method?: "GET" | "HEAD";
    headers?: Headers;
    signal?: AbortSignal;
    qqSession?: QQDownloadSession;
    sameOrigin?: boolean;
  } = {},
): Promise<Followed> {
  const initial = networkUrl(value);
  const qq = isQQDownload(initial)
    ? (options.qqSession ?? new QQDownloadSession(initial))
    : undefined;
  let url = qq ? await qq.resolve(options.signal) : initial;
  if (qq) validateQQDownload(new QQDownloadSession(initial).identity, url);
  for (let redirects = 0; redirects < 6; redirects++) {
    let response: Response;
    // Bound the wait for headers only: the timer is cleared as soon as they
    // arrive, so a long but progressing body is never cut off here. The
    // caller's signal (cancellation or its own idle watchdog) still aborts it.
    const pending = new AbortController();
    const timer = setTimeout(
      () =>
        pending.abort(
          Object.assign(new Error("The operation timed out."), {
            name: "TimeoutError",
          }),
        ),
      CONNECT_TIMEOUT,
    );
    timer.unref?.();
    try {
      response = await fetch(url, {
        proxy: downloadProxy(url),
        redirect: "manual",
        method: options.method,
        headers: options.headers,
        signal: options.signal
          ? AbortSignal.any([options.signal, pending.signal])
          : pending.signal,
      });
    } catch (error) {
      const code =
        record(error) &&
        typeof error.code === "string" &&
        /^[A-Z0-9_]+$/.test(error.code)
          ? error.code
          : error instanceof Error
            ? error.name
            : "NetworkError";
      failTransient(
        `Download connection failed (${code}): ${publicEndpoint(url)}`,
      );
    } finally {
      clearTimeout(timer);
    }
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      const location = response.headers.get("location");
      await response.body?.cancel();
      if (!location) fail("Redirect missing Location");
      const next = networkUrl(new URL(location, url).href);
      // A pinned request never lets a redirect hand it to another host, such
      // as a CDN geo-routing a metadata feed to a regional edition.
      if (options.sameOrigin && next.origin !== initial.origin)
        fail(
          "Redirect escaped pinned origin " +
            initial.origin +
            " -> " +
            next.href,
        );
      if (qq) validateQQDownload(qq.identity, next);
      if (url.protocol === "https:" && next.protocol !== "https:")
        fail("Refusing HTTPS downgrade");
      url = next;
      continue;
    }
    if (qq && [401, 403].includes(response.status)) {
      await response.body?.cancel();
      const refreshed = await qq.refresh(url, options.signal);
      if (refreshed) {
        url = refreshed;
        continue;
      }
    }
    if (!response.ok)
      fail(`Download failed: HTTP ${response.status} (${publicEndpoint(url)})`);
    return { response, url };
  }
  fail("Too many redirects");
}
export async function downloadResponse(
  value: string,
  options: {
    method?: "GET" | "HEAD";
    headers?: Headers;
    signal?: AbortSignal;
    qqSession?: QQDownloadSession;
    sameOrigin?: boolean;
  } = {},
): Promise<Response> {
  return (await followRedirects(value, options)).response;
}
// Follow the same redirect policy as a download and report where an endpoint
// finally points, without reading the body. Used for endpoints that answer
// with a redirect (GitHub release pages) instead of quota-limited JSON APIs.
export async function resolveUrl(value: string): Promise<URL> {
  const { response, url } = await followRedirects(value);
  await response.body?.cancel();
  return url;
}
export async function download(
  value: string,
  limit = 512 * 1024 * 1024,
  progress?: (received: number, total?: number, complete?: boolean) => void,
  options: { sameOrigin?: boolean } = {},
): Promise<Uint8Array> {
  const watch = transferWatch();
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  try {
    const response = await downloadResponse(value, {
      signal: watch.signal,
      sameOrigin: options.sameOrigin,
    });
    if (Number(response.headers.get("content-length") ?? 0) > limit) {
      await response.body?.cancel();
      fail("Download exceeds size limit");
    }
    const length = Number(response.headers.get("content-length"));
    // Fetch may decompress the body, so encoded Content-Length is not a usable total.
    const expected =
      !response.headers.get("content-encoding") &&
      Number.isSafeInteger(length) &&
      length > 0
        ? length
        : undefined;
    progress?.(0, expected);
    reader = response.body?.getReader();
    if (!reader) fail("Empty response body");
    const chunks: Uint8Array[] = [];
    let total = 0;
    for (;;) {
      let chunk: ReadChunk;
      try {
        chunk = await reader.read();
      } catch (error) {
        // Interrupted body transfers (resets, aborts, stalls) are transient;
        // the caller may retry the whole download. Policy failures below are
        // plain errors and are never retried.
        failTransient(
          watch.stalled()
            ? stallMessage(value)
            : error instanceof Error
              ? error.message
              : String(error),
        );
      }
      watch.touch();
      if (chunk.done) break;
      total += chunk.value.length;
      if (total > limit) fail("Download exceeds size limit");
      chunks.push(chunk.value);
      progress?.(total, expected);
    }
    progress?.(total, expected, true);
    return Buffer.concat(chunks, total);
  } finally {
    watch.dispose();
    await reader?.cancel().catch(() => {});
  }
}
export async function capture(
  executable: string,
  args: string[],
  options: { cwd?: string; env?: NodeJS.ProcessEnv } = {},
): Promise<string> {
  const child = Bun.spawn([executable, ...args], {
    ...options,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const [out, err, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  if (code !== 0) fail(`Subprocess failed (${code}): ${err.slice(-2000)}`);
  return out.trim();
}

// Rank a search candidate: exact substrings first (earliest hit wins), then
// ordered subsequence matches with contiguity and word-start bonuses, so
// "nvim" still finds "neovim". Case-insensitive; undefined means no match.
export function searchScore(
  candidate: string,
  query: string,
): number | undefined {
  if (!query) return 0;
  const haystack = candidate.toLowerCase(),
    needle = query.toLowerCase();
  const exact = haystack.indexOf(needle);
  if (exact >= 0) return 1000;
  let at = 0,
    score = 0,
    streak = 0;
  for (const char of needle) {
    const found = haystack.indexOf(char, at);
    if (found < 0) return undefined;
    if (found === at) score += 4 + streak++;
    else {
      streak = 0;
      score += 1;
    }
    if (found === 0 || "/-_.".includes(haystack[found - 1]!)) score += 3;
    score -= Math.min(6, Math.floor((found - at) / 4));
    at = found + 1;
  }
  return score + needle.length;
}

// Fail before the first byte is buffered when the target volume cannot hold
// the announced download, instead of dying with ENOSPC halfway through.
// statfs is best-effort: unsupported filesystems keep the old behavior.
export async function assertDiskSpace(
  directory: string,
  bytes: number,
): Promise<void> {
  if (!Number.isSafeInteger(bytes) || bytes <= 0) return;
  try {
    const info = await statfs(directory);
    const available = info.bsize * info.bavail;
    if (available < bytes) {
      const show = (value: number) =>
        `${(value / 1024 / 1024 / 1024).toFixed(1)} GiB`;
      fail(
        `Not enough disk space for ${directory}: need ${show(bytes)}, have ${show(available)}`,
      );
    }
  } catch (error) {
    if (error instanceof Error && error.message.startsWith("Not enough disk"))
      throw error;
  }
}
