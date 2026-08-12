import { describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import {
  countListeningPort,
  environmentWithoutProductionSecrets,
  installInterruptedCleanup,
  localFallbackStateFrom,
  productionArtifactIntegrationInputs,
  rendererInspectionEnvironment,
  runAllCleanupActions,
  sanitizedProductionProof,
  SAGA_PRODUCTION_ARTIFACT_OPT_IN,
  stopProcessGroupById,
  throwIfInterrupted,
} from "./run-saga-production-artifact-integration";

const completeEnvironment = {
  OVERSEER_SAGA_PRODUCTION_ARTIFACT_READ_ONLY: SAGA_PRODUCTION_ARTIFACT_OPT_IN,
  OVERSEER_CONTROL_TOKEN: "protected-token",
  EWC_NATIVE_ARTIFACT: "/private/ewc/native.node",
};

describe("Saga production artifact integration", () => {
  test("fails closed before work unless every explicit input is present", () => {
    expect(() => productionArtifactIntegrationInputs({})).toThrow(
      "OVERSEER_SAGA_PRODUCTION_ARTIFACT_READ_ONLY must equal",
    );
    expect(() =>
      productionArtifactIntegrationInputs({
        OVERSEER_SAGA_PRODUCTION_ARTIFACT_READ_ONLY: SAGA_PRODUCTION_ARTIFACT_OPT_IN,
      }),
    ).toThrow("OVERSEER_CONTROL_TOKEN is required");
    expect(() =>
      productionArtifactIntegrationInputs({
        ...completeEnvironment,
        OVERSEER_CONTROL_TOKEN: undefined,
      }),
    ).toThrow("OVERSEER_CONTROL_TOKEN is required");
    expect(() =>
      productionArtifactIntegrationInputs({
        ...completeEnvironment,
        EWC_NATIVE_ARTIFACT: undefined,
      }),
    ).toThrow("EWC_NATIVE_ARTIFACT is required");
    expect(() =>
      productionArtifactIntegrationInputs({
        ...completeEnvironment,
        EWC_NATIVE_ARTIFACT: "relative/native.node",
      }),
    ).toThrow("must be an absolute path");
    expect(() =>
      productionArtifactIntegrationInputs({
        ...completeEnvironment,
        OVERSEER_CONTROL_URL: "ws://127.0.0.1:8787/v1/control",
      }),
    ).toThrow("OVERSEER_CONTROL_URL must be unset");
    expect(productionArtifactIntegrationInputs(completeEnvironment)).toEqual({
      controlToken: "protected-token",
      nativeArtifact: "/private/ewc/native.node",
    });
  });

  test("strips every production credential and integration authority from build children", () => {
    const sanitized = environmentWithoutProductionSecrets({
      ...completeEnvironment,
      OVERSEER_DESKTOP_DEV_URL: "http://127.0.0.1:5173",
      OVERSEER_SAGA_INTEGRATION_READ_ONLY: "opt-in",
      OVERSEER_SAGA_INTEGRATION_CONTROL_URL: "wss://example.test/v1/control",
      OVERSEER_SAGA_INTEGRATION_CONTROL_TOKEN: "other-secret",
      SAFE_VALUE: "retained",
    });
    expect(sanitized).toEqual({
      EWC_NATIVE_ARTIFACT: "/private/ewc/native.node",
      SAFE_VALUE: "retained",
    });
  });

  test("gives renderer inspection only its loopback target and staged-root attestation", () => {
    expect(
      rendererInspectionEnvironment(43210, "/private/staged", {
        PATH: "/usr/bin",
        OVERSEER_CONTROL_TOKEN: "must-not-survive",
        OVERSEER_SAGA_PRODUCTION_ARTIFACT_READ_ONLY: SAGA_PRODUCTION_ARTIFACT_OPT_IN,
      }),
    ).toEqual({
      PATH: "/usr/bin",
      CDP_PORT: "43210",
      STAGED_ROOT: "/private/staged",
    });
  });

  test("detects exact overseerd processes and listening port 8787 in proc snapshots", () => {
    const tcp = [
      "  sl  local_address rem_address st",
      "   0: 0100007F:2253 00000000:0000 0A",
      "   1: 0100007F:2253 00000000:0000 01",
      "   2: 0100007F:2254 00000000:0000 0A",
    ].join("\n");
    expect(countListeningPort(tcp, 8787)).toBe(1);
    expect(localFallbackStateFrom(["overseerd\n", "electron\n"], [tcp, tcp])).toEqual({
      overseerdProcesses: 1,
      port8787Listeners: 2,
    });
  });

  test("emits only the fixed sanitized proof schema", () => {
    const zero = { overseerdProcesses: 0, port8787Listeners: 0 };
    const proof = sanitizedProductionProof(
      {
        artifactRenderer: true,
        healthOnline: true,
        catalogAvailable: true,
        catalogBodyKeys: ["hasMore", "nextCursor", "sessions"],
        catalogEnvelopeValid: true,
        sessionCount: 3,
        token: "must-not-survive",
        sessions: [{ private: "must-not-survive" }],
      } as never,
      { before: zero, during: zero, after: zero },
    );
    expect(proof).toEqual({
      kind: "saga-production-artifact-integration",
      outcome: "observed-pass",
      endpoint: "canonical-saga",
      productionRuntime: true,
      artifactRenderer: true,
      healthOnline: true,
      authenticatedSessionCatalog: true,
      catalogBodyKeys: ["hasMore", "nextCursor", "sessions"],
      sessionCount: 3,
      localFallback: { before: zero, during: zero, after: zero },
    });
    expect(JSON.stringify(proof)).not.toContain("must-not-survive");
  });

  test("uses the strict paged history envelope without the removed catalog IPC", async () => {
    const [integrationSource, spikeSource] = await Promise.all([
      readFile(join(import.meta.dir, "run-saga-production-artifact-integration.ts"), "utf8"),
      readFile(join(import.meta.dir, "../spikes/desktop-session-library.ts"), "utf8"),
    ]);
    for (const source of [integrationSource, spikeSource]) {
      expect(source).not.toMatch(/history\.catalog\s*\(/);
      expect(source).toContain("history.page({ limit: 50 })");
    }
    expect(integrationSource).toContain("catalogEnvelopeValid");
    expect(spikeSource).toContain("catalogEnvelopeValid");
  });

  test("contains no token discovery or Saga credential-file access", async () => {
    const source = await readFile(
      join(import.meta.dir, "run-saga-production-artifact-integration.ts"),
      "utf8",
    );
    expect(source).not.toContain("/srv/services-state");
    expect(source).not.toMatch(/\bssh\b/);
    expect(source).not.toContain("OVERSEER_SAGA_INTEGRATION_CONTROL_TOKEN =");
    expect(source).toContain("process.env");
  });

  test("stops the exact process group even after its leader has exited", async () => {
    let exists = true;
    let now = 0;
    const signals: NodeJS.Signals[] = [];
    await stopProcessGroupById(1234, {
      exists: () => exists,
      signal: (_pid, signal) => {
        signals.push(signal);
        if (signal === "SIGKILL") exists = false;
      },
      sleep: async (milliseconds) => {
        now += milliseconds;
      },
      now: () => now,
    });
    expect(signals).toEqual(["SIGTERM", "SIGKILL"]);
  });

  test("attempts every test-owned cleanup action after an earlier failure", async () => {
    const attempted: string[] = [];
    const errors = await runAllCleanupActions([
      async () => {
        attempted.push("after-state");
        throw new Error("snapshot failed");
      },
      async () => {
        attempted.push("profile");
      },
      async () => {
        attempted.push("staged-artifact");
      },
    ]);
    expect(attempted).toEqual(["after-state", "profile", "staged-artifact"]);
    expect(errors).toHaveLength(1);
  });

  test("on interruption cleans test-owned resources before exiting", async () => {
    const listeners = new Map<string, () => void>();
    const attempted: string[] = [];
    let exitCode: number | undefined;
    let exited = false;
    let interrupted = false;
    const dispose = installInterruptedCleanup(
      async () => {
        expect(interrupted).toBe(true);
        await runAllCleanupActions([
          async () => {
            attempted.push("artifact-group");
          },
          async () => {
            attempted.push("build-group");
          },
          async () => {
            attempted.push("temporary-root");
          },
          async () => {
            attempted.push("staged-root");
          },
        ]);
      },
      {
        once: (signal, listener) => listeners.set(signal, listener),
        off: (signal) => listeners.delete(signal),
        get exitCode() {
          return exitCode;
        },
        set exitCode(value) {
          exitCode = value;
        },
        exit: () => {
          exited = true;
          return undefined as never;
        },
      },
      () => {
        interrupted = true;
      },
    );
    listeners.get("SIGTERM")?.();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(attempted).toEqual(["artifact-group", "build-group", "temporary-root", "staged-root"]);
    expect(exitCode).toBe(143);
    expect(exited).toBe(true);
    expect(listeners).toHaveLength(0);
    expect(() => throwIfInterrupted(interrupted)).toThrow("production integration interrupted");
    dispose();
  });
});
