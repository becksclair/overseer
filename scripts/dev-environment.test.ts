import { describe, expect, test } from "bun:test";
import { defaultDevelopmentPort, resolveDevelopmentEnvironment } from "./dev-environment";

describe("development environment", () => {
  test("uses the conventional port for the main checkout", () => {
    expect(defaultDevelopmentPort("/repo/overseer", "/repo/overseer")).toBe(8787);
  });

  test("gives worktrees stable checkout-specific coordination values", () => {
    const first = resolveDevelopmentEnvironment(
      "/repo/.codex/worktrees/1234/overseer",
      "/repo/overseer",
      {},
    );
    const repeated = resolveDevelopmentEnvironment(
      "/repo/.codex/worktrees/1234/overseer",
      "/repo/overseer",
      {},
    );
    const second = resolveDevelopmentEnvironment(
      "/repo/.codex/worktrees/5678/overseer",
      "/repo/overseer",
      {},
    );

    expect(repeated).toEqual(first);
    expect(second.OVERSEER_PORT).not.toBe(first.OVERSEER_PORT);
    expect(second.OVERSEER_CONTROL_TOKEN).not.toBe(first.OVERSEER_CONTROL_TOKEN);
    expect(first.OVERSEER_CONTROL_URL).toBe(`ws://127.0.0.1:${first.OVERSEER_PORT}/v1/control`);
    expect(first.OVERSEER_DATABASE).toBe(
      "/repo/.codex/worktrees/1234/overseer/.overseer/overseer.sqlite",
    );
    expect(first.OVERSEER_DESKTOP_DEV_URL).toBe(
      `http://127.0.0.1:${first.OVERSEER_DESKTOP_DEV_PORT}`,
    );
    expect(second.OVERSEER_DESKTOP_DEV_PORT).not.toBe(first.OVERSEER_DESKTOP_DEV_PORT);
  });

  test("preserves explicit overrides", () => {
    expect(
      resolveDevelopmentEnvironment("/worktree", "/main", {
        OVERSEER_CONTROL_TOKEN: "chosen-token",
        OVERSEER_CONTROL_URL: "ws://localhost:4567/v1/control",
        OVERSEER_DATABASE: "/tmp/chosen.sqlite",
        OVERSEER_DESKTOP_DEV_PORT: "4568",
        OVERSEER_DESKTOP_DEV_URL: "http://localhost:4568",
        OVERSEER_PORT: "4567",
      }),
    ).toEqual({
      OVERSEER_CONTROL_TOKEN: "chosen-token",
      OVERSEER_CONTROL_URL: "ws://localhost:4567/v1/control",
      OVERSEER_DATABASE: "/tmp/chosen.sqlite",
      OVERSEER_DESKTOP_DEV_PORT: "4568",
      OVERSEER_DESKTOP_DEV_URL: "http://localhost:4568",
      OVERSEER_PORT: "4567",
      OVERSEER_PROJECT_DIR: "/worktree",
    });
  });

  test("rejects invalid explicit ports", () => {
    expect(() =>
      resolveDevelopmentEnvironment("/worktree", "/main", { OVERSEER_PORT: "not-a-port" }),
    ).toThrow("OVERSEER_PORT must be an integer");
    expect(() =>
      resolveDevelopmentEnvironment("/worktree", "/main", {
        OVERSEER_DESKTOP_DEV_PORT: "70000",
      }),
    ).toThrow("OVERSEER_DESKTOP_DEV_PORT must be an integer");
  });

  test("rejects remote development daemon overrides", () => {
    expect(() =>
      resolveDevelopmentEnvironment("/worktree", "/main", {
        OVERSEER_CONTROL_URL: "wss://overseer.heliasar.com/v1/control",
      }),
    ).toThrow("must be a canonical loopback ws URL");
  });

  test("accepts the canonical IPv6 loopback daemon URL", () => {
    expect(
      resolveDevelopmentEnvironment("/worktree", "/main", {
        OVERSEER_CONTROL_URL: "ws://[::1]:4567/v1/control",
      }).OVERSEER_CONTROL_URL,
    ).toBe("ws://[::1]:4567/v1/control");
  });
});
