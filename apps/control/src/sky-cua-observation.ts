import {
  computerObservation,
  skyCuaObserveTool,
  type OperatorToolBinding,
} from "@overseer/operator-contract";
import type { WindowLookup } from "@overseer/protocol";
import { daemonToolScopeKey, type DaemonToolScope } from "./daemon-tool-approvals.ts";

export type CaptureWindow = (
  target: WindowLookup,
  signal: AbortSignal,
  isCurrent: () => boolean,
) => Promise<{
  png: Uint8Array;
  verify: () => Promise<boolean>;
}>;
export const skyCuaObserveToolName = skyCuaObserveTool.name;
const denied = { kind: "denied", reason: "Window observation is no longer authorized." } as const;
const unavailable = { kind: "unavailable", reason: "Window observation unavailable." } as const;
const consentLifetimeMs = 60_000;

/** One selection belongs to the original dispatch even when the operator rebinds. */
export function selectWindow(scope: DaemonToolScope, target: WindowLookup, createdAt: string) {
  const key = daemonToolScopeKey(scope);
  const selected = { ...target };
  const age = Date.now() - Date.parse(createdAt);
  const remaining = age >= 0 && age < consentLifetimeMs ? consentLifetimeMs - age : 0;
  const deadline = performance.now() + remaining;
  const expiry = AbortSignal.timeout(remaining);
  const expired = () => expiry.aborted || performance.now() >= deadline;
  let spent = false;
  return {
    kind: "window" as const,
    bind(
      expected: DaemonToolScope,
      capture: CaptureWindow,
      admitted: Promise<boolean>,
      isCurrent: () => boolean,
    ): OperatorToolBinding | undefined {
      if (expired() || spent || daemonToolScopeKey(expected) !== key) return;
      let verify: (() => Promise<boolean>) | undefined;
      return {
        async verifyObservation() {
          if (!verify || expired() || !isCurrent()) return false;
          return (await verify()) && !expired() && isCurrent();
        },
        tools: [skyCuaObserveTool],
        async invoke(name, args, { signal }) {
          if (
            spent ||
            name !== skyCuaObserveToolName ||
            !skyCuaObserveTool.inputSchema.safeParse(args).success
          )
            return denied;
          spent = true;
          const lifetime = signal ? AbortSignal.any([signal, expiry]) : expiry;
          const current = () => !lifetime.aborted && !expired() && isCurrent();
          let png: Uint8Array | undefined;
          try {
            if (!(await admitted) || !current()) return denied;
            const frame = await capture(selected, lifetime, current);
            png = frame.png;
            if (!current()) return denied;
            verify = frame.verify;
            const result = computerObservation({ png, isCurrent: current });
            png = undefined; // Ownership passes to the single-use image consumer.
            return result;
          } catch {
            // A capture error can contain window titles, paths or provider details.
            return unavailable;
          } finally {
            png?.fill(0);
          }
        },
      };
    },
  };
}
