import { expect, test } from "bun:test";
import type { CommandEnvelope } from "@overseer/protocol";
import { ownerLanguage } from "./card-language.ts";
import { ownerSessions } from "./owner-sessions.ts";
import type { Ledger } from "./ledger.ts";
import { inOneTransaction } from "./leg-reads.ts";
import { append, epochOf, exchange, startSession } from "./main-conversation-fixture.ts";
import { clock, on, SESSION, useRequests, world } from "./requests-fixture.ts";

useRequests();

const OTHER = "tuesday";

const speak = (ledger: Ledger, sessionId: string) =>
  append(ledger, sessionId, {
    type: "UserTurnFinal",
    payload: { turnId: crypto.randomUUID(), text: "Are the figs ripe?" },
    source: "openai",
  });
const post = (ledger: Ledger, sessionId: string) =>
  append(ledger, sessionId, {
    type: "AssistantTurnFinal",
    payload: { turnId: crypto.randomUUID(), text: "The figs are ripe." },
    source: "system",
  });

/** Two parts of the conversation. The owner spoke in the first one, after the second one began. */
function twoParts() {
  const made = world();
  const { ledger } = made;
  clock(1);
  startSession(ledger, OTHER, { persona: "marta" });
  clock(5);
  speak(ledger, SESSION);
  clock(10);
  return { ...made, order: () => ownerSessions(ledger.database) };
}

type AnswerType = "ApprovalRespond" | "QuestionRespond" | "DraftRespond" | "DraftEdit";
type Answer = {
  [Type in AnswerType]: Pick<Extract<CommandEnvelope, { type: Type }>, "type" | "payload">;
}[AnswerType];
const ANSWERS: [string, Answer][] = [
  [
    "an approval of the operator",
    { type: "ApprovalRespond", payload: { approvalId: "a", decision: "approve" } },
  ],
  [
    "an approval of the daemon",
    { type: "ApprovalRespond", payload: { approvalId: "daemon:a", decision: "deny" } },
  ],
  ["a question", { type: "QuestionRespond", payload: { questionId: "q", answers: [["Yes"]] } }],
  [
    "a draft",
    {
      type: "DraftRespond",
      payload: {
        draftId: "daemon:draft:d",
        revision: 1,
        revisionHash: "a".repeat(64),
        action: "send",
      },
    },
  ],
  [
    "a change of a draft",
    {
      type: "DraftEdit",
      payload: {
        draftId: "daemon:draft:d",
        baseRevision: 1,
        revisionHash: "a".repeat(64),
        body: "Two, please",
      },
    },
  ],
];

/** Answers in the second part, by its receipt. Returns what completes that. */
function answer(
  ledger: Ledger,
  given: Answer,
  source: CommandEnvelope["source"] = "desktop",
  createdAt = new Date().toISOString(),
) {
  const command = {
    protocolVersion: 1,
    sessionId: OTHER,
    provider: "openai",
    connectionEpoch: epochOf(ledger, OTHER),
    eventId: crypto.randomUUID(),
    commandId: crypto.randomUUID(),
    taskId: "task",
    source,
    ingestionPolicy: "eligible",
    createdAt,
    ...given,
  } as CommandEnvelope;
  const isOperators =
    command.type === "QuestionRespond" ||
    (command.type === "ApprovalRespond" && command.payload.approvalId === "a");
  if (isOperators) ledger.commitCommand(command, () => []);
  else inOneTransaction(ledger.database, () => ledger.reserveDaemonApprovalReceipt(command));
  return () =>
    inOneTransaction(ledger.database, () =>
      ledger.completeDaemonApprovalReceipt(command, { status: "succeeded", eventRefs: [] }),
    );
}

test("the part where the owner spoke last comes first", () => {
  const { ledger, order } = twoParts();
  expect(order()).toEqual([SESSION, OTHER]);
  speak(ledger, OTHER);
  expect(order()).toEqual([OTHER, SESSION]);
});

test("or typed last, in the same part or another", () => {
  const { ledger, order } = twoParts();
  on(ledger, OTHER).ask();
  expect(order()).toEqual([OTHER, SESSION]);
  clock(15);
  on(ledger, SESSION).ask({ id: "typed after speaking" });
  expect(order()).toEqual([SESSION, OTHER]);
  clock(20);
  speak(ledger, OTHER);
  expect(order()).toEqual([OTHER, SESSION]);
});

test.each(
  ANSWERS.flatMap(([what, given]) => [
    [what, "desktop", given] as const,
    [what, "android", given] as const,
  ]),
)("or answered %s in the app (%s)", (_, source, given) => {
  const { ledger, order } = twoParts();
  answer(ledger, given, source);
  expect(order()).toEqual([OTHER, SESSION]);
});

test.each([
  ["a post of hers", ({ ledger }) => post(ledger, OTHER)],
  [
    "an app that connects",
    ({ ledger }) => ledger.resumeSessionConnection(OTHER, "openai", "desktop"),
  ],
  [
    "work that began by itself or on a call",
    ({ ledger }) => on(ledger, OTHER).ask({ heard: ["voice:call:user:1"] }),
  ],
  // She records a message that needs no card as approved, so that it cannot go out twice.
  [
    "a message that she sent without a card",
    ({ ledger }) => answer(ledger, ANSWERS[1]![1], "system"),
  ],
  // The words themselves are a turn, in the part where they were said.
  [
    "an answer that the owner spoke elsewhere",
    ({ ledger }) => answer(ledger, ANSWERS[2]![1], "openai"),
  ],
] as [string, (made: ReturnType<typeof twoParts>) => unknown][])(
  "%s does not make a part the one used last",
  (_, happens) => {
    const made = twoParts();
    happens(made);
    expect(made.order()).toEqual([SESSION, OTHER]);
    expect(ownerLanguage(made.ledger)).toBe("en");
  },
);

test("a notice that went to another part does not keep the next one there", () => {
  const { ledger } = twoParts();
  speak(ledger, OTHER);
  clock(15);
  post(ledger, OTHER);
  clock(20);
  exchange(ledger, SESSION, "Figs?", "Two.");
  clock(25);
  post(ledger, OTHER);
  expect(ownerLanguage(ledger)).toBe("en");
});

test("an answer counts from when it was given, not from when its effect is known", () => {
  const { ledger, order } = twoParts();
  const complete = answer(ledger, ANSWERS[1]![1]);
  clock(15);
  speak(ledger, SESSION);
  clock(20);
  complete();
  expect(order()).toEqual([SESSION, OTHER]);
});

test("nor from later than it came in, if the clock of the app is ahead", () => {
  const { ledger, order } = twoParts();
  answer(ledger, ANSWERS[1]![1], "android", "2027-05-04T12:00:00.000Z");
  clock(15);
  speak(ledger, SESSION);
  expect(order()).toEqual([SESSION, OTHER]);
});

test("a caller's words count for nothing, on the phone line or in what was the owner's part", () => {
  const { ledger, order } = twoParts();
  startSession(ledger, "phone-line-1", { phoneCall: true });
  speak(ledger, "phone-line-1");
  ledger.conversation.leave(OTHER);
  speak(ledger, OTHER);
  expect(order()).toEqual([SESSION]);
});

test("without a turn of the owner anywhere, the last event decides as before", () => {
  const { ledger } = world();
  clock(5);
  startSession(ledger, OTHER);
  const order = () => ownerSessions(ledger.database);
  expect(order()).toEqual([OTHER, SESSION]);
  clock(10);
  post(ledger, SESSION);
  expect(order()).toEqual([SESSION, OTHER]);
});

test("what left memory still comes last, however recently it was used", () => {
  const { ledger, order } = twoParts();
  ledger.conversation.withhold(SESSION);
  expect(order()).toEqual([OTHER, SESSION]);
});
