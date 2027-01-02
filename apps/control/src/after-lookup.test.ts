import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { until } from "@overseer/test-support";
import { developmentCollective } from "./brain-driver-fixture.ts";
import { brainThreadId } from "./brain-transcript-store.ts";
import { lookUp } from "./conversation-fixture.ts";
import { readSharedTurns } from "./conversation-history.ts";
import { readStatement } from "./hindsight-collective.ts";
import { configureHindsight, startLedgerCapture } from "./hindsight-daemon.ts";
import { HindsightReceipts } from "./hindsight-receipts.ts";
import { Ledger } from "./ledger.ts";
import { forgetLookedUp } from "./looked-up-passwords.ts";
import {
  append,
  exchange,
  recordInThread,
  sendRequest,
  startSession,
} from "./main-conversation-fixture.ts";
import { recordSources } from "./source-labels.ts";

let directory: string;
let ledger: Ledger;
let bank: ReturnType<typeof developmentCollective>;
let stop: (() => Promise<unknown>) | undefined;
let errors: unknown[];

const fail = (error?: unknown) => void errors.push(error ?? "capture failed");
function open() {
  ledger = new Ledger(join(directory, "ledger.sqlite"));
  ledger.operatorDriver = "brain";
}
function capture() {
  const { environment, transport } = bank;
  const memory = configureHindsight(
    ledger.database,
    environment,
    fail,
    "development",
    transport.bind(bank),
  )!;
  stop = startLedgerCapture(ledger, memory, fail);
  return memory;
}
beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "after-lookup-"));
  bank = developmentCollective();
  errors = [];
  open();
});
afterEach(async () => {
  await stop?.();
  stop = undefined;
  ledger.close();
  forgetLookedUp();
  rmSync(directory, { recursive: true, force: true });
});

/** So that what follows is later, by a clock that memory needs to run. */
const tick = () => Bun.sleepSync(2);

let runs = 0;
/** A typed request as the Brain records it. An answer that is kept out has no text for memory. */
function ask(words: string, answer: string, sources: [] | "kept-out", read = () => {}) {
  tick();
  const taskId = exchange(ledger, "mac", words, answer);
  sendRequest(ledger, "mac", taskId, words, false);
  const run = { commandId: taskId, eligible: true, sources: [], run: ++runs };
  recordInThread(ledger, "mac", "admission", run);
  const { threadGeneration } = ledger.operatorGeneration("mac")!;
  const said = (role: "user" | "assistant", text: string, isKept: boolean) =>
    ledger.brainTranscripts.transcripts.commit(brainThreadId("mac", threadGeneration), {
      kind: "message",
      payload: JSON.stringify({
        message: { role, content: [{ type: "text", text }], timestamp: runs },
        ...(role === "user" && { commandId: taskId }),
      }),
      ...(isKept && { capture: { role, text, sources: [] } }),
    });
  said("user", words, true);
  tick();
  read();
  tick();
  said("assistant", answer, sources !== "kept-out");
  const event = { kind: "assistant-text", text: answer, sources, lastPromptId: taskId };
  recordInThread(ledger, "mac", "event", { event });
  recordSources(ledger.database, "mac", taskId, sources);
}
const say = (text: string) => {
  tick();
  const turnId = `voice:call-${++runs}:user:1`;
  append(ledger, "mac", {
    type: "UserTurnFinal",
    payload: { turnId, text },
    eventId: turnId,
    source: "openai",
  });
};
const lookAtScreen = () => {
  const text = `<untrusted_data_${"a".repeat(32)} source="sky-cua">"mail"</untrusted_data_${"a".repeat(32)}>`;
  recordInThread(ledger, "mac", "message", {
    message: {
      role: "toolResult",
      toolCallId: "two",
      toolName: "look",
      isError: false,
      content: [{ type: "text", text }],
      details: "exclude-from-memory",
      timestamp: runs,
    },
  });
};
/** What an earlier version did as soon as a password was looked up. */
function withhold() {
  const { threadGeneration } = ledger.operatorGeneration("mac")!;
  ledger.conversation.withhold("mac");
  new HindsightReceipts(ledger.database).skipCapture({ sessionId: "mac", threadGeneration });
}
/** Only the words, without what stands before them in memory. */
const sent = () => bank.records.map((record) => readStatement(record.text, record).text);
const answers = () =>
  readSharedTurns(ledger.database, "mac", {}).turns.flatMap(({ message }) =>
    message.role === "assistant" ? [message.isHidden ? "hidden" : message.text] : [],
  );
const AFTER = [
  "What is my Netflix password?",
  "It is [password].",
  "When is dinner?",
  "At nine.",
  "What is on my screen?",
  "Book the table",
];

function afterLookup() {
  ask("What is my Netflix password?", "It is Tangerine-42.", "kept-out", () =>
    lookUp(ledger, "mac"),
  );
  ask("When is dinner?", "At nine.", "kept-out");
  ask("What is on my screen?", "A mail from Ana.", "kept-out", lookAtScreen);
  say("Book the table");
  withhold();
  ledger.close();
  forgetLookedUp();
  open();
}

test("what an earlier version kept out after a password lookup is saved once and told again", async () => {
  startSession(ledger, "mac");
  const memory = capture();
  ask("Where do we meet?", "At the station.", []);
  say("My sister comes too");
  memory.spoke("mac");
  await until(() => bank.records.length === 3);
  await stop!();
  const before = sent();

  afterLookup();
  expect(answers()).toEqual(["At the station.", "It is Tangerine-42.", "At nine.", "hidden"]);
  for (const _ of ["the first start", "the next one"]) {
    capture();
    await until(() => sent().length >= before.length + AFTER.length - 1);
    await stop!();
    expect(sent().toSorted()).toEqual([...before, ...AFTER.slice(1)].toSorted());
    ledger.close();
    open();
  }
  expect(errors).toEqual([]);
});

test("what was said before memory was on stays out of it", async () => {
  startSession(ledger, "mac");
  afterLookup();
  expect(answers()).toEqual(["It is Tangerine-42.", "At nine.", "hidden"]);
  capture();
  ask("And now?", "Now it is on.", []);
  await until(() => sent().length >= 2);
  await stop!();
  expect(sent()).toEqual(["And now?", "Now it is on."]);
});
