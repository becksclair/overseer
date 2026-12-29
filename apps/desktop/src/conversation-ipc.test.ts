import { expect, test } from "bun:test";
import {
  parseCommandEnvelope,
  type ConversationCard,
  type ConversationUpdates,
  type EventEnvelope,
} from "@overseer/protocol";
import { createConversationIpc, takenCommand } from "./conversation-ipc.ts";

const event = (sessionId: string) => ({ sessionId }) as EventEnvelope;

const seen = (sessionId: string, throughSequence = 2) => ({
  type: "conversation.seen" as const,
  sessionId,
  throughSequence,
});
const answer = (sessionId: string) => ({
  type: "conversation.answer" as const,
  command: parseCommandEnvelope({
    protocolVersion: 1,
    sessionId,
    provider: "openai",
    connectionEpoch: 1,
    eventId: "desktop:one",
    commandId: "one",
    source: "desktop",
    ingestionPolicy: "eligible",
    createdAt: "2026-12-01T10:00:00.000Z",
    type: "ApprovalRespond",
    taskId: "errand",
    payload: { approvalId: "lamps", decision: "approve" },
  }),
});
const file = (sessionId: string) => ({
  type: "approval.file.request" as const,
  requestId: "4f3c1c0e-7a52-4c8e-9d1b-2a6f0b7e5d11",
  sessionId,
  approvalId: "daemon:plugin:4f3c1c0e-7a52-4c8e-9d1b-2a6f0b7e5d11",
  index: 0,
  offset: 0,
});
const brief = (sessionId: string) => ({
  type: "session.call.brief" as const,
  sessionId,
  callId: "call-1",
});

/** Answers a page with what the phone and this Mac said, and an update with what the iPad said. */
function setup() {
  const asked: string[] = [];
  const ipc = createConversationIpc(async (path) => {
    asked.push(path);
    const body = path.startsWith("/v1/conversation/updates")
      ? { state: "current", events: [event("ipad")], calls: [] }
      : {
          leg: { sessionId: "mac" },
          events: [event("phone")],
          open: [event("tablet")],
          calls: [{ sessionId: "watch" }],
        };
    return { available: true as const, body };
  });
  return { ipc, asked };
}

test("the window reads pages and updates, and nothing else, through the main process", async () => {
  const { ipc, asked } = setup();

  for (const options of [
    undefined,
    { limit: 0 },
    { limit: 101 },
    { limit: 1.5 },
    { limit: "40" },
    { limit: 40, before: "" },
    { limit: 40, before: 3 },
  ])
    expect(await ipc.page(options)).toMatchObject({ available: false });
  for (const after of [undefined, "", 3])
    expect(await ipc.updates(after)).toMatchObject({ available: false });
  expect(asked).toEqual([]);

  await ipc.page({ limit: 40 });
  await ipc.page({ limit: 40, before: "1:2" });
  await ipc.updates("1:0&limit=9");
  expect(asked).toEqual([
    "/v1/conversation?limit=40",
    "/v1/conversation?limit=40&before=1%3A2",
    "/v1/conversation/updates?after=1%3A0%26limit%3D9",
  ]);
});

test("only a leg that the daemon has shown opens files and takes messages", async () => {
  const { ipc } = setup();
  const shown = () =>
    ["mac", "phone", "tablet", "watch", "ipad", "car", "own"].filter((id) => ipc.has(id));
  expect(shown()).toEqual([]);
  const goes = (message: object) => ipc.forward(message, "mac");
  const refused = { reason: expect.any(String) };
  for (const message of [seen("phone"), brief("phone"), answer("phone"), file("phone")])
    expect(goes(message)).toEqual(refused);

  await ipc.page({ limit: 40 });
  expect(shown()).toEqual(["mac", "phone", "tablet", "watch"]);
  await ipc.updates("1:0");
  expect(shown()).toEqual(["mac", "phone", "tablet", "watch", "ipad"]);
  ipc.received({ type: "conversation.event", event: event("car") });
  ipc.connected("own");
  expect(shown()).toHaveLength(7);

  expect(goes(answer("spare-phone"))).toEqual(refused);
  ipc.received({
    type: "conversation.cards",
    open: [{ sessionId: "spare-phone" } as ConversationCard],
    withheld: [{ sessionId: "secret", cardId: "bank", isConnected: true }],
    decided: [],
  });
  expect(ipc.has("spare-phone")).toBe(true);
  expect(ipc.has("secret")).toBe(false);
  // A question of a coding job, which only the inbox shows, can be of a leg that shows nothing else.
  ipc.received({
    type: "conversation.cards",
    open: [],
    inbox: [{ sessionId: "coding-leg" } as ConversationCard],
    withheld: [],
    decided: [],
  });
  expect(goes(answer("coding-leg"))).toEqual({ frame: answer("coding-leg") });
  const lookup = { ...answer("spare-phone"), lookup: true };
  for (const frame of [
    answer("spare-phone"),
    lookup,
    file("spare-phone"),
    seen("phone"),
    brief("phone"),
  ])
    expect(goes(frame)).toEqual({ frame });

  for (const wrong of [
    { type: "conversation.answer", command: { type: "ApprovalRespond" } },
    { ...file("phone"), index: -1 },
    // The connection to the own leg has its own way to say this.
    seen("mac"),
    seen("phone", -1),
    { ...brief("phone"), callId: "" },
  ])
    expect(goes(wrong)).toEqual(refused);
});

test("a position that is gone, or no answer, shows no leg", async () => {
  const gone: ConversationUpdates = { state: "reload" };
  const answers = [
    { available: true, body: gone },
    { available: false, reason: "control HTTP 503" },
  ];
  const ipc = createConversationIpc(async () => answers.shift()!);
  expect(await ipc.updates("1:0")).toEqual({ available: true, body: gone });
  expect(await ipc.page({ limit: 40 })).toEqual({ available: false, reason: "control HTTP 503" });
  expect(ipc.has("mac")).toBe(false);
});

test("the daemon hears what the owner has in front of them, and other messages go their own way", () => {
  const { ipc } = setup();
  const frame = { type: "conversation.attention" as const, here: true, cards: ["lamps"] };
  expect(ipc.forward(frame, "mac")).toEqual({ frame });
  expect(ipc.forward({ ...frame, here: "yes" }, "mac")).toEqual({ reason: expect.any(String) });
  for (const other of [undefined, null, {}, { type: "TaskSteer", sessionId: "mac" }])
    expect(ipc.forward(other, "mac")).toBeUndefined();
});

test("an answer that another device was faster with waits for no receipt", () => {
  for (const type of ["command", "conversation.decided"])
    expect(takenCommand({ type, commandId: "one" })).toBe("one");
  expect(takenCommand({ type: "error", commandId: "one" })).toBeUndefined();
  expect(takenCommand({ type: "command" })).toBeUndefined();
});
