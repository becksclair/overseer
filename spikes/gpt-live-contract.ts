/**
 * Contract probe for the GPT-Live API (`gpt-live-1.1`) over its primary WebSocket.
 *
 * Speaks scripted lines (macOS `say`) into a real Live session with client delegation and prints
 * every event with its time, so the behaviors Overseer depends on can be read off directly:
 * greeting from `session.input`, unconfigured transcripts, `session.delegation.created`, a second
 * utterance while a delegation is pending, and `session.commentary.append` being spoken.
 *
 * Usage: bun run spikes/gpt-live-contract.ts [--out <file.json>]   (needs OPENAI_API_KEY)
 */
import { readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const RATE = 24_000;
const FRAME_SAMPLES = RATE / 50; // 20 ms

async function speech(text: string): Promise<Int16Array> {
  const path = join(tmpdir(), `gpt-live-${crypto.randomUUID()}.wav`);
  const result = Bun.spawnSync([
    "say",
    "--file-format=WAVE",
    `--data-format=LEI16@${RATE}`,
    "-o",
    path,
    text,
  ]);
  if (!result.success) throw new Error("say failed");
  const bytes = await readFile(path);
  await rm(path, { force: true });
  // Skip RIFF chunks up to the sample data.
  let offset = 12;
  while (bytes.toString("latin1", offset, offset + 4) !== "data")
    offset += 8 + bytes.readUInt32LE(offset + 4);
  const length = bytes.readUInt32LE(offset + 4);
  return new Int16Array(
    bytes.buffer.slice(
      bytes.byteOffset + offset + 8,
      bytes.byteOffset + offset + 8 + (length & ~1),
    ),
  );
}

const apiKey = process.env.OPENAI_API_KEY;
if (!apiKey) throw new Error("OPENAI_API_KEY is required");
const modeIndex = process.argv.indexOf("--mode");
const mode = modeIndex >= 0 ? process.argv[modeIndex + 1] : "client";
if (mode !== "client" && mode !== "responses") throw new Error("--mode is client or responses");
const outIndex = process.argv.indexOf("--out");
const outPath = outIndex >= 0 ? process.argv[outIndex + 1] : undefined;

const startedAt = Date.now();
const log: Array<Record<string, unknown>> = [];
const note = (kind: string, detail: unknown) => {
  const at = Date.now() - startedAt;
  log.push({ at, kind, detail });
  console.log(
    `${String(at).padStart(6)}  ${kind}  ${typeof detail === "string" ? detail : JSON.stringify(detail)}`,
  );
};

const socket = new WebSocket("wss://api.openai.com/v1/live/sessions", {
  headers: { Authorization: `Bearer ${apiKey}` },
} as never);
const transcripts = { input: "", output: "" };
const delegations: string[] = [];
const calls: Array<{ delegationId: string; item: any }> = [];
let outputAudioEvents = 0;
let closed: (() => void) | undefined;
const done = new Promise<void>((resolve) => (closed = resolve));
const waiters: Array<{ test: (event: any) => boolean; resolve: (event: any) => void }> = [];
const next = (what: string, test: (event: any) => boolean, timeoutMs = 30_000) =>
  new Promise<any>((resolve) => {
    const timer = setTimeout(() => {
      note("timeout", what);
      resolve(undefined);
    }, timeoutMs);
    waiters.push({
      test,
      resolve: (event) => {
        clearTimeout(timer);
        resolve(event);
      },
    });
  });

socket.addEventListener("message", (message) => {
  const event = JSON.parse(String(message.data));
  for (const waiter of waiters.splice(0)) {
    if (waiter.test(event)) waiter.resolve(event);
    else waiters.push(waiter);
  }
  if (event.type === "session.output_audio.delta") {
    outputAudioEvents += 1;
    return;
  }
  if (
    event.type === "session.input_transcript.delta" ||
    event.type === "session.output_transcript.delta"
  ) {
    const side = event.type.includes("input") ? "input" : "output";
    transcripts[side] += event.delta;
    note(side === "input" ? "HEARD" : "SPOKE", event.delta);
    return;
  }
  if (event.type === "session.delegation.created") delegations.push(event.delegation?.id);
  if (event.type === "response.event") {
    const inner = event.event ?? {};
    // Text and argument streaming is noise here; keep lifecycle and finished items.
    if (String(inner.type).endsWith(".delta")) return;
    if (inner.type === "response.output_item.done")
      calls.push({ delegationId: event.delegation_id, item: inner.item });
    note(`response.event:${inner.type}`, {
      delegation_id: event.delegation_id,
      item: inner.item,
      response: inner.response?.id,
    });
    return;
  }
  if (event.type === "session.started" || event.type === "session.closed") {
    note(event.type, { ...event, session: undefined });
    return;
  }
  note(event.type, event);
});
socket.addEventListener("close", (event) => {
  note("socket.close", { code: event.code, reason: event.reason });
  closed?.();
});
socket.addEventListener("error", () => note("socket.error", ""));
await new Promise((resolve) => socket.addEventListener("open", resolve, { once: true }));

socket.send(
  JSON.stringify({
    type: "session.start",
    event_id: "evt_start",
    session: {
      model: "gpt-live-1.1",
      instructions: [
        "You are a warm, concise voice assistant for one user, Bex.",
        "# Delegation policy",
        "Backend tools: read files and git repositories on Bex's computer, run commands.",
        "Delegate to the backend when: the request needs her files, projects, or computer.",
        "Do not delegate when: small talk or general knowledge you can answer yourself.",
        "Never state a result of backend work before the backend reports it.",
        "If Bex adds to, changes, or cancels a request while backend work is pending, delegate again so the backend hears it. Do not answer the new part yourself.",
      ].join("\n"),
      audio: { format: { type: "audio/pcm", rate: RATE }, output: { voice: "marin" } },
      delegation:
        mode === "client"
          ? { type: "client", acknowledgement_delay_ms: 800 }
          : {
              type: "responses",
              acknowledgement_delay_ms: 800,
              responses: {
                model: "gpt-5.6-luna",
                reasoning: { effort: "low" },
                instructions:
                  "You route voice requests to an operator that works on Bex's computer. Call delegate_to_operator with a self-contained instruction for new work. While work is running, call steer_operator for additions or changes and cancel_operator_task when she cancels. Report tool results briefly and exactly; add nothing.",
                tool_choice: "auto",
                tools: [
                  {
                    type: "function",
                    name: "delegate_to_operator",
                    description: "Start work on Bex's computer. Returns when the work is done.",
                    parameters: {
                      type: "object",
                      properties: { instruction: { type: "string" } },
                      required: ["instruction"],
                      additionalProperties: false,
                    },
                  },
                  {
                    type: "function",
                    name: "steer_operator",
                    description: "Add to or change the work that is running.",
                    parameters: {
                      type: "object",
                      properties: { instruction: { type: "string" } },
                      required: ["instruction"],
                      additionalProperties: false,
                    },
                  },
                  {
                    type: "function",
                    name: "cancel_operator_task",
                    description: "Cancel the work that is running.",
                    parameters: { type: "object", properties: {}, additionalProperties: false },
                  },
                ],
              },
            },
      input: [
        {
          type: "message",
          role: "developer",
          content: [
            {
              type: "input_text",
              text: "The call just connected. Greet Bex warmly in a few words, then let her speak.",
            },
          ],
        },
      ],
    },
  }),
);
if (!(await next("session.started", (event) => event.type === "session.started")))
  throw new Error("Live session did not start");

// Microphone: a continuous real-time stream of faint noise, with queued speech mixed in.
const queue: Int16Array[] = [];
let position = 0;
let speaking: (() => void) | undefined;
const microphone = setInterval(() => {
  const frame = new Int16Array(FRAME_SAMPLES);
  for (let index = 0; index < FRAME_SAMPLES; index += 1) {
    const clip = queue[0];
    if (clip) {
      frame[index] = clip[position++]!;
      if (position >= clip.length) {
        queue.shift();
        position = 0;
        speaking?.();
      }
    } else frame[index] = Math.round((Math.random() * 2 - 1) * 30);
  }
  if (socket.readyState === WebSocket.OPEN)
    socket.send(
      JSON.stringify({
        type: "session.input_audio.append",
        audio: Buffer.from(frame.buffer).toString("base64"),
      }),
    );
}, 20);
const say = async (text: string) => {
  const clip = await speech(text);
  note("SAY", text);
  await new Promise<void>((resolve) => {
    speaking = resolve;
    queue.push(clip);
  });
  note("SAID", "");
};

/** Send a finished function call's output and let the backend continue. */
const answer = (callId: string, output: string) => {
  socket.send(
    JSON.stringify({
      type: "response.item.create",
      event_id: `evt_out_${callId}`,
      item: { type: "function_call_output", call_id: callId, output },
    }),
  );
  socket.send(JSON.stringify({ type: "response.create", event_id: `evt_go_${callId}` }));
};
const functionCalls = () => calls.filter((call) => call.item?.type === "function_call");

note("STEP", "1 greeting");
await Bun.sleep(5_000);

note("STEP", "2 request that needs the backend");
await say("Which git branch is the overseer project on right now?");
await Bun.sleep(6_000);

note("STEP", "3 follow-up while that work is pending");
await say("Also tell me the latest commit message.");
await Bun.sleep(8_000);

note("STEP", "4 report results");
if (mode === "client") {
  for (const [index, id] of delegations.entries())
    socket.send(
      JSON.stringify({
        type: "session.commentary.append",
        event_id: `evt_result_${index}`,
        delegation_id: id,
        content:
          index === 0
            ? "The overseer project is on the branch bex/t3-orchestrator."
            : "The latest commit message is: delete the Linux packaging.",
      }),
    );
} else {
  for (const call of functionCalls())
    answer(
      call.item.call_id,
      call.item.name === "delegate_to_operator"
        ? "Branch: bex/t3-orchestrator. Latest commit message: delete the Linux packaging."
        : "ok",
    );
}
await Bun.sleep(12_000);

note("STEP", "5 a long task, then cancel while it is pending");
const before = { delegations: delegations.length, calls: functionCalls().length };
await say("Count the lines of code in the overseer project.");
await Bun.sleep(6_000);
await say("Actually never mind, cancel that.");
await Bun.sleep(9_000);
note("AFTER-CANCEL", {
  newDelegations: delegations.slice(before.delegations),
  newCalls: functionCalls()
    .slice(before.calls)
    .map((call) => ({ name: call.item.name, arguments: call.item.arguments })),
});
if (mode === "responses") {
  for (const call of functionCalls().slice(before.calls))
    answer(call.item.call_id, call.item.name === "delegate_to_operator" ? "cancelled" : "ok");
  await Bun.sleep(6_000);
}

clearInterval(microphone);
socket.send(JSON.stringify({ type: "session.close", event_id: "evt_close" }));
await Promise.race([done, Bun.sleep(8_000)]);
note("SUMMARY", { transcripts, delegations, outputAudioEvents, calls: functionCalls().length });
if (outPath) await writeFile(outPath, `${JSON.stringify(log, null, 2)}\n`);
process.exit(0);
