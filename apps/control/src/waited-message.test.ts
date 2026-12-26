import { afterEach, beforeEach, expect, setSystemTime, test } from "bun:test";
import { Ledger } from "./ledger.ts";
import { append, enrollPhone, exchange, startSession } from "./main-conversation-fixture.ts";
import { describeWait } from "./waited-message.ts";

const MAC = "mac";
const PHONE = "phone";
let ledger: Ledger;
const at = (time: string) => setSystemTime(new Date(`2026-11-20T${time}:00.000Z`));

beforeEach(() => {
  at("14:00");
  ledger = new Ledger(":memory:");
  enrollPhone(ledger, "handset");
  startSession(ledger, MAC);
  startSession(ledger, PHONE, { device: "handset" });
});
afterEach(() => {
  ledger.close();
  setSystemTime();
});

/** Types a message that waits, and returns what is known of the wait. */
const type = () => {
  const text = "No, the other one";
  const taskId = "waits";
  append(ledger, MAC, {
    type: "TaskAccepted",
    payload: { title: text, submission: { text, attachments: [] } },
    taskId,
  });
  const createdAt = new Date().toISOString();
  return () =>
    describeWait(
      ledger.database,
      { sessionId: MAC, taskId, createdAt },
      { withElsewhere: true, timeZone: "Europe/Madrid" },
    )?.text;
};
const sayHidden = () =>
  append(ledger, MAC, {
    eventId: "voice:own:user:1",
    source: "openai",
    ingestionPolicy: "exclude",
    type: "UserTurnFinal",
    payload: { turnId: "voice:own:user:1", text: "Neither of them." },
  });

test("a reply elsewhere counts, also if the clock was set back after it", () => {
  exchange(ledger, PHONE, "Which paint is dry?", "The lilac one.");
  at("14:10");
  const wait = type();
  expect(wait()).toBeUndefined();
  at("14:12");
  exchange(ledger, PHONE, "And the ladder?", "In the shed.");
  at("14:05");
  exchange(ledger, PHONE, "And the brushes?", "In the garage.");
  expect(wait()).toContain("your last reply on a call or another device was not finished yet.");
});

let spoken = 0;
const say = (sessionId: string, leg: string, text: string) => {
  const turnId = `voice:${leg}:assistant:${++spoken}`;
  append(ledger, sessionId, {
    eventId: turnId,
    source: "openai",
    type: "AssistantTurnFinal",
    payload: { turnId, text },
  });
};
/** A request from a call and its written result. */
const delegated = (sessionId: string, leg: string, text: string, reply: string) => {
  const taskId = exchange(ledger, sessionId, text, reply);
  const now = new Date().toISOString();
  // Only which call it was asked on matters here, so the rest of the request is left out.
  ledger.database.run("PRAGMA foreign_keys = OFF");
  ledger.database.run(
    `INSERT INTO delegations (delegation_id, session_id, task_id, command_id, provider_session_id,
       provider_call_id, callback_state, created_at, updated_at)
     VALUES (?1, ?2, ?1, ?1, ?3, ?1, 'waiting_terminal', ?4, ?4)`,
    [taskId, sessionId, leg, now],
  );
  ledger.database.run("PRAGMA foreign_keys = ON");
};

test("one reply counts once: a job with two messages, and a result written and spoken", () => {
  const wait = type();
  at("14:05");
  const taskId = exchange(ledger, PHONE, "Which paint is dry?", "The lilac one.");
  append(ledger, PHONE, {
    type: "AssistantTurnFinal",
    payload: { turnId: "more", text: "And the green one." },
    taskId,
  });
  expect(wait()).toContain("When they wrote it, your last reply on a call or another device was");
  exchange(ledger, PHONE, "And the brushes?", "In the garage.");
  expect(wait()).toContain("it, your last 2 replies on a call or another device were");

  delegated(PHONE, "there", "Where is the ladder?", "In the shed.");
  say(PHONE, "there", "It is in the shed.");
  expect(wait()).toContain("about your last 3 replies on a call or another device were");
  say(PHONE, "there", "Shall I write that down?");
  expect(wait()).toContain("about your last 4 replies on a call or another device were");
});

test("a single reply on a call is at least one, as nothing says which result it told", () => {
  const wait = type();
  at("14:05");
  say(PHONE, "there", "It is in the shed.");
  expect(wait()).toContain("at least your last reply on a call or another device was not finished");
});

test("a result of a call in the same session counts once as well", () => {
  const wait = type();
  at("14:05");
  delegated(MAC, "here", "Where is the ladder?", "In the shed.");
  say(MAC, "here", "It is in the shed.");
  // Or was that something else, and the result was only written?
  expect(wait()).toContain("When they wrote it, at least your last reply here was not finished");
  delegated(MAC, "here", "And the brushes?", "In the garage.");
  expect(wait()).toContain("When they wrote it, about your last 2 replies here were not finished");
});

test("a result of a call in the same session is counted exactly if nothing was spoken there", () => {
  const wait = type();
  at("14:05");
  delegated(MAC, "here", "Where is the ladder?", "In the shed.");
  say(MAC, "earlier", "Shall I write that down?");
  expect(wait()).toContain("When they wrote it, your last reply here and at least your last reply");
});

test("words that are not shown and followed the message leave their sign", () => {
  const wait = type();
  sayHidden();
  expect(wait()).toBe(
    "The owner wrote this message on Fri, 20 Nov 2026 at 15:00 (Europe/Madrid), and it waited until now. (Something was said after this that is not shown here.)",
  );
});
