import { afterEach, expect, setSystemTime, test } from "bun:test";
import type { ConversationPage, EventEnvelope } from "../packages/protocol/src/index.ts";
import {
  conversationReader,
  converse,
  PHONE,
  startLegs,
} from "../apps/control/src/conversation-fixture.ts";
import type { Reader } from "../apps/control/src/conversation-reader.ts";
import { Ledger } from "../apps/control/src/ledger.ts";
import { createChatProjection } from "../packages/ui/src/chat-events.ts";
import {
  groupRows,
  withCallCards,
  withTimeDividers,
  type IdentifiedRow,
} from "../packages/ui/src/chat/model.ts";

afterEach(() => void setSystemTime());

type Row = IdentifiedRow & { sessionId: string; place: number };

/** What a client makes of the events of one leg, each row with the place of its event. */
function rowsOf(events: readonly EventEnvelope[]): Row[] {
  const legs = new Map<string, ReturnType<typeof createChatProjection>>();
  return events.flatMap((event) => {
    const feed = legs.get(event.sessionId) ?? createChatProjection();
    legs.set(event.sessionId, feed);
    return feed
      .rows(event)
      .map((row) =>
        Object.assign(row, { id: row.id!, sessionId: event.sessionId, place: event.sequence }),
      );
  });
}

/** One row for each ID, as the timeline has it, in time order with each leg in its own. */
function merged(rows: readonly Row[]): Row[] {
  const latest = new Map<string, number>();
  const known = new Map<string, { row: Row; at: number; place: number }>();
  for (const row of rows.toSorted((a, b) => a.place - b.place)) {
    const at = Math.max(Date.parse(row.createdAt!), latest.get(row.sessionId) ?? 0);
    latest.set(row.sessionId, at);
    const first = known.get(row.id);
    known.set(row.id, { row, at: first?.at ?? at, place: first?.place ?? row.place });
  }
  return [...known.values()]
    .toSorted(
      (a, b) => a.at - b.at || a.row.sessionId.localeCompare(b.row.sessionId) || a.place - b.place,
    )
    .map(({ row }) => row);
}

const chat = (rows: readonly Row[], calls: readonly ConversationPage["calls"][number][]) =>
  groupRows(
    withTimeDividers(
      withCallCards(
        rows,
        calls.map(({ call }) => call).toSorted((a, b) => a.startedAt.localeCompare(b.startedAt)),
      ),
      new Date("2026-03-09T00:00:00.000Z"),
    ),
  );

test.each([
  { name: "the desktop", reader: {} as Reader, limit: 1, seed: 1 },
  { name: "the desktop", reader: {} as Reader, limit: 7, seed: 2 },
  { name: "a phone", reader: { deviceId: PHONE }, limit: 40, seed: 3 },
  { name: "a phone", reader: { deviceId: PHONE }, limit: 3, seed: 4 },
])(
  "$name shows the same chat from pages of $limit as from a replay of each leg",
  ({ reader, limit, seed }) => {
    const ledger = new Ledger(":memory:");
    try {
      startLegs(ledger);
      converse(ledger, 1_200, { seed });
      const conversation = conversationReader(ledger);

      const pages: ConversationPage[] = [];
      let before: string | undefined;
      do {
        const page = conversation.page(reader, { before, limit });
        pages.push(page);
        before = page.before ?? undefined;
      } while (before);
      expect(pages.length).toBeGreaterThan(3);

      const sessions = ["desk-one", "desk-two", "phone-one", "phone-two"];
      const replayed = sessions.flatMap((sessionId) => ledger.replay(sessionId, 0).events);
      const kinds = new Set(replayed.map(({ type }) => type));
      for (const kind of [
        "TaskDisplay",
        "TaskQuestion",
        "TaskApprovalRequired",
        "TaskFailed",
        "TaskCancelled",
        "SessionError",
      ] as const)
        expect(kinds).toContain(kind);

      // Each page is read by itself, so nothing on it needs an event of another page.
      const fromPages = merged(pages.flatMap(({ events }) => rowsOf(events)));
      const fromReplay = merged(rowsOf(replayed));
      expect(fromPages).toEqual(fromReplay);

      const calls = pages.flatMap((page) => page.calls);
      const allCalls = (
        ledger.database
          .query("SELECT DISTINCT voice_session_id, logical_call_id FROM voice_call_usage")
          .values() as [string, string][]
      ).map(([sessionId, callId]) => ({
        sessionId,
        call: conversation.call({}, sessionId, callId)!,
      }));
      expect(allCalls.length).toBeGreaterThan(3);
      expect(chat(fromPages, calls)).toEqual(chat(fromReplay, allCalls));
    } finally {
      ledger.close();
    }
  },
);
