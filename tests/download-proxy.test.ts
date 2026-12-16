import { expect, test } from "bun:test";
import { downloadProxy } from "../src/download-proxy.ts";

const registry = (server: string) => () => `
    ProxyEnable    REG_DWORD    0x1\r
    ProxyServer    REG_SZ    ${server}\r
    ProxyOverride    REG_SZ    <local>;*.example.org;files.test\r
`;
const url = new URL("https://downloads.example.com/latest");

test("Windows manual proxy respects enablement and per-protocol settings", () => {
  expect(downloadProxy(url, {}, registry("127.0.0.1:7890"))).toBe(
    "http://127.0.0.1:7890",
  );
  expect(downloadProxy(url, {}, registry("http=one:80;https=two:8080"))).toBe(
    "http://two:8080",
  );
  expect(downloadProxy(url, {}, registry("http=one:80"))).toBeUndefined();
  expect(
    downloadProxy(url, {}, () => registry("one:80")().replace("0x1", "0x0")),
  ).toBeUndefined();
});

test("proxy exclusions apply to each destination and preserve Bun environment handling", () => {
  const settings = registry("127.0.0.1:7890");
  for (const host of [
    "localhost",
    "127.0.0.1",
    "[::1]",
    "printer",
    "a.example.org",
    "files.test",
  ]) {
    expect(downloadProxy(new URL(`https://${host}`), {}, settings)).toBe(false);
  }
  expect(downloadProxy(url, { NO_PROXY: ".example.com" }, settings)).toBe(
    false,
  );
  expect(
    downloadProxy(url, { HTTPS_PROXY: "http://other:1234" }, settings),
  ).toBeUndefined();
  expect(downloadProxy(new URL("https://filesXtest.com"), {}, settings)).toBe(
    "http://127.0.0.1:7890",
  );
});
