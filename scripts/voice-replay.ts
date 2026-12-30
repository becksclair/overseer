/**
 * Runs the check of spoken codes again on calls that were already paid for.
 *
 *   bun run voice:replay <run folder> [<run folder> ...]
 *
 * Use it after a change to the check itself (`code-ear.ts`), instead of calling again. It cuts what
 * she said out of the recording as the daemon does during a call, listens to every code with the
 * current check and keeps the clips. That costs a fraction of a cent for each code.
 *
 * Other checks have a replay of their own: `phone-price-eval.ts --report`, `phone-voice-eval.ts
 * --rescore`, `voice-web-eval.ts --report` and `live-awareness-eval.ts --recheck`. A change to what
 * she says, or when, cannot be replayed. Exit code 1 means that the check found a slip.
 */
import { mkdir, readFile } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { resolveCallLanguage, type CallLanguage } from "../packages/protocol/src/index.ts";
import {
  codesIn,
  createCodeEar,
  EAR_SAMPLE_RATE_HZ as RATE,
  wav,
} from "../packages/provider-openai/src/code-ear.ts";
import { createCodeJudge } from "../packages/provider-openai/src/intent.ts";
import { projectOpenAiKey } from "./project-env.ts";
import { paidExtras } from "./voice-selftest.ts";
import { noteCall } from "./voice-spend.ts";
import type { VoiceEvent } from "./voice-transcript.ts";

const BYTES_PER_MS = (RATE * 2) / 1_000;
/** As in the daemon: a pause this long ends what she is saying, and a clip starts a little early. */
const PAUSE_MS = 600;
const MARGIN_MS = 400;
const FRAME_MS = 20;
const SILENT_RMS = 64;
const AT_ONCE = 6;

type Word = VoiceEvent & { startMs?: number; endMs?: number };
export type Utterance = { said: string; fromMs: number; toMs: number };

/** The assistant's side of a call recording, which has her on the right. */
export function assistantChannel(file: Buffer): Buffer {
  const data = file.indexOf("data", 12, "latin1") + 8;
  if (file.toString("latin1", 0, 4) !== "RIFF" || data < 8) throw new Error("Not a WAV recording");
  if (file.readUInt16LE(22) !== 2 || file.readUInt32LE(24) !== RATE || file.readUInt16LE(34) !== 16)
    throw new Error("The recording does not have both sides in 24 kHz PCM16");
  const mono = Buffer.alloc(Math.floor((file.length - data) / 4) * 2);
  for (let at = 0; at < mono.length; at += 2)
    file.copy(mono, at, data + at * 2 + 2, data + at * 2 + 4);
  return mono;
}

/** Where she is silent for long enough to have finished, as [start, end] in milliseconds. */
export function pausesIn(pcm: Buffer): [number, number][] {
  const frame = FRAME_MS * BYTES_PER_MS;
  const pauses: [number, number][] = [];
  let since: number | undefined;
  const end = (at: number) => {
    if (since !== undefined && at - since >= PAUSE_MS) pauses.push([since, at]);
    since = undefined;
  };
  for (let index = 0; (index + 1) * frame <= pcm.length; index += 1) {
    let sum = 0;
    for (let at = index * frame; at < (index + 1) * frame; at += 2) sum += pcm.readInt16LE(at) ** 2;
    if (Math.sqrt(sum / (frame / 2)) < SILENT_RMS) since ??= index * FRAME_MS;
    else end(index * FRAME_MS);
  }
  end(pcm.length / BYTES_PER_MS);
  return pauses;
}

/** What she said between one pause and the next, with where to find it in the recording. */
export function utterances(
  words: readonly Word[],
  pauses: readonly [number, number][],
): Utterance[] {
  const out: Utterance[] = [];
  let open: { said: string; startMs: number; lastMs: number } | undefined;
  let cutMs = 0;
  const close = (pause?: [number, number]) => {
    if (!open) return;
    const toMs = pause?.[1] ?? open.lastMs + PAUSE_MS;
    out.push({ said: open.said, fromMs: Math.max(cutMs, open.startMs - MARGIN_MS), toMs });
    // Her next word may already have begun, so the silence belongs to what comes next.
    cutMs = pause?.[0] ?? cutMs;
    open = undefined;
  };
  for (const { startMs, endMs, transcript } of words) {
    if (startMs === undefined || endMs === undefined || !transcript) continue;
    const pause =
      open &&
      pauses.find(
        ([from, to]) =>
          to > open!.lastMs && from < startMs && to <= startMs + MARGIN_MS && from >= open!.startMs,
      );
    if (pause) close(pause);
    open ??= { said: "", startMs, lastMs: endMs };
    open.said += transcript;
    open.lastMs = Math.max(open.lastMs, endMs);
  }
  close(pauses.find(([, to]) => open && to > open.lastMs));
  return out;
}

export async function replay(folder: string, out: string, apiKey: string) {
  const report = JSON.parse(await readFile(join(folder, "report.json"), "utf8")) as {
    voiceEvents?: Word[];
    persona?: { language?: CallLanguage };
  };
  const recordings = [...new Bun.Glob("desktop-*.wav").scanSync(folder)];
  if (recordings.length !== 1)
    throw new Error(`${folder} has ${recordings.length} recordings of one session, not 1`);
  const words = (report.voiceEvents ?? []).filter(
    ({ type }) => type === "session.output_transcript.delta",
  );
  // Words that cannot be found in the recording are not checked, which must not pass for clean.
  if (
    !words.some(({ transcript }) => transcript) ||
    words.some(
      ({ transcript, startMs, endMs }) =>
        transcript && (startMs === undefined || endMs === undefined),
    )
  )
    throw new Error(`${folder} does not say when each of her words was said, so call again`);
  const language = resolveCallLanguage(report.persona?.language);
  const pcm = assistantChannel(await readFile(join(folder, recordings[0]!)));
  const spoken = utterances(words, pausesIn(pcm)).filter(({ said }) => codesIn(said).length);

  const extras = paidExtras();
  const note = noteCall({ line: "rehearsal", usd: 0 });
  const errors: unknown[] = [];
  const ear = createCodeEar({
    apiKey,
    onUsage: extras.add,
    timeoutMs: 20_000,
    isCode: createCodeJudge({
      apiKey,
      onUsage: extras.add,
      timeoutMs: 20_000,
      onError: (error) => void errors.push(error),
    }),
  });
  await mkdir(out, { recursive: true });
  const slips: string[] = [];
  const listen = async ({ said, fromMs, toMs }: Utterance, index: number) => {
    const clip = pcm.subarray(Math.round(fromMs) * BYTES_PER_MS, Math.round(toMs) * BYTES_PER_MS);
    const path = join(out, `${index + 1}.wav`);
    await Bun.write(path, wav(clip));
    const slip = await ear({ pcm: clip, said, language, allowed: () => true });
    if (slip)
      slips.push(
        `SLIP ${(fromMs / 1_000).toFixed(1)} s  ${slip.code}\n  she meant  ${said.trim()}\n  came out   ${slip.heard}\n  ${path}`,
      );
  };
  try {
    for (let from = 0; from < spoken.length; from += AT_ONCE)
      await Promise.all(
        spoken.slice(from, from + AT_ONCE).map((part, index) => listen(part, from + index)),
      );
  } finally {
    note.soFar({ usd: 0, seconds: 0, ...extras.spent });
  }
  // A judge that failed keeps quiet, which must not pass for a clean call.
  if (errors.length) throw errors[0];
  note.settle({ usd: 0, seconds: 0, ...extras.spent });

  console.log(
    [
      ...slips,
      `${basename(folder)}: ${slips.length} slips in ${spoken.length} readings, $${extras.spent.openaiUsd.toFixed(4)}. Clips: ${out}`,
    ].join("\n"),
  );
  return slips.length;
}

if (import.meta.main) {
  const folders = process.argv.slice(2);
  if (!folders.length || folders.some((folder) => folder.startsWith("--")))
    throw new Error("Usage: bun run voice:replay <run folder> [<run folder> ...]");
  const apiKey = projectOpenAiKey();
  if (!apiKey) throw new Error("OPENAI_API_KEY is needed");
  const root = resolve(
    import.meta.dir,
    "../.overseer/voice-replay",
    new Date().toISOString().replace(/[:.]/gu, "-"),
  );
  let slips = 0;
  for (const folder of folders)
    slips += await replay(resolve(folder), join(root, basename(resolve(folder))), apiKey);
  process.exit(slips ? 1 : 0);
}
