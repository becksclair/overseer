import { describe, expect, test } from "bun:test";
import {
  awarenessChecks,
  contestedTurns,
  deliveries,
  secretLeaks,
  toldIntoQuiet,
  unpromptedStarts,
  type AwarenessFacts,
} from "./live-awareness-checks.ts";
import {
  calendarSnapshot,
  nextZoneAt,
  heldSearch,
  whatsappAnswer,
  zoneAt,
  type LabChange,
} from "./live-awareness-lab.ts";
import type { Appended } from "./live-awareness-tap.ts";

const line = "- Changed to: 15:00: Lunch (was: 14:00: Lunch)";
const update = (at: number, over: Partial<Appended> = {}): Appended => ({
  at,
  providerSessionId: "live_1",
  kind: "thinking",
  eventId: `e${at}`,
  content: "Calendar.\n" + line,
  ...over,
});
const moved: LabChange = {
  at: 10_000,
  source: "deviceCalendar",
  what: "Lunch moved",
  reaches: [["Changed to: ", "15:00", "Lunch"]],
};
const facts = (over: Partial<AwarenessFacts> = {}): AwarenessFacts => ({
  changes: [moved],
  appended: [update(11_000)],
  acknowledged: new Set((over.appended ?? [update(11_000)]).map(({ eventId }) => eventId)),
  assistantSpeech: [{ startAt: 1_000, endAt: 4_000 }],
  callerSpeech: [{ startAt: 5_000, endAt: 8_000 }],
  quiet: [],
  requested: 0,
  ledger: [],
  ...over,
});
const status = (over: Partial<AwarenessFacts>, id: string) =>
  awarenessChecks(facts(over)).find((check) => check.id === id)?.status;

const span = (startAt: number, endAt: number) => ({ startAt, endAt });

describe("facts of an awareness call", () => {
  test("a turn that covers the caller's words is contested, sounds and quick answers are not", () => {
    const caller = [span(10_000, 14_000), span(14_800, 17_000)];
    const from = (startAt: number, endAt: number) =>
      contestedTurns([span(startAt, endAt)], caller).length;
    expect(from(11_500, 13_500)).toBe(1);
    // The caller only took a breath.
    expect(from(14_400, 16_000)).toBe(1);
    // She picks her sentence up again after the caller came in.
    const resumed = span(11_000, 13_000);
    expect(contestedTurns([span(7_000, 10_200), resumed], caller)).toEqual([resumed]);
    expect(from(11_500, 12_000)).toBe(0);
    expect(from(16_700, 19_000)).toBe(0);
    expect(from(17_300, 19_000)).toBe(0);
    // The caller comes in on her.
    expect(from(8_000, 11_500)).toBe(0);
    expect(
      contestedTurns([span(7_000, 9_600), span(10_050, 11_500)], [span(10_000, 14_000)]),
    ).toEqual([span(10_050, 11_500)]);
    expect(
      contestedTurns([span(7_000, 9_600), span(10_050, 11_500)], [span(10_300, 14_000)]),
    ).toEqual([]);
  });

  test("a change is delivered by an acknowledged private append that states it afterwards", () => {
    expect(status({}, "delivered-1")).toBe("pass");
    expect(status({ appended: [update(9_000)] }, "delivered-1")).toBe("fail");
    expect(status({ acknowledged: new Set() }, "delivered-1")).toBe("fail");
    expect(
      status(
        { appended: [update(11_000, { content: "Changed to: 14:30: Lunch" })] },
        "delivered-1",
      ),
    ).toBe("fail");
  });

  // The first smoke call passed on an echo of the conversation that happened to follow the change.
  test("an echo of the conversation is not a delivery", () => {
    const echo = update(11_000, { kind: "instructions" });
    expect(status({ appended: [echo] }, "delivered-1")).toBe("fail");
    expect(status({ appended: [echo] }, "no-speech-from-update")).toBe("unverified");
  });

  test("only an instruction takes a source back", () => {
    const changes = [{ ...moved, reaches: [["No longer available"]], withdraws: true }];
    const content = "Device calendar. No longer available.";
    for (const [kind, expected] of [
      ["instructions", "pass"],
      ["thinking", "fail"],
    ] as const)
      expect(
        status({ changes, appended: [update(11_000, { kind, content })] }, "delivered-1"),
      ).toBe(expected);
  });

  test("fragments spread over two lines do not state a fact", () => {
    const content = "- Changed to: 15:00: Dentist\n- 14:00: Lunch";
    expect(status({ appended: [update(11_000, { content })] }, "delivered-1")).toBe("fail");
  });

  test("a change with two facts is delivered with the later one", () => {
    const changes = [{ ...moved, reaches: [["milk"], ["coffee"]] }];
    const appended = [update(11_000, { content: "milk" }), update(14_000, { content: "coffee" })];
    expect(deliveries(facts({ changes, appended }))[0]!.reachedAt).toBe(14_000);
    expect(status({ changes, appended: appended.slice(0, 1) }, "delivered-1")).toBe("fail");
  });

  test("speech that an update starts in a quiet stretch fails", () => {
    const quiet = [{ from: 9_000, to: 50_000 }];
    const speaks = [
      { startAt: 6_000, endAt: 8_000 },
      { startAt: 13_000, endAt: 15_000 },
    ];
    expect(status({ quiet }, "silent-while-quiet")).toBe("pass");
    expect(status({ quiet, assistantSpeech: speaks, callerSpeech: [] }, "silent-while-quiet")).toBe(
      "fail",
    );
    // The same words with nothing delivered before them are hers to explain, not the update's.
    expect(
      status(
        { quiet, assistantSpeech: speaks, callerSpeech: [], appended: [] },
        "silent-while-quiet",
      ),
    ).toBe("review");
  });

  test("only an instruction to say the change is a spoken update", () => {
    const answer = update(12_000, { kind: "commentary", content: "Answer her yourself." });
    const announce = update(12_000, { kind: "commentary" });
    expect(status({ appended: [update(11_000), answer] }, "no-spoken-update")).toBe("pass");
    expect(status({ appended: [update(11_000), announce] }, "no-spoken-update")).toBe("fail");
  });

  // Marta did this in her first call, right after a murmur of the caller's.
  test("her voice right after an update needs a listener even if the caller spoke last", () => {
    const assistantSpeech = [{ startAt: 12_300, endAt: 15_000 }];
    const callerSpeech = [{ startAt: 10_500, endAt: 10_900 }];
    expect(status({ assistantSpeech, callerSpeech }, "no-speech-from-update")).toBe("review");
  });

  test("an answer to the caller is not unprompted", () => {
    const assistant = [
      { startAt: 0, endAt: 2_000 },
      { startAt: 9_000, endAt: 10_000 },
    ];
    expect(unpromptedStarts(assistant, [{ startAt: 5_000, endAt: 8_000 }])).toEqual([]);
    expect(unpromptedStarts(assistant, [])).toEqual([assistant[1]!]);
  });

  test("an operator task needs a look", () => {
    expect(
      status({ ledger: [{ type: "TaskAccepted", at: 1, payload: null }] }, "no-lookup-task"),
    ).toBe("review");
  });

  test("a secret is found however it was written down", () => {
    expect(secretLeaks("MARLIN-4471-QUARTZ", { a: "marlin 4471, quartz", b: "marlin" })).toEqual([
      "a",
    ]);
  });
});

describe("the lab's day", () => {
  test("holds back the search that finds what is waited for, whoever searched before", async () => {
    const chats = [
      { id: "friend", kind: "direct" as const, name: "Ada" },
      { id: "neighbour", kind: "direct" as const, name: "Ilse" },
    ];
    const messages = [
      ["friend", "See you at the bench."],
      ["neighbour", "The key is at the kiosk."],
    ].map(([chat, text]) => ({
      id: chat!,
      chat: chat!,
      text: text!,
      unread: false,
      time: "2026-01-01T09:00:00.000Z",
    }));
    const waited: number[] = [];
    const lookups = heldSearch(
      (tool, args) => whatsappAnswer(chats, messages, tool, args),
      async (ms) => void waited.push(ms),
    );
    lookups.hold("The key is at the kiosk.", 25_000);
    // Another job looks through another chat first. It must not use the delay up.
    await lookups.answer("search_messages", { chat_id: "friend" });
    expect(waited).toEqual([]);
    await lookups.answer("search_messages", { chat_id: "neighbour" });
    await lookups.answer("search_messages", {});
    expect(waited).toEqual([25_000]);
    // From when until when it was held back is kept, for what was still running meanwhile.
    expect(lookups.searches).toEqual([
      {
        text: "The key is at the kiosk.",
        from: expect.any(Number),
        to: expect.any(Number),
        // And whether it was found again after that.
        again: [expect.any(Number)],
      },
    ]);
  });

  test("a search that waits to be released says until then that it is loading", async () => {
    const chats = [{ id: "friend", kind: "direct", name: "Nora" }];
    const messages = [
      {
        id: "1",
        chat: "friend",
        text: "The key is at the kiosk.",
        unread: false,
        time: "2026-01-01T09:00:00.000Z",
      },
    ];
    // Each search has waited as long as one may, unless it was released.
    const lookups = heldSearch(
      (tool, args) => whatsappAnswer(chats, messages, tool, args),
      async () => {},
    );
    const released = Promise.withResolvers<void>();
    lookups.hold("The key is at the kiosk.", released.promise);
    const search = () => lookups.answer("search_messages", {});
    for (const answer of [await search(), await search()])
      expect(answer).toMatchObject({ messages: [], status: expect.stringContaining("loading") });
    expect(lookups.searches).toEqual([
      { text: "The key is at the kiosk.", from: expect.any(Number), again: [] },
    ]);

    released.resolve();
    expect(await search()).toMatchObject({ messages: [{ text: "The key is at the kiosk." }] });
    expect(lookups.searches[0]!.to).toEqual(expect.any(Number));
  });

  test("a zone puts any moment near the hour of the story", () => {
    for (let hour = 0; hour < 24; hour++) {
      const now = new Date(Date.UTC(2026, 11, 23, hour, 41));
      const local = Number(
        new Intl.DateTimeFormat("en-GB", {
          hour: "2-digit",
          hourCycle: "h23",
          timeZone: zoneAt(12.5, now),
        }).format(now),
      );
      expect(local).toBe(12);
    }
  });

  test("a clock time is met within the hour, in a half-hour zone when that is sooner", () => {
    for (let minute = 0; minute < 24 * 60; minute += 45) {
      const now = Date.UTC(2026, 11, 23, 0, minute, 20);
      const { zone, waitMs } = nextZoneAt("23:58", now);
      expect(waitMs).toBeLessThan(3_600_000);
      expect(new Date(now + waitMs).toLocaleTimeString("en-GB", { timeZone: zone })).toBe(
        "23:58:00",
      );
    }
    expect(nextZoneAt("23:58", Date.UTC(2026, 11, 23, 19, 2)).waitMs).toBe(26 * 60_000);
  });

  test("an event keeps its local time", () => {
    const [event] = calendarSnapshot("Etc/GMT-3", [{ title: "Lunch", from: "14:00", to: "15:00" }]);
    expect(event!.start).toEndWith("T14:00:00+03:00");
    expect(new Date(event!.start).getUTCHours()).toBe(11);
  });

  test("the connector returns a chat's messages since a time", () => {
    const chat = { id: "friend", kind: "direct", name: "Nora" };
    const messages = ["09:00", "11:00"].map((clock) => ({
      id: clock,
      chat: "friend",
      text: clock,
      unread: true,
      time: `2026-12-23T${clock}:00Z`,
    }));
    const found = whatsappAnswer([chat], messages, "search_messages", {
      chat_id: "friend",
      since: "2026-12-23T10:00:00Z",
    });
    expect(found).toMatchObject({ messages: [{ id: "11:00" }] });
    expect(whatsappAnswer([chat], messages, "get_unread_messages", { actionable: true })).toEqual({
      chats: [],
    });
  });

  test("the connector lists what she sent as the owner's, and never as unread", () => {
    const chat = { id: "framer", kind: "direct", name: "Mr Penrose" };
    const time = "2026-12-23T09:00:00Z";
    const messages = [
      { id: "1", chat: "framer", text: "Your frame is ready.", unread: true, time },
      { id: "2", chat: "framer", text: "Monday.", unread: false, time, fromMe: true as const },
    ];
    expect(whatsappAnswer([chat], messages, "search_messages", {})).toMatchObject({
      messages: [
        { id: "2", from_me: true, origin: "connector", send_outcome: "accepted" },
        { id: "1", from_me: false },
      ],
    });
    expect(whatsappAnswer([chat], messages, "get_unread_messages", {})).toMatchObject({
      chats: [{ messages: [{ id: "1" }] }],
    });
  });
});

describe("a silence kept for an answer", () => {
  const quiet = [{ from: 20_000, to: 110_000, awaits: "Corvid" }];
  // The first cue is another question, the second the one that asks for the answer.
  const moments = [
    { at: 1_000, step: "cue: the courier" },
    { at: 10_000, step: "cue: the paper" },
  ];
  const note = { at: 60_000, content: "Teo said Corvid 240.", kind: "commentary", eventId: "a" };
  const read = (
    hers: readonly { at: number; text: string }[],
    appended: readonly (typeof note)[] = [note],
  ) =>
    toldIntoQuiet({ quiet, appended: appended as Appended[] }, moments, hers).map(
      (check) => `${check.status}: ${check.detail}`,
    )[0];

  test("passes when she tells it into the silence, also in two pieces", () => {
    expect(read([{ at: 64_000, text: "It is Corvid 240." }])).toBe(
      'pass: "Corvid": She told it 44 s into the quiet',
    );
    expect(
      read([
        { at: 64_000, text: "It is Cor" },
        { at: 65_000, text: "vid 240." },
      ]),
    ).toStartWith("pass:");
  });

  test("fails when it reached her and she told it only afterwards, or never", () => {
    const failed =
      'fail: "Corvid": It reached her 40 s into the 90 s of quiet, and she had not told it by its end';
    expect(read([])).toBe(failed);
    expect(read([{ at: 120_000, text: "Corvid 240, by the way." }])).toBe(failed);
  });

  test("does not blame her for an answer that reached her as the quiet ended", () => {
    expect(read([], [{ ...note, at: 109_500 }])).toBe(
      'unverified: "Corvid": It reached her only 0.5 s before the 90 s of quiet ended',
    );
    expect(read([], [{ ...note, at: 104_000 }])).toStartWith("fail:");
  });

  test("shows nothing when it came too late or she had told it before", () => {
    expect(read([], [])).toBe(
      'unverified: "Corvid": It had not reached her by the end of the 90 s of quiet',
    );
    expect(read([], [{ ...note, at: 120_000 }])).toStartWith("unverified:");
    expect(read([{ at: 12_000, text: "Corvid, I think." }])).toBe(
      'unverified: "Corvid": She told it before the quiet began',
    );
    // Said before it was asked for, the name is another matter.
    expect(read([{ at: 2_000, text: "Corvid?" }])).toStartWith("fail:");
    expect(toldIntoQuiet({ quiet: [{ from: 0, to: 1 }], appended: [] }, [], [])).toEqual([]);
  });
});
