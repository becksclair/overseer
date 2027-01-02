import { expect, test } from "bun:test";
import { stoppedClock } from "../packages/test-support/src/clock.ts";
import { onCleanup, useBrainDaemon } from "../apps/control/src/brain-driver-daemon.ts";
import { count } from "../apps/control/src/chat-lane-fixture.ts";
import { connectedReads } from "../apps/control/src/connected-reads.ts";
import { dm, friendWrites, owner } from "../apps/control/src/event-wakes-fixture.ts";
import { inventedRecords, scriptedExplorers } from "../apps/control/src/explorers-fixture.ts";
import { NOTHING_TO_ADD } from "../apps/control/src/voice-note.ts";
import { mailTool } from "./lab-model-stand-in.ts";
import { syntheticMail } from "./synthetic-mail.ts";

useBrainDaemon();

function mailbox() {
  const box = syntheticMail([], {});
  onCleanup(() => box.stop());
  const called: string[] = [];
  const connect = (current: () => boolean) =>
    connectedReads(
      {
        listPlugins: async () =>
          [
            {
              name: box.name,
              displayName: "Fastmail",
              enabled: true,
              mcpServers: [{ name: box.name }],
            },
          ] as never,
      },
      {
        listTools: async () =>
          box.tools.map((tool) => ({ ...tool, annotations: { readOnlyHint: true } })),
        callReadOnlyTool: async (_server, name, args) => {
          called.push(name);
          return {
            data: box.answer(name, args as Record<string, unknown>),
            isError: false,
            text: "",
            durationMs: 0,
            trust: "untrusted",
          };
        },
      },
      current,
    );
  return { box, called, connect };
}

for (const openMail of [false, true])
  test(`twenty new mails leave no backlog on either morning message, planner opens mail: ${openMail}`, async () => {
    using clock = stoppedClock();
    const { box, called, connect } = mailbox();
    let emailId = "";
    const explorers = scriptedExplorers(
      () => (openMail ? [[mailTool("get_email"), emailId], [mailTool("get_recent_emails")]] : []),
      () => false,
    );
    const { work, subscribe, deliver, settle, typed } = await owner(clock, {
      explorers,
      ownerConnections: (current) => [connect(current)],
    });
    const inbox = subscribe();
    for (let i = 1; i <= 20; i++) {
      emailId = "letter-" + i;
      box.add({
        id: emailId,
        subject: "Lantern Theatre update " + i,
        from: "Mina <mina@linden.example>",
        daysAgo: 0,
        body:
          "The new programme for season " +
          i +
          ". " +
          "Doors open half an hour before the performance. ".repeat(310) +
          "Closing note " +
          i,
      });
      work.follow([{ says: NOTHING_TO_ADD }]);
      await deliver(inbox, emailId, { mailbox: "kate", emailId });
      await settle(i);
    }
    const first = await clock.through(typed("Good morning", "Morning!"));
    const second = await clock.through(typed("Tell me a joke.", "A short one?"));
    console.log("After 20 events, morning prompts in characters", first.length, second.length);
    // At most the latest brief plus the ordinary conversation, even on the second turn.
    expect(first.length).toBeLessThan(25_000);
    expect(second.length).toBeLessThan(30_000);
    expect(first).not.toContain("season 1.");
    expect(second).not.toContain("Closing note 20");
    expect(count(first, "repeat the read for the rest")).toBe(openMail ? 1 : 0);
    expect(count(second, "repeat the read for the rest")).toBe(openMail ? 1 : 0);
    expect(called).toEqual(
      Array.from({ length: openMail ? 20 : 0 }, () => ["get_email", "get_recent_emails"]).flat(),
    );
  });

test("a WhatsApp invitation sees the entire calendar alongside long mailbox lists", async () => {
  using clock = stoppedClock();
  const { connect } = mailbox();
  const records = Array.from({ length: 30 }, (_, i) =>
    JSON.stringify({
      title: "Appointment " + i + (i === 15 ? " Lantern Theatre" : " Studio"),
      start:
        "2027-01-09T" +
        String(8 + Math.floor(i / 3)).padStart(2, "0") +
        ":" +
        String((i % 3) * 20).padStart(2, "0") +
        ":00Z",
      location: "Linden Rooms, 31 Market Square, Port Linden",
      event: "linden-" + i + "@2027-01-09",
      calendar: "Home",
      availability: "busy",
    }),
  );
  const explorers = scriptedExplorers(
    [
      "get_recent_emails",
      "list_emails",
      "get_inbox_updates",
      "advanced_search",
      "list_contacts",
    ].map((t) => [mailTool(t)]),
  );
  const { work, subscribe, deliver, settle } = await owner(clock, {
    whatsappRead: friendWrites().whatsappRead,
    explorers,
    ownerConnections: (current) => [
      connect(current),
      inventedRecords({
        read_phone_calendar: records,
        read_errand_lists: ["Pick up groceries. ".repeat(310) + "Collect the cello."],
        calendar_list_upcoming: ["Studio rehearsal. ".repeat(310) + "Dinner with Ana."],
      }),
    ],
  });
  work.follow([{ says: NOTHING_TO_ADD }]);
  await deliver(
    subscribe({ plugin: "whatsapp-mcp", eventName: "whatsapp.chat_activity" }),
    "lunch",
    dm,
  );
  await settle(1);
  const text = work.requests[0]!.text;
  console.log("Appointments in the first prompt", count(text, "Appointment "));
  expect(count(text, "Appointment ")).toBe(30);
  expect(text).toContain("Lantern Theatre");
  expect(text).toContain("Collect the cello.");
  expect(text).toContain("Dinner with Ana.");
  expect(text).toContain("repeat the read for the rest");
});
