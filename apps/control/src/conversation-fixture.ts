import type { Database } from "bun:sqlite";
import { spyOn } from "bun:test";
import type { EventEnvelope, SessionCall } from "@overseer/protocol";
import { CallRecords } from "./call-records.ts";
import { ConversationReader } from "./conversation-reader.ts";
import type { UnsettledCall } from "./conversation-snapshot.ts";
import type { Ledger } from "./ledger.ts";
import { append, enrollPhone, startSession } from "./main-conversation-fixture.ts";
import { OP_RESOLVE_SECRET_TOOL_NAME } from "./looked-up-passwords.ts";
import { noteWork } from "./requests.ts";

/** The reader as the runtime makes it, over the calls that the ledger has. */
export function conversationReader(
  ledger: Ledger,
  {
    live = [],
    onError = (error) => {
      throw error;
    },
  }: { live?: readonly UnsettledCall[]; onError?: (error: unknown) => void } = {},
) {
  const records = new CallRecords(ledger.database);
  const stateOf = (sessionId: string) => {
    const liveCallId = live.find(([session]) => session === sessionId)?.[1];
    return { ...(liveCallId && { liveCallId }), writing: () => false, canWrite: true };
  };
  return new ConversationReader({
    database: ledger.database,
    conversationId: () => ledger.conversation.id,
    calls: (sessionId, callIds) => records.named(sessionId, callIds, stateOf(sessionId)),
    call: (sessionId, callId) => records.get(sessionId, callId, stateOf(sessionId)),
    unsettledCalls: () => live,
    chooseLeg: () => ({ sessionId: "next", provider: "openai", mode: "start" }),
    onError,
  });
}

/** A connection of a call, which is its first one unless `callId` names another. */
export function connectCall(
  ledger: Ledger,
  sessionId: string,
  leg: string,
  at: string,
  callId = leg,
) {
  ledger.database
    .query(`
      INSERT INTO voice_call_usage (voice_session_id, provider_session_id, logical_call_id,
        pricing_version, seconds, first_seen_at, updated_at) VALUES (?1, ?2, ?3, '1', 30, ?4, ?4)
    `)
    .run(sessionId, leg, callId, at);
  new CallRecords(ledger.database).open(sessionId, callId, at, false);
}

/** Records which connection of a call asked for a task, and whether it was told the answer. */
export function delegate(
  ledger: Ledger,
  sessionId: string,
  leg: string,
  taskId: string,
  answered?: number,
) {
  // Only the link matters here, not the command that asked for the work.
  ledger.database.exec("PRAGMA foreign_keys = OFF");
  ledger.database
    .query(`
      INSERT OR REPLACE INTO delegations
      VALUES (?1, ?2, ?1, ?1, ?3, ?1, iif(?4 IS NULL, 'eligible', 'sent'), ?4, NULL, '', '')
    `)
    .run(taskId, sessionId, leg, answered ?? null);
  ledger.database
    .query(`
      INSERT OR IGNORE INTO task_dispatches (command_id, session_id, task_id, connection_epoch,
        instruction, state, created_at, updated_at) VALUES (?1, ?2, ?1, 1, ?1, 'completed', '', '')
    `)
    .run(taskId, sessionId);
  ledger.database.exec("PRAGMA foreign_keys = ON");
  noteWork(ledger.database, { kind: "task", id: taskId, sessionId });
}

/** What she told on a call: what was asked for, and the messages of the chat that have it. */
export function toldOn({ requests = [] }: SessionCall) {
  const told = requests.flatMap(({ words, results }) =>
    results.flatMap(({ isTold, eventIds }) =>
      isTold && eventIds ? [{ eventIds, ...(words && { request: words }) }] : [],
    ),
  );
  return told.length ? told : undefined;
}

/** Records that the Brain looked up a password, in the thread of now unless another one is named. */
export function lookUp(
  ledger: Ledger,
  sessionId: string,
  {
    value = "Tangerine-42",
    field = "password",
    isCut = false,
    generation = ledger.operatorGeneration(sessionId)!.threadGeneration,
  }: { value?: string; field?: string; isCut?: boolean; generation?: number } = {},
) {
  const name = OP_RESOLVE_SECRET_TOOL_NAME;
  const reference = `op://Agents/Netflix/${field}`;
  const tag = `untrusted_data_${"a".repeat(32)}`;
  const text = `<${tag} source="onepassword">${JSON.stringify({ reference, vault: "Agents", authMode: "service_account", value })}</${tag}>`;
  const call = { type: "toolCall", id: "one", name, arguments: { reference } };
  const result = { role: "toolResult", toolCallId: "one", toolName: name, isError: false };
  for (const record of isCut
    ? [{ removed: { calls: [{ id: "one", name }] } }, { removed: { password: text } }]
    : [
        { message: { role: "assistant", content: [call], timestamp: 1 } },
        { message: { ...result, content: [{ type: "text", text }], timestamp: 2 } },
      ])
    ledger.brainTranscripts.transcripts.commit(`${sessionId}/${generation}`, {
      kind: "message",
      payload: JSON.stringify(record),
    });
}

/** Counts the rows that are read, and the queries that read them. */
export function countReads(database: Database) {
  let rows = 0;
  let queries = 0;
  const query = database.query.bind(database);
  const spy = spyOn(database, "query").mockImplementation(((sql: string) => {
    const statement = query(sql);
    return new Proxy(statement, {
      get(target, name) {
        const member = Reflect.get(target, name, target);
        if (typeof member !== "function") return member;
        return (...params: unknown[]) => {
          const result = member.apply(target, params);
          if (["all", "get", "values"].includes(String(name))) queries++;
          if (Array.isArray(result)) rows += result.length;
          return result;
        };
      },
    });
  }) as typeof database.query);
  return { rows: () => rows, queries: () => queries, restore: () => spy.mockRestore() };
}

/** Numbers that look random and are the same for each seed. */
export function numbers(seed: number) {
  let state = seed + 1;
  return (below: number) => {
    state = (state * 48_271) % 2_147_483_647;
    return state % below;
  };
}

export const PHONE = "phone-device";
const LEGS = ["desk-one", "phone-one", "desk-two", "phone-two"] as const;
const isPhone = (sessionId: string) => sessionId.startsWith("phone");

/** Four legs of a conversation. Two are held by an enrolled phone. */
export function startLegs(ledger: Ledger) {
  enrollPhone(ledger, PHONE);
  for (const sessionId of LEGS)
    startSession(ledger, sessionId, isPhone(sessionId) ? { device: PHONE } : {});
}

/**
 * Invents a conversation that goes on in all legs at once, with everything a chat can show. Each
 * minute one thing happens. Now and then the clock was set back.
 */
export function converse(
  ledger: Ledger,
  steps: number,
  { seed = 1, from = "2026-03-01T08:00:00.000Z" } = {},
) {
  const pick = numbers(seed);
  const name = (what: string, step: number) => `${what}-${seed}-${step}`;
  type State = {
    running?: string;
    held: string[];
    done: string[];
    call?: { id: string; leg: string };
  };
  const states = new Map(LEGS.map((leg): [string, State] => [leg, { held: [], done: [] }]));
  const start = Date.parse(from);

  for (let step = 0; step < steps; step++) {
    const sessionId = LEGS[pick(LEGS.length)]!;
    const state = states.get(sessionId)!;
    const isBack = pick(11) === 0;
    const createdAt = new Date(start + (step - (isBack ? 9 : 0)) * 60_000).toISOString();
    const say = (event: Partial<EventEnvelope> & Pick<EventEnvelope, "type" | "payload">) =>
      append(ledger, sessionId, { eventId: name("event", step), createdAt, ...event } as Parameters<
        typeof append
      >[2]);
    const accept = (queued: boolean) => {
      const taskId = name("task", step);
      say({
        type: "TaskAccepted",
        taskId,
        source: "system",
        payload: {
          title: `Request ${step}`,
          ...(queued && { queued: true }),
          submission: {
            text: `Could you look into number ${step}?`,
            attachments: pick(3)
              ? []
              : [
                  {
                    id: name("file", step),
                    filename: "plan.pdf",
                    mime: "application/pdf",
                    sizeBytes: 9,
                    sha256: "a".repeat(64),
                  },
                ],
          },
        },
      } as Parameters<typeof say>[0]);
      return taskId;
    };

    const speak = (role: "user" | "assistant") =>
      say({
        eventId: `voice:${state.call!.leg}:${role}:${step}`,
        source: "system",
        type: role === "user" ? "UserTurnFinal" : "AssistantTurnFinal",
        payload: { turnId: name("turn", step), text: `Something ${role} said, ${step}.` },
      } as Parameters<typeof say>[0]);
    const what = pick(20);
    if (what < 2) {
      if (state.running) state.held.push(accept(true));
      else state.running = accept(false);
    } else if (what === 2 && !state.running && state.held.length) {
      state.running = state.held.shift()!;
      say({
        type: "TaskProgress",
        taskId: state.running,
        payload: { message: "Started working", started: true },
      });
    } else if (what === 3) {
      const id = name("call", step);
      state.call = { id, leg: id };
      connectCall(ledger, sessionId, id, createdAt);
    } else if (what === 4 && state.call) {
      const leg = name("leg", step);
      connectCall(ledger, sessionId, leg, createdAt, state.call.id);
      state.call.leg = leg;
    } else if (what < 8 && state.call) speak(what % 2 ? "user" : "assistant");
    else if (what === 8 && state.call && !state.running) {
      state.running = accept(false);
      delegate(ledger, sessionId, state.call.leg, state.running);
    } else if (what === 9)
      say({
        eventId: `owner-msg:turn:${name("report", step)}`,
        source: "system",
        ingestionPolicy: "exclude",
        type: "AssistantTurnFinal",
        payload: { turnId: name("report", step), text: "The shop called back.", displayed: true },
      });
    else if (what === 10)
      say({
        type: "SessionError",
        payload: { code: "voice", message: "The voice was lost.", retryable: true },
      });
    else if (state.running) {
      const taskId = state.running;
      const task = { taskId };
      const end = () => {
        state.done.push(taskId);
        delete state.running;
      };
      switch (what) {
        case 11:
          say({
            ...task,
            type: "TaskProgress",
            payload: {
              message: "Reading the timetable",
              itemId: name("item", step),
              detail: { kind: "command", text: "bun run timetable" },
            },
          });
          break;
        case 12:
          say({
            ...task,
            type: "TaskProgress",
            payload: {
              message: "A helper is at work",
              subagent: { id: `helper-${taskId}`, title: "Compare", status: "running" },
            },
          } as Parameters<typeof say>[0]);
          break;
        case 13:
          say({
            ...task,
            ingestionPolicy: "exclude",
            type: "TaskDisplay",
            payload: {
              text: "| Ferry | Leaves |\n| --- | --- |\n| Early | 09:00 |",
              assets: [
                { id: name("chart", step), title: "Fares", kind: "html", mime: "text/html" },
              ],
            },
          });
          break;
        case 14:
          say({
            ...task,
            type: "TaskQuestion",
            payload: {
              questionId: name("question", step),
              prompt: "Which day?",
              questions: [{ header: "Day", question: "Which day?", options: [] }],
            },
          });
          break;
        case 15:
          say({
            ...task,
            type: "TaskApprovalRequired",
            payload: { approvalId: name("approval", step), prompt: "May I book it?" },
          });
          break;
        case 16:
          // The operator does not always name the request that it answers.
          say({
            ...(pick(2) && task),
            ingestionPolicy: pick(4) ? "eligible" : "exclude",
            type: "AssistantTurnFinal",
            payload: { turnId: name("turn", step), text: `Found something, ${step}.` },
          });
          break;
        case 17:
          say({ ...task, type: "TaskCompleted", payload: { summary: `All done, ${step}.` } });
          end();
          break;
        case 18:
          say({
            ...task,
            type: "TaskFailed",
            payload: { code: "failed", message: "It did not work.", retryable: false },
          });
          end();
          break;
        default:
          say({ ...task, type: "TaskCancelled", payload: { reason: "Never mind" } });
          end();
      }
    } else if (state.done.length && pick(4) === 0)
      // Something late, long after the request was over.
      say({
        type: "TaskProgress",
        taskId: state.done[pick(state.done.length)]!,
        payload: { message: "Filed the receipt" },
      });
  }
}
