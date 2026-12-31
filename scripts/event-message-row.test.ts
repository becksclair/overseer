/**
 * A notice of what she wrote after an event opens her words in the chat. The daemon names the place
 * and the chat makes the rows, so this runs both.
 */
import { expect, test } from "bun:test";
import { useBrainDaemon } from "../apps/control/src/brain-driver-daemon.ts";
import { MAC, session } from "../apps/control/src/chat-lane-fixture.ts";
import type { Ledger } from "../apps/control/src/ledger.ts";
import {
  assistantMessageSequence,
  inboxForDisplay,
  type PhoneInboxSnapshot,
} from "../packages/protocol/src/index.ts";
import { stoppedClock } from "../packages/test-support/src/clock.ts";
import { createChatProjection } from "../packages/ui/src/chat-events.ts";
import { readable } from "../packages/ui/src/chat/model.ts";
import { createRecords } from "../packages/ui/src/chat/records.ts";

useBrainDaemon();

const WORDS = "The ferns are watered.";

/** Records an event of the turn as another operator does, before anything is made of it. */
const recordAs = ({ database }: Ledger, type: string, as: string, payload: object) =>
  database.run(
    `CREATE TEMP TRIGGER "${type}" AFTER INSERT ON session_events WHEN NEW.event_type = '${type}'
     BEGIN
       UPDATE session_events SET event_type = '${as}', envelope_json = json_set(
         envelope_json, '$.type', '${as}', '$.payload', json('${JSON.stringify(payload)}')
       ) WHERE session_id = NEW.session_id AND sequence = NEW.sequence;
     END`,
  );

for (const [shape, type, record] of [
  ["in a reply", "AssistantTurnFinal", undefined],
  [
    "with a picture, so that the reply itself makes no row",
    "TaskDisplay",
    (ledger: Ledger) => {
      recordAs(ledger, "TaskProgress", "TaskDisplay", { text: WORDS, assets: [] });
      const reply = { turnId: "reply", text: WORDS, displayed: true };
      recordAs(ledger, "AssistantTurnFinal", "AssistantTurnFinal", reply);
    },
  ],
  [
    "only where the turn ends",
    "TaskCompleted",
    (ledger: Ledger) =>
      recordAs(ledger, "AssistantTurnFinal", "AssistantTurnFinal", { turnId: "reply", text: "" }),
  ],
] as const)
  test(`a notice opens the words that she wrote ${shape}`, async () => {
    using clock = stoppedClock();
    const { work, owner } = await session();
    const { ledger } = work;
    await clock.through(owner());
    record?.(ledger);
    work.follow([{ says: WORDS }]);
    work.runtime.eventWakes.offer({
      id: "mail",
      plugin: "app",
      server: "app",
      event: "mail",
      at: new Date().toISOString(),
      data: {},
    });
    await clock.pass(5_000);
    const events = () => ledger.replay(MAC, 0).events;
    await clock.until(() => events().some((event) => event.type === "TaskCompleted"));
    await clock.pass(5 * 60_000);

    // As the apps get it.
    const inbox = await fetch(`http://127.0.0.1:${work.runtime.port}/v1/phone-inbox`);
    const [item, ...others] = inboxForDisplay((await inbox.json()) as PhoneInboxSnapshot).items;
    expect(others).toEqual([]);
    expect(item).toMatchObject({ kind: "assistant_message", summary: WORDS, state: "unread" });
    const sequence = assistantMessageSequence(item!)!;
    expect(events().find((event) => event.sequence === sequence)?.type).toBe(type);

    const chat = createChatProjection();
    const records = createRecords();
    for (const event of events())
      for (const row of chat.rows(event))
        records.add({ ...row, id: row.id!, sessionId: MAC, sequence: event.sequence });
    const rows = new Map(readable(records.rows()).map((row) => [row.id, row]));
    expect([...rows.values()].map(({ text }) => text)).toEqual(["mail", WORDS]);
    const at = Date.parse(item!.createdAt);
    const opened = records.at({ sessionId: MAC, at, sequence }, (id) => rows.has(id))!;
    expect(opened.isExact).toBe(true);
    expect(rows.get(opened.id)?.text).toBe(WORDS);
  });
