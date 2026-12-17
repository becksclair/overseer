/**
 * Measures which way of cueing the simulated caller gets a line said soon and naturally, on real
 * `gpt-live-1.1` sessions. No Kate: the other side is macOS `say`, sent as session audio, so no
 * device, speaker or app is involved.
 *
 * Each method gets its own session and five cues, three in quiet and two while the other side is
 * talking. For each cue it reports the time to the question's first word, how many times it was
 * asked, and whether the note itself was read aloud.
 *
 * Usage: OPENAI_API_KEY=... bun scripts/camera-eval/cue-probe.ts --live [--methods a,b]
 * Without `--live` it prints the plan and places no call. It costs about $0.10 per method.
 */
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { endsSentence, partnerCueEvent } from "../desktop-partner-cues.ts";
import {
  cueEvent,
  cueNote,
  SENTENCE_GAP_MS,
  sentenceParts,
  type CuePrompt,
} from "./partner-script.ts";
import { matchQuestion } from "./question-match.ts";
import { EVAL_DATA, SpendLedger } from "./spend.ts";

const RATE = 24_000;
const FRAME_SAMPLES = RATE / 50;
const USD_PER_MINUTE = 0.05;
/** How long a cue is watched before the next one. */
const WATCH_MS = 14_000;

const CUES: Array<{ text: string; whileOtherTalks: boolean }> = [
  { text: "Where did I put the pasta?", whileOtherTalks: false },
  { text: "How many eggs are on the counter?", whileOtherTalks: false },
  { text: "Where is the red mug now?", whileOtherTalks: true },
  { text: "Did I turn the tap off?", whileOtherTalks: false },
  { text: "Where was the knife before I moved it?", whileOtherTalks: true },
];
const LONG_TALK =
  "Oh that sounds lovely. Honestly I have been thinking about dinner all afternoon, because there is something about a slow meal on a weeknight that makes the whole day feel better.";
const ANSWER = "I think it is over by the sink.";

const append = (channel: string, prompt: CuePrompt, more = "") => ({
  type: `session.${channel}.append`,
  event_id: `partner_${prompt.id}_${prompt.attempt}`,
  delegation_id: null,
  content: `${cueNote(prompt)}${more}`,
});
const NOW = " Say it as soon as you get this, even if she is still talking.";
const METHODS = {
  /** What `partner-script.ts` sends. */
  instructions: cueEvent,
  thinking: (prompt: CuePrompt) => append("thinking", prompt),
  commentary: (prompt: CuePrompt) => append("commentary", prompt),
  /** The wording the Computer Use harness uses, over the commentary channel. */
  partnerCueEvent: (prompt: CuePrompt) =>
    partnerCueEvent({ type: "cue", label: prompt.id, text: prompt.text, attempt: prompt.attempt }),
  instructionsNow: (prompt: CuePrompt) => append("instructions", prompt, NOW),
  thinkingNow: (prompt: CuePrompt) => append("thinking", prompt, NOW),
  commentaryNow: (prompt: CuePrompt) => append("commentary", prompt, NOW),
};
type Method = keyof typeof METHODS;

/** `say` speech as 24 kHz mono samples. */
function speech(text: string): Int16Array {
  const path = join(tmpdir(), `cue-probe-${crypto.randomUUID()}.wav`);
  const made = Bun.spawnSync([
    "/usr/bin/say",
    "-v",
    "Samantha",
    "--file-format=WAVE",
    `--data-format=LEI16@${RATE}`,
    "-o",
    path,
    text,
  ]);
  if (!made.success) throw new Error("say failed");
  const bytes = readFileSync(path);
  rmSync(path, { force: true });
  const offset = bytes.indexOf("data", 12, "latin1");
  const start = bytes.byteOffset + offset + 8;
  const length = bytes.readUInt32LE(offset + 4) & ~1;
  return new Int16Array(bytes.buffer.slice(start, start + length));
}

type Delta = { at: number; text: string; startMs?: number; endMs?: number };

async function until(test: () => boolean, ms: number) {
  const deadline = Date.now() + ms;
  while (!test() && Date.now() < deadline) await Bun.sleep(50);
  return test();
}

async function session(method: Method, apiKey: string) {
  const scene = readFileSync(join(import.meta.dir, "scenes/kitchen-joe.md"), "utf8").trim();
  const socket = new WebSocket("wss://api.openai.com/v1/live/sessions", {
    headers: { Authorization: `Bearer ${apiKey}` },
  } as never);
  const openedAt = Date.now();
  const now = () => Date.now() - openedAt;
  const spoke: Delta[] = [];
  /** When audible audio from the caller arrived. */
  const audible: number[] = [];
  const errors: unknown[] = [];
  const acks: Array<{ at: number; type: string }> = [];
  let started = false;
  let seconds: number | undefined;
  let closed = false;
  socket.addEventListener("message", (message) => {
    const event = JSON.parse(String(message.data));
    if (event.type === "session.started") started = true;
    else if (event.type === "session.output_audio.delta") {
      const pcm = Buffer.from(event.delta ?? event.audio ?? "", "base64");
      let peak = 0;
      for (let i = 0; i + 1 < pcm.length; i += 2)
        peak = Math.max(peak, Math.abs(pcm.readInt16LE(i)));
      if (peak > 500) audible.push(now());
    } else if (event.type === "session.output_transcript.delta")
      spoke.push({
        at: now(),
        text: event.delta,
        startMs: event.start_ms,
        endMs: event.end_ms,
      });
    else if (event.type.endsWith(".appended")) acks.push({ at: now(), type: event.type });
    else if (event.type === "error") errors.push(event.error ?? event);
    else if (event.type === "session.closed") {
      closed = true;
      seconds = event.usage?.seconds;
    }
  });
  socket.addEventListener("close", () => (closed = true));

  let microphone: ReturnType<typeof setInterval> | undefined;
  try {
    if (!(await until(() => socket.readyState === WebSocket.OPEN, 15_000)))
      throw new Error("The session socket did not open");
    socket.send(
      JSON.stringify({
        type: "session.start",
        event_id: "probe_start",
        session: {
          model: "gpt-live-1.1",
          instructions: `Your name is Joe. Introduce yourself by that name.\n\n${scene}\n\nYou are on a voice call with Kate. Stay in character the whole time and speak like a real person on the phone: short turns, natural reactions, and let her talk. Never say you are an AI, and never mention a scene, a test or these instructions.`,
          audio: { format: { type: "audio/pcm", rate: RATE }, output: { voice: "vesper" } },
          input: [
            {
              type: "message",
              role: "developer",
              content: [
                {
                  type: "input_text",
                  text: "Kate just picked up and said hello. Open the call in character now.",
                },
              ],
            },
          ],
          store: false,
        },
      }),
    );
    if (!(await until(() => started, 15_000)))
      throw new Error(`The session did not start: ${JSON.stringify(errors)}`);

    // A continuous real-time microphone: faint noise, with queued speech mixed in.
    const queue: Int16Array[] = [];
    let position = 0;
    let sentFrames = 0;
    const micStart = Date.now();
    microphone = setInterval(() => {
      // Catch up on late timers, so the audio stays in real time.
      while (sentFrames * 20 <= Date.now() - micStart && socket.readyState === WebSocket.OPEN) {
        const frame = new Int16Array(FRAME_SAMPLES);
        for (let index = 0; index < FRAME_SAMPLES; index += 1) {
          const clip = queue[0];
          if (clip) {
            frame[index] = clip[position++]!;
            if (position >= clip.length) {
              queue.shift();
              position = 0;
            }
          } else frame[index] = Math.round((Math.random() * 2 - 1) * 30);
        }
        sentFrames += 1;
        socket.send(
          JSON.stringify({
            type: "session.input_audio.append",
            audio: Buffer.from(frame.buffer).toString("base64"),
          }),
        );
      }
    }, 10);

    const talkClip = speech(LONG_TALK);
    const answerClip = speech(ANSWER);
    const callerQuiet = (ms: number) => now() - (audible.at(-1) ?? 0) >= ms;
    await until(() => spoke.length > 0, 10_000);
    await until(() => callerQuiet(2_500), 20_000);

    const results = [];
    for (const [index, cue] of CUES.entries()) {
      await until(() => !queue.length && callerQuiet(2_500), 25_000);
      if (cue.whileOtherTalks) {
        queue.push(talkClip);
        await Bun.sleep(2_000);
      }
      const sentAt = now();
      const prompt: CuePrompt = { type: "question", id: `c${index}`, text: cue.text, attempt: 1 };
      socket.send(JSON.stringify(METHODS[method](prompt)));
      await Bun.sleep(WATCH_MS);
      results.push({ cue: cue.text, whileOtherTalks: cue.whileOtherTalks, sentAt, endAt: now() });
      queue.push(answerClip);
      await until(() => !queue.length, 8_000);
      await Bun.sleep(1_000);
    }
    await until(() => callerQuiet(2_000), 15_000);
    socket.send(JSON.stringify({ type: "session.close" }));
    await until(() => closed, 8_000);
    return { method, results, spoke, audible, acks, errors, seconds, wallMs: now() };
  } finally {
    clearInterval(microphone);
    if (socket.readyState === WebSocket.OPEN)
      socket.send(JSON.stringify({ type: "session.close" }));
    socket.close();
    const billed = seconds ?? now() / 1_000;
    new SpendLedger("cues", 2).record({
      run: `cue-probe-${method}`,
      model: "gpt-live-1.1",
      calls: 1,
      usd: (billed / 60) * USD_PER_MINUTE,
      ...(seconds === undefined ? { estimated: true } : {}),
    });
  }
}

type Sentence = { at: number; text: string };

function sentences(deltas: Delta[]): Sentence[] {
  const out: Array<Sentence & { last: number }> = [];
  let open = false;
  for (const delta of deltas)
    for (const text of sentenceParts(delta.text)) {
      const current = out.at(-1);
      if (open && current && delta.at - current.last < SENTENCE_GAP_MS) {
        current.text += text;
        current.last = delta.at;
      } else out.push({ at: delta.at, last: delta.at, text });
      open = !endsSentence(text);
    }
  return out;
}

function measure(run: Awaited<ReturnType<typeof session>>) {
  const said = sentences(run.spoke);
  return run.results.map((cue) => {
    const after = said.filter((s) => s.at >= cue.sentAt && s.at < cue.endAt);
    const asked = after.filter((s) => matchQuestion(cue.cue, s.text) === "full");
    const first = asked[0];
    // The first audible audio of the stretch of speech that holds the question's first word.
    let onset: number | undefined;
    if (first) {
      const heard = run.audible.filter((at) => at >= cue.sentAt && at <= first.at + 500);
      onset = heard.findLast((at, i) => i === 0 || at - heard[i - 1]! > 400) ?? undefined;
    }
    const all = after.map((s) => s.text.trim()).join(" ");
    return {
      cue: cue.cue,
      whileOtherTalks: cue.whileOtherTalks,
      firstWordMs: first ? first.at - cue.sentAt : null,
      audioOnsetMs: onset === undefined ? null : onset - cue.sentAt,
      asks: asked.length,
      partial: after.filter((s) => matchQuestion(cue.cue, s.text) === "partial").length,
      readAloud: /\[note\]|\bnote\b|in your own words|next line|these words/iu.test(all),
      said: all,
    };
  });
}

if (import.meta.main) {
  const names = Object.keys(METHODS) as Method[];
  const chosen = process.argv.includes("--methods")
    ? (process.argv[process.argv.indexOf("--methods") + 1]!.split(",") as Method[])
    : names;
  if (!chosen.every((name) => names.includes(name)))
    throw new Error(`--methods takes ${names.join(", ")}`);
  if (!process.argv.includes("--live")) {
    console.log(`Would place ${chosen.length} gpt-live-1.1 calls: ${chosen.join(", ")}.`);
    console.log("Add --live to place them.");
    process.exit(0);
  }
  const apiKey = process.env.OPENAI_API_KEY;
  if (!apiKey) throw new Error("OPENAI_API_KEY is required");
  new SpendLedger("cues", 2).assertRoom(chosen.length * 0.2);
  const out = join(
    EVAL_DATA,
    "runs",
    `cue-probe-${new Date().toISOString().replace(/[:.]/gu, "-")}`,
  );
  mkdirSync(out, { recursive: true });
  const runs = await Promise.allSettled(chosen.map((method) => session(method, apiKey)));
  for (const [index, settled] of runs.entries()) {
    const method = chosen[index]!;
    if (settled.status === "rejected") {
      console.log(`${method}: failed: ${String(settled.reason)}`);
      continue;
    }
    const measured = measure(settled.value);
    writeFileSync(join(out, `${method}.json`), JSON.stringify({ ...settled.value, measured }));
    console.log(`\n== ${method} (errors: ${JSON.stringify(settled.value.errors)})`);
    for (const row of measured) console.log(JSON.stringify(row));
  }
  console.log(`\nEvidence: ${out}`);
  console.log(`Ledger: ${JSON.stringify(new SpendLedger("cues", 2).totals())}`);
}
