import type { Database } from "bun:sqlite";
import { expect } from "bun:test";
import { join } from "node:path";
import type { OperatorAvailability } from "@overseer/operator-contract";
import { task } from "../brain-driver-fixture.ts";
import { DaemonToolPolicy } from "../daemon-tool-policy.ts";
import { Ledger } from "../ledger.ts";
import { startBoundSession } from "../test-support.ts";
import {
  type BrainFilter,
  bindBrainEvidence,
  findBrainEvidence,
  migrateBrainEvidence,
} from "./brain-evidence.ts";
import { findProceduresToolName as search } from "./discovery.ts";
import { openHistory, recoverSkillWrites } from "./history.ts";
import { databases, project } from "./test-fixture.ts";

export async function nextBrainEvidence(db: Database, filter: BrainFilter = {}) {
  await recoverSkillWrites(db);
  return db.transaction(() => findBrainEvidence(db, filter))();
}

export const sessionId = "synthetic-session";
export const ownerId = "synthetic-owner";
export const model = "get_current_model";
export const voice = "get_session_voice";
export const health = "get_daemon_health";
export { search };
export const latest = { sessionId, ownerId, threadGeneration: 1, latestOnly: true };
export const results: Record<string, unknown> = {
  [model]: {
    kind: "untrusted",
    source: "current-model",
    data: { model: "gpt-synthetic", effort: "medium" },
  },
  [voice]: {
    kind: "untrusted",
    source: "session-voice",
    data: { provider: "openai", voice: "synthetic-voice" },
  },
  [health]: { kind: "result", ok: true },
  [search]: { kind: "unavailable", reason: "There are no saved procedures" },
};

export function setup() {
  const workspace = project();
  const file = join(workspace, "ledger.sqlite");
  const state = join(workspace, "reviewed.sqlite");
  const ledger = new Ledger(file);
  databases.push(ledger.database);
  ledger.operatorDriver = "brain";
  migrateBrainEvidence(ledger.database);
  const connectionEpoch = startBoundSession(ledger, sessionId, "openai", "desktop", {
    voiceSessionId: sessionId,
    threadGeneration: 1,
    contextEpoch: 1,
    opencodeSessionId: sessionId + "/1",
    directory: "brain",
    agent: "brain",
    providerId: "codex",
    modelId: "gpt-synthetic",
    variant: "[]",
  });
  ledger.appendEvent(sessionId, connectionEpoch, {
    type: "SessionReady",
    eventId: "synthetic-ready",
    source: "system",
    ingestionPolicy: "exclude",
    payload: { owner: "desktop", resumed: false },
  });
  const reopen = () => {
    const db = openHistory(file, state);
    databases.push(db);
    return db;
  };
  const db = reopen();
  let n = 0;
  async function run(
    instruction: string,
    tools: string[],
    options: {
      owner?: string;
      excluded?: boolean;
      current?: boolean;
      result?: unknown;
      found?: unknown;
      sequence?: unknown[];
      /** Arguments for each call, by position. Calls default to `{}`. */
      args?: unknown[];
      snapshots?: OperatorAvailability[];
      failed?: boolean;
      acceptedOnly?: boolean;
      sources?: readonly string[];
      /** It was typed on a call after something private, so what was said there comes along. */
      isAfterPrivate?: boolean;
    } = {},
  ) {
    const dispatchId = "synthetic-command-" + ++n;
    const reply = (name: string) =>
      options.result ?? (name === search ? options.found : undefined) ?? results[name];
    const command = task(sessionId, connectionEpoch, dispatchId, instruction);
    const scope = {
      sessionId,
      dispatchId,
      connectionEpoch,
      taskId: command.taskId,
      ownerId: options.owner ?? ownerId,
      threadGeneration: 1,
      contextEpoch: 1,
    };
    const base = { source: "operator", ingestionPolicy: "eligible" } as const;
    ledger.commitCommand(
      { ...command, ...(options.excluded && { ingestionPolicy: "exclude" }) },
      () => [
        {
          ...base,
          type: "TaskAccepted",
          eventId: "accepted:" + dispatchId,
          taskId: command.taskId,
          payload: {},
        },
      ],
      undefined,
      undefined,
      undefined,
      options.isAfterPrivate ? { afterHiddenQuestion: {} } : undefined,
    );
    if (options.acceptedOnly) return dispatchId;
    const snapshots = options.snapshots?.slice();
    const policy =
      snapshots &&
      new DaemonToolPolicy(ledger, {
        availabilitySnapshot: () => snapshots.shift(),
      }).bind("user", () => scope);
    let position = 0;
    const binding = bindBrainEvidence(
      ledger.database,
      scope,
      {
        tools: [],
        async invoke(name) {
          return policy ? policy.invoke(name, {}) : (options.sequence?.[position++] ?? reply(name));
        },
      },
      () => options.current ?? true,
    );
    for (const [index, name] of tools.entries()) {
      const itemId = "synthetic-call-" + index;
      ledger.appendTaskEvent(dispatchId, {
        ...base,
        type: "TaskProgress",
        eventId: dispatchId + index,
        payload: { message: name, itemId },
      });
      const result = await binding.invoke(name, options.args?.[index] ?? {}, {
        toolCallId: itemId,
        untrustedSources: options.sources,
      });
      if (policy) expect(result).toMatchObject({ kind: "result", ok: true });
      else expect(result).toBe(options.sequence?.[index] ?? reply(name));
    }
    const eventId = "terminal:" + dispatchId;
    ledger.appendTaskEvent(
      dispatchId,
      options.failed
        ? {
            ...base,
            eventId,
            type: "TaskFailed",
            payload: { code: "synthetic", message: "failed", retryable: false },
          }
        : {
            ...base,
            eventId,
            type: "TaskCompleted",
            payload: { summary: "synthetic untrusted summary" },
          },
    );
    return dispatchId;
  }
  return {
    workspace,
    ledger,
    db,
    reopen,
    run,
    paths: { workspace, ledgerPath: file, statePath: state },
  };
}
