import { describe, expect, test } from "bun:test";
import { controlListener } from "./daemon-config.ts";

describe("overseerd listener contract", () => {
  test("defaults to the fixed loopback listener", () => {
    expect(controlListener({})).toEqual({ hostname: "127.0.0.1", port: 8787 });
  });

  test("accepts a bounded explicit port", () => {
    expect(controlListener({ OVERSEER_HOST: "127.0.0.1", OVERSEER_PORT: "18787" })).toEqual({
      hostname: "127.0.0.1",
      port: 18787,
    });
  });

  test.each(["0.0.0.0", "::", "localhost", "100.64.0.1"])(
    "rejects non-canonical listener host %s",
    (hostname) =>
      expect(() => controlListener({ OVERSEER_HOST: hostname })).toThrow("loopback-only"),
  );

  test.each(["", "0", "65536", "1.5", "not-a-port"])("rejects invalid port %s", (port) =>
    expect(() => controlListener({ OVERSEER_PORT: port })).toThrow("OVERSEER_PORT"),
  );
});
