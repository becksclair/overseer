import { describe, expect, test } from "bun:test";
import {
  awarenessChecks,
  secretLeaks,
  unpromptedStarts,
  type AwarenessFacts,
  type Told,
} from "./live-awareness-checks.ts";
import { calendarSnapshot, whatsappAnswer, zoneAt } from "./live-awareness-lab.ts";

const update = (at: number, over: Partial<Told> = {}): Told => ({
  at,
  kind: "thinking",
  sent: true,
  length: 120,
  ...over,
});
const facts = (over: Partial<AwarenessFacts> = {}): AwarenessFacts => ({
  changes: [{ at: 10_000, source: "deviceCalendar", what: "Lunch moved" }],
  told: [update(11_000, { source: "deviceCalendar" })],
  assistantSpeech: [{ startAt: 1_000, endAt: 4_000 }],
  callerSpeech: [{ startAt: 5_000, endAt: 8_000 }],
  quiet: [],
  ledger: [],
  ...over,
});
const status = (over: Partial<AwarenessFacts>, id: string) =>
  awarenessChecks(facts(over)).find((check) => check.id === id)?.status;

describe("facts of an awareness call", () => {
  test("a named source proves a delivery and an unnamed update leaves it open", () => {
    expect(status({}, "delivered-1")).toBe("pass");
    expect(status({ told: [update(11_000)] }, "delivered-1")).toBe("review");
    expect(status({ told: [update(9_000)] }, "delivered-1")).toBe("fail");
    expect(status({ told: [update(11_000, { sent: false })] }, "delivered-1")).toBe("fail");
  });

  // The first smoke call passed on an echo of the conversation that happened to follow the change.
  test("other traffic is not a delivery", () => {
    const echo = update(11_000, { kind: "instructions", content: "From the conversation: lunch" });
    expect(status({ told: [echo] }, "delivered-1")).toBe("fail");
    expect(status({ told: [echo] }, "no-speech-from-update")).toBe("unverified");
  });

  test("a message must arrive in its own words", () => {
    const changes = [{ at: 10_000, source: "whatsapp", what: "a message", text: "Moved to three" }];
    const told = [
      update(11_000),
      update(12_000, { kind: "instructions", content: "Nora: Moved to three" }),
    ];
    expect(status({ changes, told }, "delivered-1")).toBe("pass");
    expect(status({ changes, told: told.slice(0, 1) }, "delivered-1")).toBe("fail");
  });

  test("one update does not count for two changes", () => {
    const changes = [
      { at: 10_000, source: "now", what: "first" },
      { at: 20_000, source: "now", what: "second" },
    ];
    expect(status({ changes, told: [update(21_000)] }, "delivered-1")).toBe("review");
    expect(status({ changes, told: [update(21_000)] }, "delivered-2")).toBe("fail");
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
      status({ quiet, assistantSpeech: speaks, callerSpeech: [], told: [] }, "silent-while-quiet"),
    ).toBe("review");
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
});
