import { describe, expect, test } from "bun:test";
import {
  SAGA_PRODUCTION_CODING_OPT_IN,
  deleteExactLeaseSession,
  environmentWithoutSagaProductionSecrets,
  sagaProductionCodingInputs,
  sanitizedProductionCodingResult,
  type DeletionStatus,
} from "./saga-production-coding-lease-client.ts";

describe("Saga production coding input guard", () => {
  test("fails closed before network unless every explicit input is present", () => {
    expect(() => sagaProductionCodingInputs({})).toThrow(
      "OVERSEER_SAGA_PRODUCTION_CODING_ACCEPTANCE",
    );
    expect(() =>
      sagaProductionCodingInputs({
        OVERSEER_SAGA_PRODUCTION_CODING_ACCEPTANCE: SAGA_PRODUCTION_CODING_OPT_IN,
      }),
    ).toThrow("OVERSEER_CONTROL_TOKEN");
    expect(() =>
      sagaProductionCodingInputs({
        OVERSEER_SAGA_PRODUCTION_CODING_ACCEPTANCE: SAGA_PRODUCTION_CODING_OPT_IN,
        OVERSEER_CONTROL_TOKEN: "protected",
        EWC_NATIVE_ARTIFACT: "relative.node",
      }),
    ).toThrow("absolute path");
    expect(() =>
      sagaProductionCodingInputs({
        OVERSEER_SAGA_PRODUCTION_CODING_ACCEPTANCE: SAGA_PRODUCTION_CODING_OPT_IN,
        OVERSEER_CONTROL_TOKEN: "protected",
        EWC_NATIVE_ARTIFACT: "/artifact.node",
        OVERSEER_CONTROL_URL: "ws://127.0.0.1:8787/v1/control",
      }),
    ).toThrow("must be unset");
    expect(
      sagaProductionCodingInputs({
        OVERSEER_SAGA_PRODUCTION_CODING_ACCEPTANCE: SAGA_PRODUCTION_CODING_OPT_IN,
        OVERSEER_CONTROL_TOKEN: "protected",
        EWC_NATIVE_ARTIFACT: "/artifact.node",
      }),
    ).toEqual({ controlToken: "protected", nativeArtifact: "/artifact.node" });
  });

  test("removes protected values from build and diagnostic child environments", () => {
    const sanitized = environmentWithoutSagaProductionSecrets({
      SAFE: "retained",
      OVERSEER_CONTROL_TOKEN: "secret-token",
      OVERSEER_PRODUCTION_CODING_LEASE: "secret-lease",
      OVERSEER_SAGA_PRODUCTION_CODING_ACCEPTANCE: SAGA_PRODUCTION_CODING_OPT_IN,
      OVERSEER_CONTROL_URL: "wss://unexpected",
    });
    expect(sanitized).toEqual({ SAFE: "retained" });
    expect(JSON.stringify(sanitized)).not.toContain("secret");
  });
});

describe("exact normal session deletion", () => {
  const identity = { voiceSessionId: "voice-owned", opencodeSessionId: "opencode-owned" };

  test("uses preview, exact confirmation, and verifies catalog absence", async () => {
    const calls: string[] = [];
    expect(
      await deleteExactLeaseSession(identity, {
        async preview(sessionId) {
          calls.push(`preview:${sessionId}`);
          return { confirmationToken: "confirmation" };
        },
        async confirm(sessionId, token) {
          calls.push(`confirm:${sessionId}:${token}`);
          return { deletionOperationId: "delete-1", state: "finalized" };
        },
        async retry() {
          throw new Error("retry must not run");
        },
        async sessionExists(sessionId) {
          calls.push(`exists:${sessionId}`);
          return false;
        },
      }),
    ).toEqual({ deletionOperationId: "delete-1", retryCount: 0, verifiedAbsent: true });
    expect(calls).toEqual([
      "preview:voice-owned",
      "confirm:voice-owned:confirmation",
      "exists:voice-owned",
    ]);
  });

  test("retries only the recorded operation and accepts only finalized absence", async () => {
    const retries: string[] = [];
    const retryStates: DeletionStatus[] = [
      { deletionOperationId: "delete-owned", state: "indeterminate" },
      { deletionOperationId: "delete-owned", state: "finalized" },
    ];
    const result = await deleteExactLeaseSession(identity, {
      async preview() {
        return { confirmationToken: "confirmation" };
      },
      async confirm() {
        return { deletionOperationId: "delete-owned", state: "failed" };
      },
      async retry(operationId) {
        retries.push(operationId);
        return retryStates.shift()!;
      },
      async sessionExists() {
        return false;
      },
    });
    expect(result).toEqual({
      deletionOperationId: "delete-owned",
      retryCount: 2,
      verifiedAbsent: true,
    });
    expect(retries).toEqual(["delete-owned", "delete-owned"]);
  });

  test("fails when finalization does not remove the exact session", async () => {
    await expect(
      deleteExactLeaseSession(identity, {
        async preview() {
          return { confirmationToken: "confirmation" };
        },
        async confirm() {
          return { deletionOperationId: "delete-owned", state: "finalized" };
        },
        async retry() {
          throw new Error("unused");
        },
        async sessionExists() {
          return true;
        },
      }),
    ).rejects.toThrow("session still exists");
  });
});

test("sanitized evidence contains no lease, token, path, or provider identity", () => {
  const evidence = sanitizedProductionCodingResult({
    appPassed: true,
    status: {
      runId: "run-owned",
      state: "dispatched",
      fixtureRelativePath: ".overseer/production-coding-acceptance/run-owned",
      voiceSessionId: "voice-secret",
      opencodeSessionId: "opencode-secret",
      instructionDispatched: true,
      fixture: {
        present: true,
        artifactChanged: true,
        files: ["acceptance-target.test.ts", "acceptance-target.ts"],
        targetName: "acceptance-target.ts",
        testName: "acceptance-target.test.ts",
      },
    },
    deletion: { retryCount: 0, verifiedAbsent: true },
    fixtureReleased: true,
    localFallbackAbsent: true,
  });
  expect(evidence.outcome).toBe("observed-pass");
  expect(JSON.stringify(evidence)).not.toMatch(/secret|run-owned|\.overseer\//);
});
