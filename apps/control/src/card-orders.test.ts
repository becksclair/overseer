/**
 * What the voice knows after several cards for the same message. Each card has a note of its own on
 * the call, so each has to be true next to the others, in whatever order they came and ended.
 */
import { afterEach, expect, test } from "bun:test";
import { until } from "@overseer/test-support";
import { command } from "./brain-driver-fixture.ts";
import { Ledger } from "./ledger.ts";
import { PluginApprovals, type PluginApprovalChange } from "./plugin-approvals.ts";
import type { AllowedCallOutcome } from "./portable-mcp-pool.ts";
import { controlPrompts } from "./prompts/index.ts";

type Name = "A" | "B" | "C";
type Step = [card: Name, "up" | "approve" | "deny" | "close" | AllowedCallOutcome];
/** The state of a card, what it says of the ones before, and whether it can be a repeat of them. */
type Note = [PluginApprovalChange["state"], keyof typeof EARLIER.en | "nothing earlier", "repeat"?];

const EARLIER = {
  en: {
    "one went out": "an earlier card for the same, and the plugin answered that without an error",
    "one went out, one is unknown":
      "an earlier card for the same, and the plugin answered that without an error, and another's outcome is unknown",
    "one is unknown": "an earlier card for the same, and nobody knows whether that went through",
    "one failed": "an earlier card for the same, and the plugin answered with an error",
    "one never ran":
      "an earlier card for the same, and that came to nothing before it reached the plugin",
  },
  "es-ES": {
    "one went out": "otra tarjeta para lo mismo, y el plugin respondió sin error",
    "one went out, one is unknown":
      "otra tarjeta para lo mismo, y el plugin respondió sin error, y de otra no se sabe",
    "one is unknown": "otra tarjeta para lo mismo, y no se sabe si llegó a hacerse",
    "one failed": "otra tarjeta para lo mismo, y el plugin respondió con un error",
    "one never ran": "otra tarjeta para lo mismo, y se quedó en nada antes de llegar al plugin",
  },
};
const WORDS = {
  en: {
    any: "earlier card",
    another: "another's outcome is unknown",
    repeat: "so this one can be a repeat",
    nothing: "Nothing was sent through this card",
  },
  "es-ES": {
    any: "otra tarjeta",
    another: "de otra no se sabe",
    repeat: "así que esta puede ser una repetición",
    nothing: "Con esta tarjeta no se ha enviado nada",
  },
};

const went = (card: Name, cameTo: AllowedCallOutcome): Step[] => [
  [card, "approve"],
  [card, cameTo],
];

const ORDERS: [string, Step[], Partial<Record<Name, Note>>][] = [
  [
    "sent, never reached the plugin, sent",
    [...went("A", "done"), ...went("B", "not_run"), ...went("C", "done")],
    {
      A: ["done", "nothing earlier"],
      B: ["not_run", "one went out"],
      C: ["done", "one went out", "repeat"],
    },
  ],
  [
    "unknown, never reached the plugin, sent",
    [...went("A", "unknown"), ...went("B", "not_run"), ...went("C", "done")],
    { B: ["not_run", "one is unknown"], C: ["done", "one is unknown", "repeat"] },
  ],
  [
    "sent, answered with an error, sent",
    [...went("A", "done"), ...went("B", "refused"), ...went("C", "done")],
    { B: ["refused", "one went out"], C: ["done", "one went out", "repeat"] },
  ],
  [
    "sent, unknown, sent",
    [...went("A", "done"), ...went("B", "unknown"), ...went("C", "done")],
    {
      B: ["unknown", "one went out", "repeat"],
      C: ["done", "one went out, one is unknown", "repeat"],
    },
  ],
  [
    "unknown, sent, unreadable",
    [...went("A", "unknown"), ...went("B", "done"), ...went("C", "unreadable")],
    {
      B: ["done", "one is unknown", "repeat"],
      C: ["unreadable", "one went out, one is unknown", "repeat"],
    },
  ],
  [
    "never reached the plugin, answered with an error, sent",
    [...went("A", "not_run"), ...went("B", "refused"), ...went("C", "done")],
    { B: ["refused", "one never ran"], C: ["done", "one failed"] },
  ],
  [
    "sent, declined",
    [...went("A", "done"), ["B", "deny"]],
    { A: ["done", "nothing earlier"], B: ["declined", "one went out"] },
  ],
  [
    "two under way, and the second ends first",
    [["A", "approve"], ...went("B", "done"), ["A", "done"]],
    { A: ["done", "nothing earlier"], B: ["done", "nothing earlier"] },
  ],
  [
    "two under way, and the first ends first",
    [
      ["A", "approve"],
      ["B", "approve"],
      ["A", "done"],
      ["B", "done"],
    ],
    { A: ["done", "nothing earlier"], B: ["done", "one went out", "repeat"] },
  ],
  [
    "the first ends while the second waits",
    [
      ["A", "approve"],
      ["B", "up"],
      ["A", "done"],
    ],
    { A: ["done", "nothing earlier"], B: ["waiting", "one went out", "repeat"] },
  ],
  [
    "the first ends while the second waits, which is then sent",
    [["A", "approve"], ["B", "up"], ["A", "done"], ...went("B", "done")],
    { B: ["done", "one went out", "repeat"] },
  ],
  [
    "sent, never reached the plugin, closed without an answer",
    [...went("A", "done"), ...went("B", "not_run"), ["C", "close"]],
    { C: ["withdrawn", "one went out"] },
  ],
];

const cleanUp: (() => void)[] = [];
afterEach(() => {
  for (const close of cleanUp.splice(0).toReversed()) close();
});

test.each(ORDERS)("%s", async (_order, steps, expected) => {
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

  const putUp = async () => {
    const outcome = Promise.withResolvers<AllowedCallOutcome>();
    const request = new AbortController();
    const decided = authorize({
      plugin: "messenger",
      server: "messenger",
      tool: { name: "send", inputSchema: {} },
      arguments: { id: "draft-1" },
      permissionTier: "ask",
      decision: "require_approval",
      message: {
        kind: "chat",
        service: "Messenger",
        recipient: { kind: "person", name: "Nora", number: "+1 202 555 0123" },
        text: "Thursday works.",
        attachments: [],
        hiddenCharacters: false,
      },
      outcome: outcome.promise,
      signal: request.signal,
    });
    const { approvalId } = await until(() => approvals.currentCard(scope));
    return { approvalId, outcome, request, decided };
  };
  const cards = new Map<Name, Awaited<ReturnType<typeof putUp>>>();
  for (const [name, step] of steps) {
    const card = cards.get(name) ?? (await putUp());
    cards.set(name, card);
    const { approvalId } = card;
    if (step === "up") continue;
    if (step === "approve" || step === "deny") {
      const answer = command(sessionId, connectionEpoch, `${step}-${name}`);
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
  }

  for (const [name, [state, earlier, repeat]] of Object.entries(expected)) {
    const change = latest(cards.get(name as Name)!.approvalId);
    expect(change.state).toBe(state);
    for (const locale of ["en", "es-ES"] as const) {
      const note = controlPrompts(locale).approvalCardBrief(change);
      const words = WORDS[locale];
      if (earlier === "nothing earlier") expect(note).not.toContain(words.any);
      else expect(note).toContain(EARLIER[locale][earlier]);
      expect(note.includes(words.another)).toBe(earlier === "one went out, one is unknown");
      expect(note.includes(words.repeat)).toBe(repeat !== undefined);
      // That nothing went out is only ever said of this one card.
      const isUnsent = ["waiting", "not_run", "declined", "withdrawn"].includes(state);
      expect(note.includes(words.nothing)).toBe(isUnsent);
    }
  }
});
