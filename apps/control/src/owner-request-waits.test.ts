/** A request of the owner's on a call that has to wait. With the real gateway and daemon runtime. */
import { expect, test } from "bun:test";
import { OpenAiLiveGateway } from "@overseer/provider-openai";
import { until } from "@overseer/test-support";
import { useBrainDaemon } from "./brain-driver-daemon.ts";
import { task } from "./brain-driver-fixture.ts";
import { MAC, session, working } from "./chat-lane-fixture.ts";
import { waitsAgain, write } from "./typed-work-fixture.ts";

useBrainDaemon();

const WISH = "From now on ask for Tom.";
const WAITS = /^This was handed over \d+ seconds ago\. It is kept, and it has not started yet\. /u;
const RUNS = /^This was started \d+ seconds ago and there is no result yet\. /u;

test.each([
  ["other work", false],
  ["a card", true],
])("while it waits for %s, no reminder says that it has started", async (_what, isCard) => {
  const cues: string[] = [];
  let receive!: (data: string) => void;
  const push = (type: string, data: object) =>
    receive(JSON.stringify({ type, event_id: crypto.randomUUID(), ...data }));
  const gateway: OpenAiLiveGateway = new OpenAiLiveGateway({
    apiKey: "synthetic",
    onFunctionCall: (call) => all.runtime.handleOpenAiFunctionCall(call),
    onTurn: (turn) => all.runtime.recordVoiceTurn(turn),
    activeTask: (id) => all.runtime.activeTaskInstruction(id),
    activeWork: (id, callId) => all.runtime.activeWork(id, callId),
    openWork: (id) => all.runtime.openWork(id),
    classify: async ({ onLasting }) => {
      onLasting?.();
      return "delegate";
    },
    judgePromise: async () => false,
    judgeQuiet: async () => false,
    fetch: async () =>
      Response.json({ session: { id: "live" }, transport: { sdp: "v=0\r\nanswer" } }),
    socketFactory: async () => ({
      on(event, callback) {
        if (event === "open") queueMicrotask(callback);
        if (event === "message") receive = callback;
      },
      send(data) {
        const { type, content, event_id: client_event_id } = JSON.parse(String(data));
        if (!type.endsWith(".append")) return;
        if (type === "session.commentary.append") cues.push(String(content));
        queueMicrotask(() => push(`${type}ed`, { client_event_id, start_ms: 0 }));
      },
      close() {},
    }),
    timing: { userTurnGapMs: 1, workingNudgeMs: Array.from({ length: 1_000 }, () => 20) },
  });
  const all = await session({ openAiRealtime: gateway, isOn: false });
  const { work } = all;
  const desk = await all.owner();
  const letsGo = work.holdWorkers();
  work.follow([
    ...(isCard ? [write("See you at eight"), waitsAgain] : [working("Sitter")]),
    { says: "Done." },
    working("Tom"),
    { says: "Tom it is." },
  ]);
  desk.socket.send(task(MAC, desk.socket.epoch, "first", "Do it"));
  await until(() => all.helpers().length === 1);
  if (isCard) letsGo();
  const card = isCard && (await desk.card());

  await all.begin();
  push("session.input_transcript.delta", { delta: WISH, start_ms: 0, end_ms: 500 });
  push("session.delegation.created", { delegation: { id: "wish" } });
  // What says that it is kept, and why it waits, is no reminder. One can come before it.
  const waiting = () => cues.slice(1 + cues.findIndex((cue) => !RUNS.test(cue)));
  await until(() => cues.some((cue) => !RUNS.test(cue)) && waiting().length > 2);
  for (const cue of waiting()) expect(cue).toMatch(WAITS);
  const before = cues.length;

  if (card) (await all.owner()).approve(card);
  else letsGo();
  const ends = work.holdWorkers();
  await until(() => all.helpers().length === 2);
  await until(() => cues.slice(before).some((cue) => RUNS.test(cue)));
  ends();
  await until(() => cues.some((cue) => cue.includes("Tom it is.")));
});
