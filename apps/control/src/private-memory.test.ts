import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { until } from "@overseer/test-support";
import { developmentCollective } from "./brain-driver-fixture.ts";
import { brainThreadId } from "./brain-transcript-store.ts";
import { readStatement } from "./hindsight-collective.ts";
import { configureHindsight, startLedgerCapture } from "./hindsight-daemon.ts";
import { HindsightSpeech } from "./hindsight-live.ts";
import { HindsightReceipts } from "./hindsight-receipts.ts";
import { Ledger } from "./ledger.ts";
import {
  append,
  beginDeletion,
  exchange,
  excludeTask,
  reset,
  startSession,
} from "./main-conversation-fixture.ts";
import { OP_RESOLVE_SECRET_TOOL_NAME } from "./onepassword-secrets.ts";
import { isWithheldFromMemory } from "./private-memory.ts";

const PHONE_LINE = "phone-line-00000000-0000-4000-8000-000000000000";

let directory: string;
let ledger: Ledger;
let bank: ReturnType<typeof developmentCollective>;
let stop: (() => Promise<unknown>) | undefined;
let errors: unknown[];
let turns = 0;

const fail = (error?: unknown) => void errors.push(error ?? "capture failed");
const configure = () =>
  configureHindsight(
    ledger.database,
    bank.environment,
    fail,
    "development",
    bank.transport.bind(bank),
  )!;
const generation = (sessionId: string) => ledger.operatorGeneration(sessionId)!.threadGeneration;
const scopeOf = (sessionId: string) => ({ sessionId, threadGeneration: generation(sessionId) });
const sent = () => bank.records.map((r) => readStatement(r.text, r).text).toSorted();

/** Opens the ledger as the next daemon would, and follows what waits in it. */
function restart() {
  ledger.close();
  ledger = new Ledger(join(directory, "ledger.sqlite"));
  ledger.operatorDriver = "brain";
  stop = startLedgerCapture(ledger, configure(), fail);
}

/** A turn of the Brain, as its operator stores it. */
const typed = (sessionId: string, text: string) =>
  ledger.brainTranscripts.transcripts.commit(brainThreadId(sessionId, generation(sessionId)), {
    kind: "message",
    payload: JSON.stringify({ message: { role: "user", content: text } }),
    capture: { role: "user", text, sources: [] },
  });

/** Her request for a secret, which is stored before the tool runs. */
const askForSecret = (sessionId: string) =>
  ledger.brainTranscripts.transcripts.commit(brainThreadId(sessionId, generation(sessionId)), {
    kind: "message",
    payload: JSON.stringify({
      message: {
        role: "assistant",
        content: [{ type: "toolCall", id: "call-1", name: OP_RESOLVE_SECRET_TOOL_NAME }],
      },
    }),
  });

/** The owner says something on a call that is over. */
function spoken(memory: ReturnType<typeof configure>, sessionId: string, text: string) {
  const eventId = `voice:call-${sessionId}:user:${++turns}`;
  append(ledger, sessionId, {
    eventId,
    source: "openai",
    type: "UserTurnFinal",
    payload: { turnId: eventId, text },
  });
  memory.spoke(sessionId);
}

/** What still waits to be sent, whatever became of the conversation. */
const waiting = (sessionId: string) => ({
  live: new HindsightSpeech(new HindsightReceipts(ledger.database)).pending(sessionId).length,
  brain: ledger.brainTranscripts
    .readPage(
      { voiceSessionId: sessionId, threadGeneration: generation(sessionId) },
      new HindsightReceipts(ledger.database).cursor(scopeOf(sessionId)),
      100,
    )
    .filter(({ capture }) => capture).length,
});

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "private-memory-"));
  ledger = new Ledger(join(directory, "ledger.sqlite"));
  ledger.operatorDriver = "brain";
  bank = developmentCollective();
  errors = [];
});
afterEach(async () => {
  await stop?.();
  stop = undefined;
  ledger.close();
  rmSync(directory, { recursive: true, force: true });
});

test("turns that wait over a restart are sent or dropped by what the ledger records", async () => {
  startSession(ledger, "secret");
  startSession(ledger, "deleting");
  startSession(ledger, "public", { persona: "kate-public" });
  startSession(ledger, "open");
  startSession(ledger, "marta", { persona: "marta" });
  startSession(ledger, PHONE_LINE, { persona: "marta-public", phoneCall: true });
  const memory = configure();
  for (const id of ["secret", "deleting", "public", "open", "marta", PHONE_LINE])
    typed(id, `Typed in ${id}`);
  for (const id of ["secret", "deleting", "public", "open", PHONE_LINE])
    spoken(memory, id, `Said in ${id}`);
  await memory.close();
  ledger.conversation.withhold("secret");
  beginDeletion(ledger, "open", "deleting");
  for (const id of ["secret", "public", "open"]) expect(waiting(id)).toEqual({ live: 1, brain: 1 });

  restart();
  await until(
    () =>
      sent().includes("Said in open") &&
      ["secret", "public"].every((id) => waiting(id).live === 0) &&
      ["secret", "deleting", "public", "open", "marta", PHONE_LINE].every(
        (id) => waiting(id).brain === 0,
      ),
  );
  await stop?.();
  stop = undefined;
  expect(sent()).toEqual(
    ["Said in open", "Typed in marta", "Typed in open", `Typed in ${PHONE_LINE}`].toSorted(),
  );
  expect(errors).toEqual([]);
});

test("a turn that does not name its request is only saved where no task was excluded", async () => {
  for (const id of ["clean", "excluded", "shown", "reset"]) startSession(ledger, id);
  await configure().close();
  const [, excluded, shown, earlier] = ["clean", "excluded", "shown", "reset"].map((id) =>
    exchange(ledger, id, "Look at the garden", "It is green"),
  );
  excludeTask(ledger, "excluded", excluded!);
  append(ledger, "shown", {
    type: "TaskDisplay",
    payload: { text: "The garden", assets: [] },
    taskId: shown!,
    ingestionPolicy: "exclude",
  });
  excludeTask(ledger, "reset", earlier!);
  reset(ledger, "reset");
  const sessions = ["clean", "excluded", "shown", "reset"];
  // These records do not say which request they belong to.
  for (const id of sessions) typed(id, `Typed in ${id}`);

  restart();
  const { length } = sessions;
  const isRead = (id: string) => new HindsightReceipts(ledger.database).cursor(scopeOf(id)) > 0;
  await until(() => sessions.filter(isRead).length === length || errors.length > 0);
  await stop?.();
  stop = undefined;
  expect(sent()).toEqual(["Typed in clean", "Typed in reset", "Typed in shown"]);
  expect(errors).toEqual([]);
});

test("a conversation that leaves memory while the service is away loses what waits, until Reset", async () => {
  startSession(ledger, "secret");
  bank.offline = true;
  const memory = configure();
  stop = startLedgerCapture(ledger, memory, fail);
  typed("secret", "Typed before");
  spoken(memory, "secret", "Said before");
  ledger.conversation.withhold("secret");
  bank.offline = false;
  typed("secret", "Typed after");
  await until(() => waiting("secret").brain === 0);
  spoken(memory, "secret", "Said after");
  await until(() => waiting("secret").live === 0);
  expect(sent()).toEqual([]);

  reset(ledger, "secret");
  typed("secret", "A fresh start");
  await until(() => bank.records.length === 1);
  await stop();
  restart();
  await stop?.();
  stop = undefined;
  expect(sent()).toEqual(["A fresh start"]);
  expect(errors).toEqual([]);
});

test("a session outside the main conversation is withheld by its own request for a secret", () => {
  startSession(ledger, "public", { persona: "kate-public" });
  startSession(ledger, PHONE_LINE, { phoneCall: true });
  startSession(ledger, "leg");
  for (const id of ["public", PHONE_LINE]) {
    typed(id, `The words ${OP_RESOLVE_SECRET_TOOL_NAME} alone`);
    expect(isWithheldFromMemory(ledger, scopeOf(id))).toBe(false);
    askForSecret(id);
    expect(isWithheldFromMemory(ledger, scopeOf(id))).toBe(true);
  }

  askForSecret("leg");
  ledger.conversation.withhold("leg");
  const withheld = scopeOf("leg");
  expect(isWithheldFromMemory(ledger, withheld)).toBe(true);
  reset(ledger, "leg");
  // Work that began before the Reset may still ask about its own part of the conversation.
  expect(isWithheldFromMemory(ledger, withheld)).toBe(true);
  expect(isWithheldFromMemory(ledger, scopeOf("leg"))).toBe(false);
});
