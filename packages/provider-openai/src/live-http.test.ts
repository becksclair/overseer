import { expect, test } from "bun:test";
import { buildLiveSidebandUrl, sanitizeLiveDetail } from "./live-http.ts";

test("provider details lose credentials and connection offers", () => {
  const detail = sanitizeLiveDetail(
    "Failure Bearer base64Token+/== sk-abcdef12345678 own-key-value with v=0 and a=ice-pwd:secret999 a=ice-ufrag:ufrag1 a=fingerprint:sha-256 11:22:33 a=candidate:1 1 UDP 99 10.20.30.40 5000 typ host",
    ["own-key-value"],
  );
  for (const secret of [
    "base64Token",
    "==",
    "sk-abcdef",
    "own-key-value",
    "secret999",
    "ufrag1",
    "11:22:33",
    "10.20.30.40",
    "v=0",
  ])
    expect(detail).not.toContain(secret);
  expect(sanitizeLiveDetail(JSON.stringify("v=0\r\no=- 1 1 IN IP4 192.168.1.10"))).not.toContain(
    "192.168.1.10",
  );
});

test("a sideband URL takes only a plain session ID", () => {
  expect(buildLiveSidebandUrl("live_1", "https://example.test/")).toBe(
    "wss://example.test/v1/live/sessions/live_1/attach",
  );
  for (const id of ["", "../other", "a/b", "a\nb"])
    expect(() => buildLiveSidebandUrl(id)).toThrow("Invalid provider session id");
});
