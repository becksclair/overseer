import { describe, expect, test } from "bun:test";
import {
  enrollmentOriginFromTailscaleStatus,
  enrollmentQrEncodeCommand,
  enrollmentTicketRequest,
  parseEnrollmentQrArgs,
} from "./enrollment-qr.ts";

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

test("enrollment QR renderer selects UTF8 by default and PNG when requested", () => {
  expect(enrollmentQrEncodeCommand()).toEqual(["qrencode", "-t", "UTF8", "-o", "-"]);
  expect(enrollmentQrEncodeCommand("/tmp/enrollment.png")).toEqual([
    "qrencode",
    "-t",
    "PNG",
    "-s",
    "10",
    "-m",
    "4",
    "-o",
    "/tmp/enrollment.png",
  ]);
});
