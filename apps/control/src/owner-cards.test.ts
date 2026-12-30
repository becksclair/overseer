import { expect, test } from "bun:test";
import { loadBundledPersonas } from "@overseer/personas";
import type { ConversationCard } from "@overseer/protocol";
import { Ledger } from "./ledger.ts";
import { OwnerCards } from "./owner-cards.ts";

test("an older app gets the card of a chat message without what it would refuse", () => {
  const ledger = new Ledger(":memory:");
  try {
    for (const session of ["mac", "newer", "older"])
      ledger.startSessionConnection(session, "openai", "desktop");
    // The card belongs to a chat in Italian, wherever it is shown.
    ledger.database.run(
      "UPDATE session_persona_snapshots SET snapshot_json = ? WHERE session_id = 'mac'",
      [JSON.stringify(loadBundledPersonas().get("renata"))],
    );
    const approvalId = `daemon:plugin:${crypto.randomUUID()}`;
    const message = {
      kind: "chat",
      service: "Messenger",
      recipient: { kind: "person", name: "Nora" },
      text: "Thursday works.",
      attachments: [],
      hiddenCharacters: false,
    };
    const args = { plugin: "messenger", server: "messenger", mcpTool: "send" };
    const waiting = {
      sessionId: "mac",
      connectionEpoch: 1,
      cardId: approvalId,
      taskId: "task-1",
      kind: "action",
      card: {
        state: "pending",
        taskId: "task-1",
        approvalId,
        expiresAt: 1,
        reason: "Synthetic",
        tool: "plugin_mcp_call",
        args: {
          ...args,
          summary: "(shown as a message)",
          destructive: true,
          message: { ...message, mayAlreadyBeSent: true },
        },
      },
    } as ConversationCard;
    const shown: Record<string, unknown> = {};
    const listener = (sessionId: string, isCurrent: boolean) => ({
      sessionId,
      connection: {},
      showsLongCards: true,
      showsRepeats: isCurrent,
      showsLanguage: isCurrent,
      readsInbox: () => false,
      send: (sent: string) => {
        const { card } = JSON.parse(sent).open[0];
        shown[sessionId] = { message: card.args.message, language: card.language };
      },
    });
    const cards = new OwnerCards({
      ledger,
      conversation: { showsTask: () => true, isHolder: () => true, devices: () => [] } as never,
      read: () => [waiting],
      isConnected: () => true,
      listeners: () => [listener("newer", true), listener("older", false)],
      onChange() {},
    });
    cards.tell(new Set(["mac"]));
    expect(shown).toEqual({
      newer: { message: { ...message, mayAlreadyBeSent: true }, language: "it-IT" },
      older: { message, language: undefined },
    });
  } finally {
    ledger.close();
  }
});

test("an owner app may answer only the particular card lent by the line", () => {
  const ledger = new Ledger(":memory:");
  try {
    ledger.startSessionConnection("app", "openai", "desktop");
    const reader = {
      sessionId: "app",
      connection: {},
      showsLongCards: true,
      showsRepeats: true,
      showsLanguage: true,
      readsInbox: () => false,
      send() {},
    };
    const cards = new OwnerCards({
      ledger,
      conversation: { isHolder: () => undefined } as never,
      read: () => [{ cardId: "mine" } as ConversationCard],
      onOwnerLine: (session, id) => session === "bridge" && id === "mine",
      isConnected: () => true,
      listeners: () => [],
      onChange() {},
    });
    cards.tell(new Set(["bridge"]));
    expect(cards.mayAnswerIn(reader, "bridge", "mine")).toBe(true);
    expect(cards.mayAnswerIn(reader, "bridge", "another")).toBe(false);
    expect(cards.mayAnswerIn(reader, "bridge")).toBe(false);
  } finally {
    ledger.close();
  }
});

test("a card of another leg that is over by now goes with what became of it", () => {
  const ledger = new Ledger(":memory:");
  try {
    for (const session of ["mac", "phone"])
      ledger.startSessionConnection(session, "openai", "desktop");
    const shown: { open: object[]; decided: object[] }[] = [];
    const listener = {
      sessionId: "phone",
      connection: {},
      showsLongCards: true,
      showsRepeats: true,
      showsLanguage: true,
      readsInbox: () => false,
      send: (sent: string) => void shown.push(JSON.parse(sent)),
    };
    const waiting = {
      sessionId: "mac",
      cardId: "draft",
      taskId: "task-1",
      kind: "draft",
      card: { draftId: "draft" },
    };
    let isExpired = false;
    const cards = new OwnerCards({
      ledger,
      conversation: { showsTask: () => true, isHolder: () => true, devices: () => [] } as never,
      read: (session) =>
        session === "mac" && !isExpired ? [waiting as unknown as ConversationCard] : [],
      isConnected: () => true,
      listeners: () => [listener],
      onChange() {},
    });
    cards.tell(new Set(["mac"]));
    expect(shown.at(-1)).toMatchObject({ open: [waiting], decided: [] });
    // Nothing says that it expired. The news is of the other leg.
    isExpired = true;
    cards.tell(new Set(["phone"]));
    expect(shown.at(-1)).toMatchObject({
      open: [],
      decided: [{ sessionId: "mac", cardId: "draft", outcome: "closed" }],
    });
  } finally {
    ledger.close();
  }
});
