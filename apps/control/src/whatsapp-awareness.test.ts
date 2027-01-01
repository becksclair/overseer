import { expect, test } from "bun:test";
import { ownClock } from "@overseer/test-support/clock";
import { GIVE_UP_MS } from "@overseer/test-support";
import { Ledger } from "./ledger.ts";
import {
  recordWhatsApp,
  whatsappUnread,
  whatsappUpdates,
  whatsappServer,
  startWhatsAppSubscriptions,
} from "./whatsapp-awareness.ts";

ownClock();

test("delayed activity reads through the burst, excludes pre-subscription messages and retains the outgoing question across an aside", async () => {
  const direct = { id: "dm", kind: "direct", name: "Nora" };
  const message = (id: string, minute: string) => ({
    id,
    chat_id: direct.id,
    kind: "text",
    text: id,
    time: "2026-12-21T11:" + minute + ":00Z",
    from_me: false,
  });
  const sent = {
    ...message("out", "31"),
    from_me: true,
    origin: "connector",
    send_outcome: "accepted",
  };
  const updates = await whatsappUpdates(
    async (_, args) =>
      args.cursor
        ? { chats: [direct], messages: [sent, message("old", "00")] }
        : {
            chats: [direct],
            messages: [message("aside", "34"), message("answer", "33")],
            next_cursor: "next",
          },
    { chat_id: "dm", chat_kind: "direct", kinds: ["message"] },
    "2026-12-21T17:00:00Z",
    AbortSignal.timeout(GIVE_UP_MS),
    "2026-12-21T11:30:00Z",
  );
  expect(updates!.map((m) => [m.summary, m.sentAt])).toEqual([
    ["answer", Date.parse(sent.time)],
    ["aside", Date.parse(sent.time)],
  ]);
});

test("initial subscription retries failures and never recreates owner removals on restart", async () => {
  const ledger = new Ledger(":memory:");
  ledger.plugins.upsertInstallation({
    plugin: whatsappServer.plugin,
    enabled: true,
    permissionTier: "allow_low_risk",
  });
  let changed!: () => void;
  const calls: string[] = [];
  const start = () =>
    startWhatsAppSubscriptions(
      ledger,
      {
        isConfigured: () => true,
        async subscribe(input) {
          calls.push(input.eventName);
          if (calls.length === 1) throw Error("offline");
          return {} as Awaited<
            ReturnType<import("./connector-event-manager.ts").ConnectorEventManager["subscribe"]>
          >;
        },
      },
      {
        onChange(listener) {
          changed = () => listener({} as Parameters<typeof listener>[0], "");
          return () => {};
        },
      },
    );
  const stop = start();
  try {
    await Bun.sleep(0);
    changed();
    await Bun.sleep(0);
    expect(calls).toEqual([
      "whatsapp.chat_activity",
      "whatsapp.send_failed",
      "whatsapp.chat_activity",
    ]);
    stop();
    const restart = start();
    try {
      await Bun.sleep(0);
      expect(calls).toHaveLength(3);
    } finally {
      restart();
    }
  } finally {
    stop();
    ledger.close();
  }
});

test("owner self-chat and canonical aliases settle without blocking the next chat", async () => {
  const chatId = "canonical";
  const push = async (self: boolean) =>
    whatsappUpdates(
      async () => ({
        chats: [{ id: chatId, kind: "direct", name: "Nora", is_self_chat: self }],
        messages: [
          {
            chat_id: chatId,
            id: "answer",
            kind: "text",
            text: "Yes",
            time: "2026-12-21T11:00:00Z",
            from_me: self,
          },
        ],
      }),
      { chat_id: "old", chat_kind: "direct", kinds: ["message"] },
      "2026-12-21T11:01:00Z",
      AbortSignal.timeout(GIVE_UP_MS),
    );
  expect(await push(true)).toEqual([]);
  expect(await push(false)).toMatchObject([
    { summary: "Yes", whatsappMessage: { chatId: "canonical", messageId: "answer" } },
  ]);
});

test("an explicit quote answers the earlier of two sends even when delivered out of order", async () => {
  const ledger = new Ledger(":memory:");
  const chat = { id: "dm", kind: "direct", name: "Nora" };
  const message = (id: string, min: string, from_me = false) => ({
    id,
    chat_id: chat.id,
    from_me,
    time: "2026-12-21T11:" + min + ":00Z",
    kind: "text",
    text: id,
    origin: "connector",
    send_outcome: "accepted",
  });
  const history = [
    message("aside", "40"),
    message("lunch", "32", true),
    message("survey", "31", true),
  ];
  const event = { chat_id: "dm", chat_kind: "direct", kinds: ["message"] };
  const sends = new Map();
  const push = () =>
    whatsappUpdates(
      async (tool, args) =>
        tool === "get_unread_messages"
          ? { chats: [{ ...chat, messages: history.filter((m) => !m.from_me) }] }
          : {
              chats: [chat],
              messages: history.filter(
                (m) =>
                  Date.parse(m.time) >= Date.parse(String(args.since)) &&
                  (!args.until || Date.parse(m.time) < Date.parse(String(args.until))),
              ),
            },
      event,
      "2026-12-21T11:41:00Z",
      AbortSignal.timeout(GIVE_UP_MS),
      undefined,
      ledger,
      sends,
    );
  try {
    const [first] = (await push())!;
    recordWhatsApp(ledger, first!, false);
    const answer = { ...message("Thursday", "38"), quote: { id: "survey", from_me: true } };
    history.splice(1, 0, answer);
    history.unshift(message("newer", "41"));
    const delayed = (await push())!.find((m) => m.summary === "Thursday");
    expect(delayed).toBeDefined();
    expect(delayed?.sentText).toBe("survey");
    expect(delayed?.quoted).toBeTrue();
  } finally {
    ledger.close();
  }
});

test("an unavailable half of startup is retried and partial results are not cached as complete", async () => {
  let offline = true;
  let reads = 0;
  const read: import("./whatsapp-awareness.ts").WhatsAppRead = async (_, args) => {
    if (args.actionable) {
      reads++;
      if (offline) throw new Error("offline");
    }
    return { chats: [] };
  };
  expect(await whatsappUnread(read, "Europe/Madrid")).toMatchObject({ completed: false });
  expect(reads).toBeGreaterThan(1);
  offline = false;
  expect(await whatsappUnread(read, "Europe/Madrid")).toEqual({ completed: true, items: [] });
});

test.each([true, false])(
  "both startup views stream the first available half and deduplicate matching messages (%s)",
  async (firstActionable) => {
    const slow = Promise.withResolvers<void>();
    const first = Promise.withResolvers<void>();
    const received: string[][] = [];
    const request = whatsappUnread(
      async (_, args) => {
        if (!!args.actionable !== firstActionable) await slow.promise;
        const message = {
          chat_id: "dm",
          time: "2026-11-20T14:00:00.000Z",
          from_me: false,
          kind: "text",
        };
        return {
          chats: [
            {
              id: "dm",
              name: "Nora",
              kind: "direct",
              messages: [
                { ...message, id: "1", text: "Lunch?" },
                ...(!args.actionable ? [{ ...message, id: "2", text: "At two?" }] : []),
              ],
              signals: [{ message_id: "1", reason: "waiting_for_reply" }],
            },
          ],
        };
      },
      "Europe/Madrid",
      undefined,
      (items) => {
        received.push(items.map(({ text }) => text));
        first.resolve();
      },
    );
    await first.promise;
    expect(received[0]!.join("\n")).toContain(
      "Fri, 20 Nov 2026, 15:00 (Europe/Madrid) · WhatsApp · Nora · Lunch?",
    );
    slow.resolve();
    const { items } = await request;
    expect(received.at(-1)).toEqual(items.map(({ text }) => text));
    expect(items).toHaveLength(2);
    expect(items[0]!.text).toMatch(/^May need a reply .*Lunch\?$/u);
    expect(items[1]!.text).toContain("At two?");
  },
);

test.each([
  ["es-ES", "Nota de voz", "Videollamada perdida"],
  ["it-IT", "Messaggio vocale", "Videochiamata persa"],
] as const)("WhatsApp labels in %s keep the sender’s words", async (locale, voice, missed) => {
  const time = "2026-11-20T14:00:00.000Z";
  const { items } = await whatsappUnread(
    async () => ({
      chats: [
        {
          id: "dm",
          name: "Nora",
          kind: "direct",
          messages: [
            {
              chat_id: "dm",
              time,
              from_me: false,
              id: "1",
              kind: "audio",
              attachment: { id: "a", voice_note: true },
            },
          ],
          missed_calls: [{ time, media: "video", call_id: "2" }],
        },
      ],
    }),
    "Europe/Madrid",
    undefined,
    undefined,
    locale,
  );
  expect(items.map((item) => item.text)).toEqual([
    expect.stringContaining("WhatsApp · Nora · " + voice),
    expect.stringContaining("WhatsApp · Nora · " + missed),
  ]);
});
