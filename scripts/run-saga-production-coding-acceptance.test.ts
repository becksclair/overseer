import { describe, expect, test } from "bun:test";
import { installInterruptedCleanup } from "./run-saga-production-artifact-integration.ts";
import {
  createCleanupOwnedLeaseAcquisition,
  createSerializedProductionCodingCleanup,
} from "./run-saga-production-coding-acceptance.ts";

describe("production coding acceptance interruption cleanup", () => {
  test("acquires a remotely prepared lease for cleanup before caller assignment resumes", async () => {
    let resolvePreparation!: (value: { credential: string }) => void;
    const remotePreparation = new Promise<{ credential: string }>((resolve) => {
      resolvePreparation = resolve;
    });
    const acquisition = createCleanupOwnedLeaseAcquisition<{ credential: string }>();
    const caller = acquisition.start(remotePreparation);
    const cleanupCredential = acquisition.credentialForCleanup();

    resolvePreparation({ credential: "opaque-cleanup-owned-lease" });

    expect(await cleanupCredential).toBe("opaque-cleanup-owned-lease");
    expect((await caller).credential).toBe("opaque-cleanup-owned-lease");
  });

  for (const [phase, owned] of [
    ["build", ["build", "temporary", "staged"]],
    ["lease", ["build", "lease", "temporary", "staged"]],
    ["application", ["application", "build", "lease", "temporary", "staged"]],
  ] as const) {
    test(`serializes ${phase} interruption cleanup and attempts each owned resource once`, async () => {
      const listeners = new Map<string, () => void>();
      const attempted: string[] = [];
      let exitCode: number | undefined;
      let exited = false;
      const cleanup = createSerializedProductionCodingCleanup(
        owned.map((resource) => async () => {
          attempted.push(resource);
          if (resource === "lease") throw new Error("cleanup continues after a lease failure");
        }),
      );
      installInterruptedCleanup(cleanup, {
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
      });

      listeners.get("SIGTERM")?.();
      await cleanup();
      await cleanup();

      expect(attempted).toEqual(owned);
      expect(exitCode).toBe(143);
      expect(exited).toBe(true);
      expect(listeners).toHaveLength(0);
    });
  }
});
