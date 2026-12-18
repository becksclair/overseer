import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  detectEnrollmentOrigin,
  enrollmentOriginFromTailscaleStatus,
  enrollmentTicketRequest,
  enrollmentQrUtf8,
  parseEnrollmentQrArgs,
  renderEnrollmentQr,
} from "./enrollment-qr.ts";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("daemon enrollment QR arguments", () => {
  test("normalizes the HTTPS origin and supplies the default label", () => {
    expect(parseEnrollmentQrArgs(["--qr", "https://phone.example.ts/path?ignored=1"])).toEqual({
      origin: "https://phone.example.ts/",
      displayName: expect.any(String),
    });
  });

  test("accepts a multi-word label", () => {
    expect(
      parseEnrollmentQrArgs(["--qr", "https://phone.example.ts/", "Kitchen", "phone"]),
    ).toEqual({ origin: "https://phone.example.ts/", displayName: "Kitchen phone" });
  });

  test("allows origin discovery when only a label is supplied", () => {
    expect(parseEnrollmentQrArgs(["--qr", "Kitchen", "phone"])).toEqual({
      displayName: "Kitchen phone",
    });
  });

  test("rejects malformed or non-HTTPS arguments", () => {
    expect(() => parseEnrollmentQrArgs(["--qr", "http://phone.example.ts/"])).toThrow();
    expect(() => parseEnrollmentQrArgs(["--qr", "https://user@phone.example.ts/"])).toThrow();
    expect(parseEnrollmentQrArgs(["--qr"])?.displayName).toMatch(/^[A-Z][a-z]+ [A-Z][a-z]+$/);
    expect(() => parseEnrollmentQrArgs(["--unknown"])).toThrow();
  });

  test("rejects an overlong label before ticket issuance", () => {
    expect(() => enrollmentTicketRequest("https://phone.example.ts/", "x".repeat(81))).toThrow();
  });
});

test("derives an origin only from one matching Tailscale Serve handler", () => {
  const identity = { Self: { DNSName: "host.tailnet.ts." } };
  const routes = {
    Web: {
      "host.tailnet.ts:443": { Handlers: { "/": { Proxy: "http://127.0.0.1:8787" } } },
    },
  };
  expect(enrollmentOriginFromTailscaleStatus(identity, routes, "127.0.0.1", 8787)).toBe(
    "https://host.tailnet.ts/",
  );
  expect(
    enrollmentOriginFromTailscaleStatus(
      identity,
      {
        Web: { ...routes.Web, "host.tailnet.ts:8443": routes.Web["host.tailnet.ts:443"] },
      },
      "127.0.0.1",
      8787,
    ),
  ).toBeUndefined();
});

test("enrollment QR renderer writes a bundled PNG and rejects invalid input", async () => {
  const root = mkdtempSync(join(tmpdir(), "overseer-enrollment-qr-"));
  roots.push(root);
  const output = join(root, "enrollment.png");
  const payload = JSON.stringify({
    version: 1,
    origin: "https://phone.example.ts/",
    displayName: "Kitchen phone",
    ticket: "x".repeat(43),
    expiresAt: "2026-08-01T12:05:00.000Z",
  });
  expect(await enrollmentQrUtf8(payload)).toContain("▀");
  await renderEnrollmentQr(payload, output);
  expect([...readFileSync(output).subarray(0, 8)]).toEqual([137, 80, 78, 71, 13, 10, 26, 10]);
  await expect(renderEnrollmentQr("{}", output)).rejects.toThrow();
  await expect(renderEnrollmentQr(payload, join(root, "missing", "qr.png"))).rejects.toThrow();
  const source = await Bun.file(new URL("./enrollment-qr.ts", import.meta.url)).text();
  expect(source).not.toContain(["qr", "encode"].join(""));
});

test("detectEnrollmentOrigin honors quiet timeout and cleans up sibling processes on partial failure", async () => {
  // Hung sibling process is killed promptly on timeoutMs.
  const t0 = Date.now();
  await expect(
    detectEnrollmentOrigin("127.0.0.1", 8787, {
      quiet: true,
      timeoutMs: 120,
      commands: [
        [process.execPath, "-e", "setInterval(() => {}, 1000)"],
        [process.execPath, "-e", "setInterval(() => {}, 1000)"],
      ],
    }),
  ).rejects.toThrow("Timed out");
  expect(Date.now() - t0).toBeLessThan(2000);

  // Immediate invalid JSON in one child kills the still-running sibling instead of stalling.
  const t1 = Date.now();
  await expect(
    detectEnrollmentOrigin("127.0.0.1", 8787, {
      quiet: true,
      timeoutMs: 5000,
      commands: [
        [process.execPath, "-e", 'console.log("not-json")'],
        [process.execPath, "-e", "setInterval(() => {}, 1000)"],
      ],
    }),
  ).rejects.toThrow("Cannot read Tailscale Serve status");
  expect(Date.now() - t1).toBeLessThan(2000);
});
