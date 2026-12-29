/**
 * A real runtime and ledger with the real brain operator over the loopback SSE fixture, and a
 * recording T3 double that is offline unless a test binds to it. Shared by the brain driver tests.
 */
import { afterEach } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type OperatorAction,
  type OperatorContract,
  type OperatorEvent,
  type OperatorManagerContract,
  type OperatorModelSelection,
  type OperatorResult,
  type OperatorTarget,
  OperatorUnavailableError,
  type TrustTier,
} from "@overseer/operator-contract";
import type { BrainUsageEvent } from "@overseer/brain-operator";
import { DEFAULT_VOICE_SETTINGS, type VoiceSettings } from "@overseer/protocol";
import { type ReplyJudge } from "@overseer/provider-openai";
import { fixtureCredentials, startCodexSseFixture } from "@overseer/brain-operator/testing";
import { z } from "zod";
import { command } from "./brain-driver-fixture.ts";
import { parseThreadId } from "./brain-transcript-store.ts";
import { Ledger, type OperatorDriverName } from "./ledger.ts";
import {
  type ChatDriver,
  brainFromEnvironment,
  DEFAULT_BRAIN_MODEL,
  OperatorDrivers,
} from "./operator-drivers.ts";
import { createOperatorRuntime, type OperatorRuntimeOptions } from "./runtime.ts";
import { resolveUsageVoiceSessionId } from "./usage-store.ts";

/** The session's own operator setting names a T3 model; the driver comes from the daemon. */
export const SETTINGS: VoiceSettings = {
  ...DEFAULT_VOICE_SETTINGS,
  operator: {
    ...DEFAULT_VOICE_SETTINGS.operator,
    options: [{ id: "reasoningEffort", value: "low" }],
  },
};

/** A T3 manager that is offline, except for threads a test bound to it beforehand. */
export class RecordingT3 implements OperatorManagerContract {
  readonly created: string[] = [];
  readonly actions: OperatorAction[] = [];
  readonly #listeners = new Set<(event: OperatorEvent) => void>();

  async create(voiceSessionId: string): Promise<OperatorContract> {
    this.created.push(voiceSessionId);
    throw new OperatorUnavailableError("unreachable");
  }

  async bind(target: OperatorTarget): Promise<OperatorContract> {
    const listeners = this.#listeners;
    const actions = this.actions;
    return {
      target,
      async dispatch(action): Promise<OperatorResult> {
        actions.push(action);
        if (action.kind === "prompt") {
          queueMicrotask(() => {
            for (const emit of listeners) {
              emit({
                kind: "assistant-text",
                threadId: target.threadId,
                eventId: `t3:${action.commandId}:text`,
                messageID: "t3-answer",
                text: "T3 answered",
                finalized: true,
              });
              emit({
                kind: "completed",
                threadId: target.threadId,
                eventId: `t3:${action.commandId}`,
              });
            }
          });
        }
        return { kind: "accepted", commandId: action.commandId };
      },
      async reconcile() {
        return undefined;
      },
      async events(signal) {
        const queue: OperatorEvent[] = [];
        let wake: (() => void) | undefined;
        const listener = (event: OperatorEvent) => {
          queue.push(event);
          wake?.();
        };
        listeners.add(listener);
        signal?.addEventListener("abort", () => wake?.(), { once: true });
        return (async function* () {
          try {
            for (;;) {
              if (signal?.aborted) return;
              if (queue.length) yield queue.shift()!;
              else await new Promise<void>((resolve) => (wake = resolve));
            }
          } finally {
            listeners.delete(listener);
          }
        })();
      },
    };
  }

  async deleteTarget(target: OperatorTarget) {
    return { kind: "verified-absent" as const, target };
  }
  async discard() {}
  settleWhenIdle() {}
  async catalog() {
    return { providers: [] };
  }
  availability() {
    return { status: "unavailable" as const, reason: "unreachable" as const };
  }
  async probe() {
    throw new OperatorUnavailableError("unreachable");
  }
}

/** Keeps who answered what, as the daemon does. */
export const recordsUsage = (ledger: Ledger) => (event: BrainUsageEvent) =>
  void ledger.usage.recordLlmUsage({
    ...event,
    voiceSessionId: resolveUsageVoiceSessionId(event.threadId),
    createdAt: event.timestamp,
  });

let cleanups: Array<() => unknown> = [];
/** Runs what the calling file's tests left to clean up, newest first, after each of them. */
export function useBrainDaemon() {
  afterEach(async () => {
    for (const cleanup of cleanups.toReversed()) await cleanup();
    cleanups = [];
  });
}
export const onCleanup = (cleanup: () => unknown) => void cleanups.push(cleanup);

export async function daemonParts(
  authenticate?: OperatorRuntimeOptions["authenticate"],
  fastmail?: OperatorRuntimeOptions["fastmailRead"],
  /** Other models that a chat can run, besides the one it begins with. */
  otherModels: readonly string[] = [],
  /** Claude for what is typed outside a call. Its key file is missing unless a test writes one. */
  chat?: OperatorModelSelection,
  /** What the owner can pick for that, and which of it has an account. */
  chatOffers?: ChatDriver["alternatives"],
  /** What the owner has written for the Brain in their settings. */
  ownerRule?: string,
) {
  const directory = mkdtempSync(join(tmpdir(), "brain-driver-"));
  cleanups.push(() => rmSync(directory, { recursive: true, force: true }));
  const fixture = startCodexSseFixture();
  cleanups.push(() => fixture.stop());
  const credentials = await fixtureCredentials();
  const path = join(directory, "ledger.sqlite");
  /** Opens the ledger as a daemon started with `OVERSEER_OPERATOR_DRIVER=<driver>` would. */
  const openLedger = (driver: OperatorDriverName, at = path) => {
    const ledger = new Ledger(at, SETTINGS);
    ledger.operatorDriver = driver;
    return ledger;
  };
  const start = async (
    ledger: Ledger,
    t3 = new RecordingT3(),
    brainEnabled = true,
    judgeReply?: ReplyJudge,
    wrapBrain?: (manager: OperatorManagerContract) => void,
    extra: Partial<OperatorRuntimeOptions> = {},
  ) => {
    let sessionTrustTier: ((sessionId: string) => TrustTier) | undefined;
    const brain = brainFromEnvironment(
      {
        ...(brainEnabled && { OVERSEER_BRAIN_CREDENTIALS: credentials }),
        OVERSEER_BRAIN_BASE_URL: fixture.baseUrl,
        ...(chat && { OVERSEER_ANTHROPIC_CREDENTIALS: join(directory, "anthropic.json") }),
      },
      ledger.brainTranscripts.transcripts,
      undefined,
      (sessionId, personaId) => ledger.personaSnapshot(sessionId, personaId),
      ownerRule,
      undefined,
      undefined,
      undefined,
      undefined,
      recordsUsage(ledger),
      undefined,
      (threadId) => sessionTrustTier?.(parseThreadId(threadId).voiceSessionId),
    );
    ledger.retireLegacyOperators();
    wrapBrain?.(brain.manager);
    const runtime = await createOperatorRuntime({
      operators: new OperatorDrivers(
        t3,
        {
          ...brain,
          ...(chat && {
            chat: { starting: chat, ...(chatOffers && { alternatives: chatOffers }) },
          }),
          alternatives: () => otherModels.map((model) => ({ provider: "openai-codex", model })),
        },
        (voiceSessionId, threadGeneration) =>
          ledger.operatorGenerationDriver(voiceSessionId, threadGeneration),
        undefined,
        () => ledger.defaultSettings().settings.operator.options,
      ),
      ledger,
      authenticate,
      fastmailRead: fastmail,
      ...(judgeReply && { judgeReply }),
      ...extra,
    });
    ({ sessionTrustTier } = runtime);
    return { runtime, t3 };
  };
  return { directory, fixture, openLedger, start };
}

export function reset(
  sessionId: string,
  connectionEpoch: number,
  commandId: string,
  generation: number,
) {
  return {
    ...command(sessionId, connectionEpoch, commandId),
    type: "SessionReset",
    payload: { expectedThreadGeneration: generation, expectedContextEpoch: generation },
  } as const;
}

export function enrollPhone(ledger: Ledger, deviceId: string, credential = "a".repeat(43)) {
  const enrollment = ledger.createAndroidEnrollmentTicket({
    origin: "https://fixture.invalid",
    displayName: "Fixture",
  });
  ledger.enrollAndroidDevice({
    ticket: JSON.parse(enrollment.payload).ticket,
    deviceId,
    credential,
    displayName: "Fixture",
  });
}

/** An authenticated control connection for sending commands. */
export async function connect(
  port: number,
  sessionId: string,
  init: Record<string, unknown> = { type: "resume", owner: "desktop" },
  clientId?: string,
) {
  const Socket = WebSocket as unknown as new (
    url: string,
    options?: Bun.WebSocketOptions,
  ) => WebSocket;
  const socket = new Socket(
    `ws://127.0.0.1:${port}/v1/control`,
    clientId ? { headers: { "x-client-id": clientId } } : undefined,
  );
  await new Promise<void>((resolve) =>
    socket.addEventListener("open", () => resolve(), { once: true }),
  );
  const errors: string[] = [];
  const messages: Record<string, unknown>[] = [];
  const listeners: ((message: Record<string, unknown>) => void)[] = [];
  const session = Promise.withResolvers<number>();
  socket.addEventListener("message", ({ data }) => {
    const message = JSON.parse(String(data));
    messages.push(message);
    if (message.type === "session") session.resolve(message.connectionEpoch);
    if (message.type === "error") errors.push(message.error.message);
    for (const listener of listeners) listener(message);
  });
  socket.send(JSON.stringify({ sessionId, provider: "openai", ...init }));
  const epoch = await session.promise;
  return {
    epoch,
    errors,
    messages,
    /** Hears each message from now on. */
    listen: (listener: (typeof listeners)[number]) => void listeners.push(listener),
    send: (message: unknown) => socket.send(JSON.stringify(message)),
    close: () => socket.close(),
  };
}

/** A reply judge that always finds part of the request unanswered. */
export const partial: ReplyJudge = async () => "partial";

/** What memory capture may keep from a session's first brain generation. */
export const captured = (ledger: Ledger, voiceSessionId: string) =>
  ledger.brainTranscripts
    .readPage({ voiceSessionId, threadGeneration: 1 }, 0, 1_000)
    .flatMap((row) => (row.capture ? [row.capture] : []));

export const outcomes = (ledger: Ledger, sessionId: string) =>
  ledger
    .replay(sessionId, 0)
    .events.filter((event) => event.type === "TaskCompleted" || event.type === "TaskFailed");

/** Rewrites only the voices frozen in a session's persona snapshot. */
export function setSnapshotVoices(ledger: Ledger, sessionId: string, voices: unknown) {
  const row = ledger.database
    .query<{ snapshot_json: string }, [string]>(
      "SELECT snapshot_json FROM session_persona_snapshots WHERE session_id = ?",
    )
    .get(sessionId)!;
  ledger.database
    .query("UPDATE session_persona_snapshots SET snapshot_json = ? WHERE session_id = ?")
    .run(JSON.stringify({ ...JSON.parse(row.snapshot_json), voices }), sessionId);
}

export function collidingPortable(name: string) {
  let invocations = 0;
  const portableRead: OperatorRuntimeOptions["portableRead"] = {
    bind: () => ({
      tools: [{ name, description: "Fixture collision", inputSchema: z.strictObject({}) }],
      async invoke() {
        invocations++;
        throw new Error("Portable read shadowed the reserved tool");
      },
    }),
  };
  return { portableRead, invocations: () => invocations };
}

export const tandem = (effort: string) => ({
  name: effort,
  description: `${effort} effort`,
  model: {
    instanceId: "openai-codex",
    model: DEFAULT_BRAIN_MODEL,
    options: [{ id: "reasoningEffort", value: effort }],
  },
});
