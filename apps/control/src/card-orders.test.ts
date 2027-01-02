/**
 * What the voice knows after several cards for the same message. Each card has a note of its own on
 * the call, so each has to be true next to the others, in whatever order they came and ended.
 */
import { afterEach, describe, expect, test } from "bun:test";
import type { OutgoingMessage } from "@overseer/protocol";
import { until } from "@overseer/test-support";
import { command } from "./brain-driver-fixture.ts";
import { Ledger } from "./ledger.ts";
import { PluginApprovals, type PluginApprovalChange } from "./plugin-approvals.ts";
import type { AllowedCallOutcome } from "./portable-mcp-pool.ts";
import { controlPrompts } from "./prompts/index.ts";

type Name = "A" | "B" | "C";
type Step = [card: Name, "up" | "approve" | "deny" | "close" | AllowedCallOutcome];
/** The state of a card, and whether something may have been done before it, which it can then repeat. */
type Note = [PluginApprovalChange["state"], "nothing before" | "done before" | "repeat"];

const WORDS = {
  en: {
    before: "Earlier another message much like it may have gone out",
    repeat: "this one can be a repeat",
    nothing: "Nothing was sent through this card",
    once: /twice|go-ahead/u,
  },
  "es-ES": {
    before: "Antes puede haber salido otro mensaje muy parecido",
    repeat: "así que esta tarjeta puede ser una repetición",
    nothing: "Con esta tarjeta no se ha enviado nada",
    once: /dos veces|visto bueno/u,
  },
  "it-IT": {
    before: "Prima può essere già partito un messaggio molto simile",
    repeat: "quindi questa scheda può essere un doppione",
    nothing: "Con questa scheda non è stato mandato niente",
    once: /due volte|via libera/u,
  },
};
const LOCALES = ["en", "es-ES", "it-IT"] as const;

/** Each note is true next to the others, whatever state its card is in. */
function saysOfBefore(change: PluginApprovalChange, of: Note[1]) {
  for (const locale of LOCALES) {
    const { approvalCardBrief, cardStillWaits } = controlPrompts(locale);
    const words = WORDS[locale];
    const notes = [approvalCardBrief(change)];
    if (change.state === "waiting") notes.push(cardStillWaits(change));
    for (const note of notes) {
      expect(note.includes(words.before)).toBe(of !== "nothing before");
      expect(note.includes(words.repeat)).toBe(of === "repeat");
      // It is known neither that it was done only once, nor that they agreed to this very message.
      expect(note).not.toMatch(words.once);
    }
  }
}

const went = (card: Name, cameTo: AllowedCallOutcome): Step[] => [
  [card, "approve"],
  [card, cameTo],
];

const ORDERS: [string, Step[], Partial<Record<Name, Note>>][] = [
  [
    "sent, never reached the plugin, sent",
    [...went("A", "done"), ...went("B", "not_run"), ...went("C", "done")],
    {
      A: ["done", "nothing before"],
      B: ["not_run", "done before"],
      C: ["done", "repeat"],
    },
  ],
  [
    "unknown, never reached the plugin, sent",
    [...went("A", "unknown"), ...went("B", "not_run"), ...went("C", "done")],
    { B: ["not_run", "done before"], C: ["done", "repeat"] },
  ],
  [
    "sent, answered with an error, sent",
    [...went("A", "done"), ...went("B", "refused"), ...went("C", "done")],
    { B: ["refused", "repeat"], C: ["done", "repeat"] },
  ],
  [
    "sent, unknown, sent",
    [...went("A", "done"), ...went("B", "unknown"), ...went("C", "done")],
    {
      B: ["unknown", "repeat"],
      C: ["done", "repeat"],
    },
  ],
  [
    "unknown, sent, unreadable",
    [...went("A", "unknown"), ...went("B", "done"), ...went("C", "unreadable")],
    {
      B: ["done", "repeat"],
      C: ["unreadable", "repeat"],
    },
  ],
  [
    "never reached the plugin, answered with an error, sent",
    [...went("A", "not_run"), ...went("B", "refused"), ...went("C", "done")],
    { B: ["refused", "nothing before"], C: ["done", "repeat"] },
  ],
  [
    "sent, declined",
    [...went("A", "done"), ["B", "deny"]],
    { A: ["done", "nothing before"], B: ["declined", "done before"] },
  ],
  [
    "two under way, and the second ends first",
    [["A", "approve"], ...went("B", "done"), ["A", "done"]],
    { A: ["done", "nothing before"], B: ["done", "repeat"] },
  ],
  [
    "two under way, and the first ends first",
    [
      ["A", "approve"],
      ["B", "approve"],
      ["A", "done"],
      ["B", "done"],
    ],
    { A: ["done", "nothing before"], B: ["done", "repeat"] },
  ],
  [
    "the first ends while the second waits",
    [
      ["A", "approve"],
      ["B", "up"],
      ["A", "done"],
    ],
    { A: ["done", "nothing before"], B: ["waiting", "repeat"] },
  ],
  [
    "the first is answered with an error while the second waits",
    [
      ["A", "approve"],
      ["B", "up"],
      ["A", "refused"],
    ],
    { A: ["refused", "nothing before"], B: ["waiting", "repeat"] },
  ],
  [
    "never reached the plugin while the second waits",
    [
      ["A", "approve"],
      ["B", "up"],
      ["A", "not_run"],
    ],
    { A: ["not_run", "nothing before"], B: ["waiting", "nothing before"] },
  ],
  [
    "the first ends while the second waits, which is then sent",
    [["A", "approve"], ["B", "up"], ["A", "done"], ...went("B", "done")],
    { B: ["done", "repeat"] },
  ],
  [
    "sent, never reached the plugin, closed without an answer",
    [...went("A", "done"), ...went("B", "not_run"), ["C", "close"]],
    { C: ["withdrawn", "done before"] },
  ],
];

const cleanUp: (() => void)[] = [];
afterEach(() => {
  for (const close of cleanUp.splice(0).toReversed()) close();
});

const MESSAGE = {
  kind: "chat",
  service: "Messenger",
  recipient: { kind: "person", name: "Nora", number: "+1 202 555 0123" },
  text: "Thursday works.",
  attachments: [],
  hiddenCharacters: false,
} satisfies OutgoingMessage;

/** Puts up cards for messages to Nora, and answers them. */
function messenger() {
  const ledger = new Ledger(":memory:");
  cleanUp.push(() => ledger.close());
  const sessionId = "mac";
  const connectionEpoch = ledger.startSessionConnection(sessionId, "openai", "desktop");
  const scope = {
    sessionId,
    connectionEpoch,
    ownerId: "desktop",
    taskId: "task-1",
    dispatchId: "ask",
    threadGeneration: 1,
    contextEpoch: 1,
  };
  const changes: PluginApprovalChange[] = [];
  const approvals = new PluginApprovals(ledger, (change) => void changes.push(change));
  cleanUp.push(() => approvals.close());
  const authorize = approvals.bind(
    scope,
    () => true,
    () => "ready",
    () => {},
  );
  const latest = (approvalId: string) =>
    changes.findLast((change) => change.approvalId === approvalId)!;

  const putUp = async (message: OutgoingMessage = MESSAGE) => {
    const outcome = Promise.withResolvers<AllowedCallOutcome>();
    const request = new AbortController();
    const decided = authorize({
      plugin: "messenger",
      server: "messenger",
      tool: { name: "send", inputSchema: {} },
      arguments: { id: "draft-1" },
      permissionTier: "ask",
      decision: "require_approval",
      message,
      outcome: outcome.promise,
      signal: request.signal,
    });
    const { approvalId } = await until(() => approvals.currentCard(scope));
    return { approvalId, outcome, request, decided };
  };
  type Card = Awaited<ReturnType<typeof putUp>>;
  const take = async (card: Card, step: Step[1]) => {
    const { approvalId } = card;
    if (step === "up") return;
    if (step === "approve" || step === "deny") {
      const answer = command(sessionId, connectionEpoch, `${step}-${approvalId}`);
      const payload = { approvalId, decision: step };
      approvals.respond(
        { ...answer, type: "ApprovalRespond", taskId: scope.taskId, payload },
        scope,
        false,
      );
      await card.decided;
    } else if (step === "close") {
      card.request.abort();
      await card.decided;
    } else {
      card.outcome.resolve(step);
      await until(() => latest(approvalId).state === step);
    }
    return latest(approvalId);
  };
  /** What a later call is told of them by a daemon that started anew. */
  const afterRestart = () => {
    const restarted = new PluginApprovals(ledger, () => {});
    cleanUp.push(() => restarted.close());
    return restarted.outcomesSince(sessionId, 0, "later");
  };
  return { putUp, take, latest, afterRestart };
}

test.each(ORDERS)("%s", async (_order, steps, expected) => {
  const { putUp, take, latest } = messenger();
  const cards = new Map<Name, Awaited<ReturnType<typeof putUp>>>();
  for (const [name, step] of steps) {
    const card = cards.get(name) ?? (await putUp());
    cards.set(name, card);
    await take(card, step);
  }

  for (const [name, [state, before]] of Object.entries(expected)) {
    const change = latest(cards.get(name as Name)!.approvalId);
    expect(change.state).toBe(state);
    saysOfBefore(change, before);
    // That nothing went out is only ever said of this one card.
    const isUnsent = ["waiting", "not_run", "declined", "withdrawn"].includes(state);
    for (const locale of LOCALES)
      expect(controlPrompts(locale).approvalCardBrief(change).includes(WORDS[locale].nothing)).toBe(
        isUnsent,
      );
  }
});

const RECORDING = { name: "note.ogg", size: 12_000 };
const WITH_RECORDING = { ...MESSAGE, attachments: [RECORDING] };
const AGAIN: [string, OutgoingMessage, OutgoingMessage][] = [
  ["the same message", MESSAGE, MESSAGE],
  // Of its files only the name and the size are compared.
  ["the same message with a recording", WITH_RECORDING, WITH_RECORDING],
];
const CHANGED: [string, OutgoingMessage, OutgoingMessage][] = [
  ["another one", MESSAGE, { ...MESSAGE, text: "Friday works." }],
  [
    "the same words with another file",
    WITH_RECORDING,
    { ...MESSAGE, attachments: [{ ...RECORDING, size: 13_000 }] },
  ],
];
const COMES_TO: [PluginApprovalChange["state"], Step[1][]][] = [
  ["declined", ["deny"]],
  ["withdrawn", ["close"]],
  ["not_run", ["approve", "not_run"]],
  ["refused", ["approve", "refused"]],
  ["unknown", ["approve", "unknown"]],
  ["unreadable", ["approve", "unreadable"]],
  ["done", ["approve", "done"]],
];

describe.each([
  ["was sent", "done"],
  ["may have been sent", "unknown"],
  // The plugin can have sent it before it answered with an error, such as a timeout.
  ["was answered with an error", "refused"],
] as const)("after a message that %s", (_what, first) => {
  test.each(AGAIN)("%s is told as a possible repeat to the end", async (_which, one, other) => {
    for (const [state, steps] of COMES_TO) {
      const { putUp, take, latest, afterRestart } = messenger();
      const before = await putUp(one);
      await take(before, "approve");
      await take(before, first);
      const card = await putUp(other);
      saysOfBefore(latest(card.approvalId), "repeat");
      for (const step of steps) {
        const change = (await take(card, step))!;
        const canRepeat = ["approved", "refused", "unknown", "unreadable", "done"].includes(
          change.state,
        );
        saysOfBefore(change, canRepeat ? "repeat" : "done before");
      }
      expect(latest(card.approvalId).state).toBe(state);
      // Word for word the same as the call heard at the time.
      const later = afterRestart().find(({ approvalId }) => approvalId === card.approvalId);
      for (const { approvalCardBrief } of later ? LOCALES.map(controlPrompts) : [])
        expect(approvalCardBrief(later!)).toBe(approvalCardBrief(latest(card.approvalId)));
      expect(!!later).toBe(!["declined", "withdrawn"].includes(state));
    }
  });

  test.each(CHANGED)("%s to the same person is told as such to the end", async (_, one, other) => {
    const { putUp, take, latest, afterRestart } = messenger();
    const before = await putUp(one);
    await take(before, "approve");
    await take(before, first);
    const card = await putUp(other);
    const brief = () => controlPrompts("en").approvalCardBrief(latest(card.approvalId));
    const RECIPIENT = "another message with a recipient in common may have gone out";
    expect(brief()).toContain(`${RECIPIENT}, so let them know that this one can be a repeat.`);
    await take(card, "approve");
    await take(card, "unknown");
    expect(brief()).toContain(`${RECIPIENT}, so this one can be a repeat.`);
    expect(brief()).toContain("Only a new card could send it again, not a tap on this card.");
    expect(controlPrompts("en").approvalCardBrief(afterRestart().at(-1)!)).toBe(brief());
  });
});
