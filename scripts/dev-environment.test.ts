import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import {
  defaultDevelopmentPort,
  inheritedPersonalMemoryVariables,
  resolveDevelopmentEnvironment,
} from "./dev-environment";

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
      OVERSEER_FIREWORKS_SERVICE_TIER: "priority",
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

  test("drops inherited personal memory and capture variables while keeping isolated dev settings", () => {
    expect(
      inheritedPersonalMemoryVariables({
        OVERSEER_HINDSIGHT_PRODUCTION_BASE_URL: "https://production.invalid",
        OVERSEER_HINDSIGHT_PRODUCTION_COMPANION_TOKEN: "prod-token",
        OVERSEER_HINDSIGHT_MCP_URL: "https://legacy.invalid/mcp/kate/",
        OVERSEER_HINDSIGHT_TOKEN: "legacy-token",
        OVERSEER_HINDSIGHT_CAPTURE: "1",
        HINDSIGHT_API_KEY: "ambient-key",
        COLLECTIVE_CAPTURE_ENDPOINT: "https://capture.invalid",
        T3_CAPTURE_SOURCE: "1",
        OVERSEER_HINDSIGHT_DEV_BASE_URL: "https://dev.invalid",
        OVERSEER_HINDSIGHT_DEV_PEER_ID: "kate-dev",
        "HINDSIGHT_BAD;NAME": "ignored",
        OPENAI_API_KEY: "synthetic",
      }),
    ).toEqual([
      "COLLECTIVE_CAPTURE_ENDPOINT",
      "HINDSIGHT_API_KEY",
      "OVERSEER_HINDSIGHT_CAPTURE",
      "OVERSEER_HINDSIGHT_MCP_URL",
      "OVERSEER_HINDSIGHT_PRODUCTION_BASE_URL",
      "OVERSEER_HINDSIGHT_PRODUCTION_COMPANION_TOKEN",
      "OVERSEER_HINDSIGHT_TOKEN",
      "T3_CAPTURE_SOURCE",
    ]);

    const output = Bun.spawnSync(
      [process.execPath, "--no-env-file", join(import.meta.dir, "dev-environment.ts")],
      {
        env: {
          PATH: process.env.PATH ?? "/usr/bin:/bin",
          OVERSEER_HINDSIGHT_PRODUCTION_COMPANION_TOKEN: "synthetic-prod-token",
          OVERSEER_HINDSIGHT_MCP_URL: "https://legacy.invalid/mcp/personal/",
          OVERSEER_HINDSIGHT_DEV_PEER_ID: "kate-dev",
        },
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    expect(output.exitCode).toBe(0);
    const script = output.stdout.toString();
    expect(script).toContain("unset OVERSEER_HINDSIGHT_MCP_URL\n");
    expect(script).toContain("unset OVERSEER_HINDSIGHT_PRODUCTION_COMPANION_TOKEN\n");
    expect(script).not.toContain("unset OVERSEER_HINDSIGHT_DEV_PEER_ID");
    expect(script).not.toContain("synthetic-prod-token");
  });
});
