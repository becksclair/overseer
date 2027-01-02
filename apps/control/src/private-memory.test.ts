import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SourceLabel } from "@overseer/protocol";
import { until } from "@overseer/test-support";
import { developmentCollective } from "./brain-driver-fixture.ts";
import { brainThreadId } from "./brain-transcript-store.ts";
import { readStatement } from "./hindsight-collective.ts";
import { configureHindsight, startLedgerCapture } from "./hindsight-daemon.ts";
import { HindsightSpeech } from "./hindsight-live.ts";
import { lookUp } from "./conversation-fixture.ts";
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
import { forgetLookedUp, keepLookedUpOut } from "./looked-up-passwords.ts";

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
  forgetLookedUp();
  await stop?.();
  stop = undefined;
  ledger.close();
  rmSync(directory, { recursive: true, force: true });
});

test("turns that wait over a restart are sent or dropped by what the ledger records", async () => {
  startSession(ledger, "password");
  startSession(ledger, "deleting");
  startSession(ledger, "public", { persona: "kate-public" });
  startSession(ledger, "open");
  startSession(ledger, "marta", { persona: "marta" });
  startSession(ledger, PHONE_LINE, { persona: "marta-public", phoneCall: true });
  const memory = configure();
  for (const id of ["password", "deleting", "public", "open", "marta", PHONE_LINE])
    typed(id, `Typed in ${id}`);
  for (const id of ["password", "deleting", "public", "open", PHONE_LINE])
    spoken(memory, id, `Said in ${id}`);
  await memory.close();
  // As an earlier version did after a lookup.
  lookUp(ledger, "password", { value: "Tangerine-42" });
  ledger.conversation.withhold("password");
  typed("password", "Is it still Tangerine-42? Then book the table for nine");
  beginDeletion(ledger, "open", "deleting");
  for (const id of ["public", "open"]) expect(waiting(id)).toEqual({ live: 1, brain: 1 });

  restart();
  await until(
    () =>
      ["Said in open", "Said in password"].every((text) => sent().includes(text)) &&
      waiting("public").live === 0 &&
      ["password", "deleting", "public", "open", "marta", PHONE_LINE].every(
        (id) => waiting(id).brain === 0,
      ),
  );
  await stop?.();
  stop = undefined;
  expect(sent()).toEqual(
    [
      "Is it still [password]? Then book the table for nine",
      "Said in open",
      "Said in password",
      "Typed in marta",
      "Typed in open",
      "Typed in password",
      `Typed in ${PHONE_LINE}`,
    ].toSorted(),
  );
  expect(errors).toEqual([]);
});

test("memory has neither an access key nor the number that an answer looked up", async () => {
  startSession(ledger, "mac");
  stop = startLedgerCapture(ledger, configure(), fail);
  keepLookedUpOut({ reference: "op://Agents/Alarm/PIN", value: "2027", sessionId: "mac" });
  const lookup = { kind: "connector", ref: "onepassword" } as const;
  const answer = (text: string, sources: readonly SourceLabel[]) =>
    ledger.brainTranscripts.transcripts.commit(brainThreadId("mac", generation("mac")), {
      kind: "message",
      payload: JSON.stringify({ message: { role: "assistant", content: text } }),
      capture: { role: "assistant", text, sources },
    });
  typed("mac", "My key is github_pat_aB3dE5fG7hJ9kL1mN3pQ since 2027");
  answer("The PIN is 2027", [lookup]);
  answer("In 2027 it costs 2027 euros", [{ ...lookup, isCarried: true }]);
  await until(() => bank.records.length === 3);
  expect(bank.records.map((record) => readStatement(record.text, record).text)).toEqual([
    "My key is [REDACTED] since 2027",
    "The PIN is [password]",
    "In 2027 it costs 2027 euros",
  ]);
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

test("after a password was looked up, all but the password is remembered", async () => {
  startSession(ledger, "mac");
  const memory = configure();
  stop = startLedgerCapture(ledger, memory, fail);
  typed("mac", "What is my Netflix password?");
  lookUp(ledger, "mac", { value: "Tangerine-42" });
  keepLookedUpOut({ reference: "op://Agents/Netflix/password", value: "Tangerine-42" });
  typed("mac", "Tangerine-42 works. My sister comes on Friday");
  spoken(memory, "mac", "Book the table for nine");
  await until(() => bank.records.length === 3);
  expect(sent()).toEqual([
    "Book the table for nine",
    "What is my Netflix password?",
    "[password] works. My sister comes on Friday",
  ]);
  expect(errors).toEqual([]);
});
