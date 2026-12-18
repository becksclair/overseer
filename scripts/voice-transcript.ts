/**
 * Prints a voice self-test run as a conversation: who said what and when, with the call's control
 * events (hand-offs, results, silent notes, standing instructions) in between, followed by her
 * response delays, the register verdicts from the daemon log, and where the recordings are.
 *
 * A run with a partner keeps no `turns[]`, so this is how a partner scene is read. Times are when
 * the transcript pieces arrived, which trails the speech; for silences, use the response delays or
 * the recording.
 *
 * Usage: bun run voice:transcript [<run folder>]   (default: the latest run)
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

export interface VoiceEvent {
  at: number;
  type: string;
  transcript?: string;
}

export interface Line {
  /** Milliseconds since the first event of the call. */
  at: number;
  who: string;
  text: string;
}

export interface Speakers {
  assistant: string;
  caller: string;
}

export const DEFAULT_SPEAKERS: Speakers = { assistant: "Kate", caller: "Caller" };

const MARKERS: Record<string, string> = {
  // The request can still be held back as not work; `TaskAccepted` in `events[]` confirms it.
  "session.delegation.created": "she asks to hand work to the operator",
  "session.commentary.appended": "a result or update is given to her to say",
  "session.thinking.appended": "a silent note is given to her",
  "session.instructions.appended": "a standing instruction (background facts or a register switch)",
};

/**
 * A gap in one speaker's words longer than this starts a new line. The run records only when each
 * piece arrived, not where an utterance ends, so a reply she starts within this gap of her last
 * words joins that line even if the caller spoke in between; check a fast exchange against the
 * recording. Closing a line whenever the other side speaks would cut her lines at every
 * backchannel instead.
 */
export const PAUSE_MS = 2_500;

/**
 * Joins transcript pieces into lines per speaker, in the order they started. A control event
 * closes every open line, so words said after it are printed after it.
 */
export function conversation(
  events: readonly VoiceEvent[],
  speakers: Partial<Speakers> = {},
): Line[] {
  const labels = { ...DEFAULT_SPEAKERS, ...speakers };
  // Her side, and the other side as she heard it (her own transcription of the tester or the
  // scripted voice, which can mishear a name; the tester's words are `partner.*` events).
  const eventSpeakers: Record<string, string> = {
    "session.output_transcript.delta": labels.assistant,
    "session.input_transcript.delta": labels.caller,
  };
  const lines: Line[] = [];
  const open = new Map<string, { line: Line; last: number }>();
  for (const event of events) {
    const who = eventSpeakers[event.type];
    if (who && event.transcript !== undefined) {
      const current = open.get(who);
      if (current && event.at - current.last <= PAUSE_MS) {
        current.line.text += event.transcript;
        current.last = event.at;
      } else {
        const line = { at: event.at, who, text: event.transcript };
        lines.push(line);
        open.set(who, { line, last: event.at });
      }
      continue;
    }
    const marker = MARKERS[event.type];
    if (marker) {
      lines.push({ at: event.at, who: "--", text: marker });
      open.clear();
    }
  }
  for (const line of lines) line.text = line.text.replaceAll(/\s+/gu, " ").trim();
  return lines.filter((line) => line.text).toSorted((a, b) => a.at - b.at);
}

export function format(lines: readonly Line[]): string {
  const width = Math.max(6, ...lines.map((line) => line.who.length));
  return lines
    .map(
      (line) =>
        `${(line.at / 1_000).toFixed(1).padStart(6)}s  ${line.who.padEnd(width)}  ${line.text}`,
    )
    .join("\n");
}

function latestRun(root: string): string {
  if (!existsSync(root)) fail(`No voice self-test runs in ${root}`);
  const runs = readdirSync(root)
    .filter((name) => existsSync(join(root, name, "report.json")))
    .toSorted();
  const latest = runs.at(-1);
  if (!latest) fail(`No voice self-test runs in ${root}`);
  return join(root, latest);
}

function fail(message: string): never {
  console.error(message);
  process.exit(1);
}

if (import.meta.main) {
  const dir = process.argv[2] ?? latestRun(join(import.meta.dir, "../.overseer/voice-selftest"));
  const path = join(dir, "report.json");
  if (!existsSync(path)) fail(`No report.json in ${dir}`);
  const report = JSON.parse(readFileSync(path, "utf8")) as {
    voiceEvents?: VoiceEvent[];
    persona?: { displayName?: string };
    partner?: { name?: string };
    recording?: string;
    recordingTight?: string;
    recordingError?: string;
    recordingAnalysis?: { responseDelaysMs?: number[] };
    pageErrors?: string[];
    lastSnapshot?: { errors?: string[] };
    ledgerError?: string;
    error?: string;
  };
  const assistant = report.persona?.displayName?.trim() || DEFAULT_SPEAKERS.assistant;
  const caller = report.partner?.name?.trim() || DEFAULT_SPEAKERS.caller;
  console.log(`Run: ${dir}`);
  console.log(`${caller} lines are what she heard; times are when the words arrived.\n`);
  console.log(format(conversation(report.voiceEvents ?? [], { assistant, caller })));
  const delays = report.recordingAnalysis?.responseDelaysMs ?? [];
  if (delays.length)
    console.log(
      `\nFrom the recording, she started speaking ${delays.map((ms) => `${(ms / 1_000).toFixed(1)} s`).join(", ")} after the caller stopped, for each stretch of caller speech she answered (longest ${(Math.max(...delays) / 1_000).toFixed(1)} s).`,
    );
  const log = join(dir, "daemon.log");
  const registers = existsSync(log)
    ? readFileSync(log, "utf8")
        .split("\n")
        .filter((line) => line.startsWith("Register after"))
    : [];
  if (registers.length)
    console.log(
      `\nRegister verdicts (in caller-turn order, without times):\n${registers.join("\n")}`,
    );
  for (const recording of [report.recording, report.recordingTight])
    if (recording) console.log(`\nRecording: ${recording}`);
  if (report.recordingError) console.log(`\nNo recording: ${report.recordingError}`);
  // A failed call keeps its page errors in its last snapshot.
  const pageErrors = report.pageErrors ?? report.lastSnapshot?.errors ?? [];
  if (pageErrors.length) console.log(`\nPage errors:\n${pageErrors.join("\n")}`);
  if (report.ledgerError) console.log(`\nNo ledger events (events[]): ${report.ledgerError}`);
  if (report.error) console.log(`\nThe run failed: ${report.error}`);
}
