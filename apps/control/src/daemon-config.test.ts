import { describe, expect, test } from "bun:test";
import { controlListener, personalReferenceVault, phoneErrandVault } from "./daemon-config.ts";
test("the errand vault is private, never overrides a general vault and cannot leak into phone fixtures", () => {
  const config = { OVERSEER_PHONE_ERRAND_VAULT_ROOT: "/private" };
  expect(phoneErrandVault({})).toEqual({ root: undefined, privateOnly: false });
  expect(phoneErrandVault(config)).toEqual({ root: "/private", privateOnly: true });
  expect(phoneErrandVault({ ...config, OVERSEER_OBSIDIAN_VAULT_ROOT: "/general" })).toEqual({
    root: "/general",
    privateOnly: false,
  });
  expect(
    phoneErrandVault({ ...config, OVERSEER_SELFTEST_PHONE_TOOLS_FIXTURE: "yes" }).root,
  ).toBeUndefined();
});

test("calls read the Personal Reference note from whichever vault is configured", () => {
  const ambient = { OVERSEER_AMBIENT_VAULT_ROOT: "/ambient" };
  const errands = { ...ambient, OVERSEER_PHONE_ERRAND_VAULT_ROOT: "/errands" };
  expect(personalReferenceVault({})).toBeUndefined();
  expect(personalReferenceVault(ambient)).toBe("/ambient");
  expect(personalReferenceVault(errands)).toBe("/errands");
  expect(personalReferenceVault({ ...errands, OVERSEER_OBSIDIAN_VAULT_ROOT: "/general" })).toBe(
    "/general",
  );
  // A fixture reads only the vault made for it.
  const fixture = { ...errands, OVERSEER_SELFTEST_PHONE_TOOLS_FIXTURE: "yes" };
  expect(personalReferenceVault(fixture)).toBeUndefined();
  expect(personalReferenceVault({ ...fixture, OVERSEER_OBSIDIAN_VAULT_ROOT: "/made" })).toBe(
    "/made",
  );
});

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
