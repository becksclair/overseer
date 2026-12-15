/**
 * The parts of the packaged desktop voice run (voice-desktop-harness.ts) that need no app and no
 * call: its options and guest check, the fixture manifest, spoken cues, outcome checks, aligning the
 * recording to the clock, and reducing what is kept to what is safe to keep.
 */
import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { isAbsolute } from "node:path";
import type { analyzeRecording } from "./voice-selftest.ts";
import { PAUSE_MS, type VoiceEvent } from "./voice-transcript.ts";

type Recording = ReturnType<typeof analyzeRecording>;

/** The longest call a run may hold, whatever it is asked for. */
export const MAX_CALL_SECONDS = 1_200;

export function parseOptions(argv: string[]) {
  const values = new Map<string, string>();
  const known = new Set([
    "--app",
    "--partner",
    "--partner-name",
    "--partner-voice",
    "--fixture",
    "--keys",
    "--evidence",
    "--sky-cua-client",
    "--max-s",
  ]);
  let live = false;
  for (let index = 0; index < argv.length; index += 1) {
    const name = argv[index]!;
    if (name === "--live") {
      live = true;
      continue;
    }
    const value = argv[++index];
    // Never repeat the argument: a key pasted in the wrong place would reach the log.
    if (!known.has(name)) throw new Error("Unknown option");
    if (!value || value.startsWith("--")) throw new Error(`${name} needs a value`);
    values.set(name, value);
  }
  const path = (name: string) => {
    const value = values.get(name);
    if (!value || !isAbsolute(value)) throw new Error(`${name} needs an absolute path`);
    return value;
  };
  const maxSeconds = Number(values.get("--max-s") ?? 720);
  if (!Number.isFinite(maxSeconds) || maxSeconds < 60 || maxSeconds > MAX_CALL_SECONDS)
    throw new Error(`--max-s must be between 60 and ${MAX_CALL_SECONDS}`);
  const keys = values.get("--keys");
  if (keys !== "-") path("--keys");
  return {
    live,
    app: path("--app"),
    scene: path("--partner"),
    partnerName: values.get("--partner-name") ?? "Joe",
    partnerVoice: values.get("--partner-voice") ?? "vesper",
    fixture: path("--fixture"),
    keys: keys!,
    evidence: path("--evidence"),
    skyCuaClient: values.has("--sky-cua-client") ? path("--sky-cua-client") : undefined,
    maxSeconds,
  };
}

/** The operator drives a real desktop with no prompts, so this runs only in a Sky Box guest. */
export function assertGuest(
  env: Record<string, string | undefined>,
  machine: { platform: string; model: string; virtual: string },
): void {
  if (env.SKY_BOX !== "1" || !env.SKY_BOX_RUN_ID)
    throw new Error("This run needs a Sky Box guest (SKY_BOX and SKY_BOX_RUN_ID are not set)");
  if (
    machine.platform !== "darwin" ||
    !machine.model.startsWith("VirtualMac") ||
    machine.virtual !== "1"
  )
    throw new Error("This run needs a virtual Mac; this machine is not one");
}

export type Keys = { openai: string; fireworks: string };

export function parseKeys(text: string): Keys {
  let value: Partial<Keys> | null;
  try {
    value = JSON.parse(text) as Partial<Keys> | null;
  } catch {
    // The parser's own message quotes its input.
    throw new Error("The keys are not valid JSON");
  }
  if (
    typeof value?.openai !== "string" ||
    !/^\S{8,}$/u.test(value.openai) ||
    typeof value.fireworks !== "string" ||
    !/^fw_\S{5,}$/u.test(value.fireworks)
  )
    throw new Error('The keys must be {"openai": "...", "fireworks": "fw_..."}');
  return { openai: value.openai, fireworks: value.fireworks };
}

/**
 * What this run reads of the manifest `desktop-fixture.ts setup` writes. That script's scorer gives
 * the verdict on the result; these checks date each outcome and catch a call that only sounded done.
 */
export type Fixture = {
  /** Spoken names that fill `{{placeholders}}` in the scene. */
  scene: Record<string, string>;
  moved: Array<{ from: string; to: string }>;
  created: Array<{
    path: string;
    type: "png" | "svg" | "excalidraw";
    contains: string[];
    /** Checked when it is there, but the run passes without it. */
    optional: boolean;
  }>;
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const absolute = (path: unknown): path is string => typeof path === "string" && isAbsolute(path);

export function parseFixture(text: string): Fixture {
  const value: unknown = JSON.parse(text);
  if (
    !isRecord(value) ||
    !isRecord(value.scene) ||
    !Object.values(value.scene).every((words) => typeof words === "string" && words.trim())
  )
    throw new Error("The fixture needs `scene`: spoken text for each placeholder");
  if (
    !Array.isArray(value.moved) ||
    !value.moved.every((item) => isRecord(item) && absolute(item.from) && absolute(item.to))
  )
    throw new Error("The fixture needs `moved`: [{ from, to }] with absolute paths");
  if (
    !Array.isArray(value.created) ||
    !value.created.every(
      (item) =>
        isRecord(item) &&
        absolute(item.path) &&
        ["png", "svg", "excalidraw"].includes(String(item.type)) &&
        (item.optional === undefined || typeof item.optional === "boolean") &&
        (item.contains === undefined ||
          (Array.isArray(item.contains) &&
            item.contains.every((label) => typeof label === "string"))),
    )
  )
    throw new Error(
      "The fixture needs `created`: [{ path, type, contains?, optional? }] with absolute paths",
    );
  if (value.moved.length + value.created.length === 0)
    throw new Error("The fixture names no outcome to check");
  return {
    scene: value.scene as Fixture["scene"],
    moved: value.moved.map(({ from, to }) => ({ from, to })),
    created: value.created.map(({ path, type, contains, optional }) => ({
      path,
      type,
      contains: contains ?? [],
      optional: optional ?? false,
    })),
  };
}

/** What the partner says to mark each step, in order. The scene has to ask for these words. */
export const CUES = {
  on: "turning computer use on",
  off: "turning computer use off",
  end: "bye for now",
} as const;

const words = (text: string) =>
  text
    .toLowerCase()
    .replaceAll(/[^\p{L}\p{N}]+/gu, " ")
    .trim();

export function fillScene(scene: string, spoken: Fixture["scene"]): string {
  const filled = scene.replaceAll(/\{\{(\w+)\}\}/gu, (_, name: string) => {
    if (!Object.hasOwn(spoken, name)) throw new Error(`The fixture has no scene.${name}`);
    return spoken[name]!;
  });
  for (const cue of Object.values(CUES))
    if (!words(filled).includes(cue)) throw new Error(`The scene never asks for "${cue}"`);
  return filled;
}

/** Waits for each cue in turn, so one said out of order or repeated is not taken for a later one. */
export function cueListener() {
  let heard = "";
  let from = 0;
  return {
    hear(text: string) {
      heard += text;
    },
    said(cue: string): boolean {
      // Padded so a cue matches whole words, and positions survive text appended later.
      const at = ` ${words(heard)} `.indexOf(` ${cue} `, from);
      if (at < 0) return false;
      from = at + cue.length + 1;
      return true;
    },
  };
}

const hash = (path: string) => createHash("sha256").update(readFileSync(path)).digest("hex");

/** A file that is being written, or cannot be read, is not a result yet. */
const settled = (check: () => boolean) => () => {
  try {
    return check();
  } catch {
    return false;
  }
};

/** Checks what the operator really did to the files, independently of what anyone said. */
export function outcomeChecks(fixture: Fixture) {
  for (const { from, to } of fixture.moved) {
    if (!existsSync(from)) throw new Error("A fixture file to move is missing");
    if (existsSync(to)) throw new Error("A fixture file was already moved; stage a fresh fixture");
  }
  if (fixture.created.some(({ path }) => existsSync(path)))
    throw new Error("A fixture export already exists; stage a fresh fixture");
  return [
    ...fixture.moved.map(({ from, to }, index) => {
      const before = hash(from);
      return {
        name: `moved.${index}`,
        optional: false,
        check: settled(() => !existsSync(from) && hash(to) === before),
      };
    }),
    ...fixture.created.map(({ path, type, contains, optional }, index) => ({
      name: `created.${index}`,
      optional,
      check: settled(() => isExport(readFileSync(path), type, contains)),
    })),
  ];
}

function isExport(
  bytes: Buffer,
  type: Fixture["created"][number]["type"],
  contains: string[],
): boolean {
  // A PNG still being written has its header but not its end marker. Its labels are pixels, which
  // the fixture's scorer judges.
  if (type === "png")
    return (
      bytes.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex")) &&
      bytes.subarray(-8, -4).toString("latin1") === "IEND"
    );
  const text = bytes.toString("utf8");
  if (!contains.every((label) => text.includes(label))) return false;
  if (type === "svg") return /<svg[\s>]/u.test(text) && text.trimEnd().endsWith("</svg>");
  const drawing = JSON.parse(text) as { type?: unknown; elements?: unknown };
  return (
    drawing.type === "excalidraw" &&
    Array.isArray(drawing.elements) &&
    drawing.elements.some((element) => isRecord(element) && element.isDeleted !== true)
  );
}

/** How loud each side of the call was at a moment, sampled in the app page. */
export type Level = { at: number; caller: number; assistant: number };

const STEP_MS = 50;
const SEARCH_MS = 30_000;

/** Speech in fixed steps as +1 or -1, with pauses under 400 ms filled as `analyzeRecording` does. */
function steps(spans: Array<[number, number]>, count: number): Int8Array {
  const grid = new Int8Array(count).fill(-1);
  for (const [start, end] of spans)
    grid.fill(1, Math.max(0, Math.round(start / STEP_MS)), Math.max(0, Math.round(end / STEP_MS)));
  return grid;
}

function spokenSpans(levels: readonly Level[], side: "caller" | "assistant", origin: number) {
  const spans: Array<[number, number]> = [];
  for (const level of levels) {
    if (level[side] < 0.01) continue; // the recording's threshold, about -40 dBFS
    const at = level.at - origin;
    const last = spans.at(-1);
    if (last && at - last[1] < 400) last[1] = at + STEP_MS;
    else spans.push([at, at + STEP_MS]);
  }
  return spans.filter(([start, end]) => end - start >= 120);
}

/**
 * Finds when the recording started, in epoch milliseconds, by sliding its speech over the speech
 * the page heard with known times. Undefined when the two do not clearly match: too little speech,
 * two equally good places, or a recording that does not run in real time throughout.
 */
export function alignRecording(
  levels: readonly Level[],
  recording: Pick<Recording, "durationMs" | "user" | "assistant">,
): { audioStartMs: number; score: number } | undefined {
  const origin = levels[0]?.at;
  if (origin === undefined || recording.durationMs < 2_000) return undefined;
  const length = Math.ceil((levels.at(-1)!.at - origin) / STEP_MS) + 1;
  const count = Math.ceil(recording.durationMs / STEP_MS);
  const sides = (["caller", "assistant"] as const).map((side) => ({
    heard: steps(spokenSpans(levels, side, origin), length),
    recorded: steps(
      (side === "caller" ? recording.user : recording.assistant).map((span) => [
        span.startMs,
        span.endMs,
      ]),
      count,
    ),
  }));
  const reach = SEARCH_MS / STEP_MS;
  /** The best place for recorded steps `from` to `to`, by correlation over both sides. */
  const fit = (from: number, to: number) => {
    const scores: number[] = [];
    for (let lag = -reach; lag <= reach; lag += 1) {
      const start = Math.max(from, -lag);
      const end = Math.min(to, length - lag);
      let score = 0;
      // Less than half overlapping proves nothing.
      if ((end - start) * 2 >= to - from)
        for (const { heard, recorded } of sides) {
          let [both, left, right] = [0, 0, 0];
          for (let index = start; index < end; index += 1) {
            const a = recorded[index]!;
            const b = heard[index + lag]!;
            both += a * b;
            left += a;
            right += b;
          }
          const size = end - start;
          const spread = Math.sqrt((size - left ** 2 / size) * (size - right ** 2 / size));
          if (spread > 0) score += (both - (left * right) / size) / spread / 2;
        }
      scores.push(score);
    }
    const best = scores.reduce((top, score, index) => (score > scores[top]! ? index : top), 0);
    const rival = Math.max(...scores.filter((_, index) => Math.abs(index - best) > 20));
    return { lag: best - reach, score: scores[best]!, rival };
  };
  const whole = fit(0, count);
  if (whole.score < 0.7 || whole.score - whole.rival < 0.1) return undefined;
  const middle = Math.floor(count / 2);
  for (const half of [fit(0, middle), fit(middle, count)])
    // A half with little speech can land anywhere, so only a confident one can object.
    if (half.score >= 0.7 && Math.abs(half.lag - whole.lag) * STEP_MS > 250) return undefined;
  return {
    audioStartMs: origin + whole.lag * STEP_MS,
    score: Math.round(whole.score * 1_000) / 1_000,
  };
}

export type PageEvent = { at: number; type: string; transcript?: string; usage?: unknown };
export type UtteranceEvent = VoiceEvent & { endAt?: number };

/**
 * The call's events as kept on disk: times from the first event, and each speaker's transcript
 * pieces joined into whole utterances, so `voice:transcript` can still read them.
 */
export function utterances(events: readonly PageEvent[]): UtteranceEvent[] {
  const origin = events[0]?.at ?? 0;
  const kept: UtteranceEvent[] = [];
  const open = new Map<string, UtteranceEvent>();
  for (const event of events) {
    const at = event.at - origin;
    if (event.transcript === undefined) {
      // A piece with no words says nothing at this level of detail.
      if (!event.type.endsWith(".delta")) kept.push({ at, type: event.type });
      continue;
    }
    const current = open.get(event.type);
    if (current && at - current.endAt! <= PAUSE_MS) {
      current.transcript += event.transcript;
      current.endAt = at;
    } else {
      const next = { at, endAt: at, type: event.type, transcript: event.transcript };
      kept.push(next);
      open.set(event.type, next);
    }
  }
  return kept;
}

/** The numbers of a usage report, and nothing else it may carry. */
export function usageNumbers(usage: unknown): Record<string, number> {
  if (!isRecord(usage)) return {};
  return Object.fromEntries(
    Object.entries(usage).filter(
      (entry): entry is [string, number] =>
        /^\w{1,40}$/u.test(entry[0]) && Number.isFinite(entry[1]),
    ),
  );
}

export function redact(text: string, keys: Partial<Keys>): string {
  return Object.values(keys)
    .reduce((safe, key) => safe.replaceAll(key, "[key]"), text)
    .replaceAll(/\b(?:sk|fw)[-_][\w-]{8,}/gu, "[key]");
}

/** Whole lines the app prints that never carry what was said, seen or typed. */
const SAFE_LINES = [
  /^overseerd listening on 127\.0\.0\.1:\d+$/u,
  /^Live usage: [\w ?.,()%]+$/u,
  /^Live context compacted: [\d.]+% -> [\d.]+%/u,
  /^Register after user turn \d+: [\w-]+ \([\d.]+, [\d.]+ ms\)(?:, switched)?$/u,
  /^overseerd could not start: /u,
];
/** Errors whose detail can quote anything: only the label is kept. */
const SAFE_LABELS = [
  "OpenAI Live call operation failed",
  "Decisions request failed",
  "Vision lane request failed",
  "Voice turn could not be recorded",
  "Voice standby could not be recorded",
  "Call recording could not be saved",
  "Call recording saved",
  "T3 Code is unavailable",
  "Could not clean up expired window observations",
];

/** One line of the app's output as it may be kept, or undefined to drop it. */
export function safeLogLine(line: string, keys: Partial<Keys>): string | undefined {
  if (SAFE_LINES.some((pattern) => pattern.test(line))) return redact(line, keys).slice(0, 300);
  return SAFE_LABELS.find((label) => line.startsWith(label));
}

/** Her billed voice time, from the last "Live usage" line: the provider's counts are cumulative. */
export function liveUsage(log: string): Record<string, number> | null {
  const last = [
    ...log.matchAll(
      /^Live usage: ([\d.]+|\?) billable s \(active ([\d.]+|\?), standby ([\d.]+|\?)\)/gmu,
    ),
  ].at(-1);
  if (!last) return null;
  const names = ["seconds", "active_seconds", "paused_seconds"];
  return Object.fromEntries(
    names.flatMap((name, index) =>
      last[index + 1] === "?" ? [] : [[name, Number(last[index + 1])]],
    ),
  );
}

/**
 * What the run's own ledger proves: which model the operator ran on, its token use, and the order
 * of task events. Reads no payload text.
 */
export function ledgerEvidence(path: string) {
  const ledger = new Database(path, { readonly: true });
  try {
    return {
      operators: ledger
        .query<Record<"driver" | "provider" | "model" | "variant", string | null>, []>(
          `SELECT driver, provider_id AS provider, model_id AS model, variant
           FROM operator_thread_bindings WHERE opencode_session_id IS NOT NULL`,
        )
        .all(),
      brainUsage: ledger
        .query<Record<"requests" | "input" | "output" | "cacheRead", number>, []>(
          `SELECT count(*) AS requests,
             coalesce(sum(json_extract(payload, '$.message.usage.input')), 0) AS input,
             coalesce(sum(json_extract(payload, '$.message.usage.output')), 0) AS output,
             coalesce(sum(json_extract(payload, '$.message.usage.cacheRead')), 0) AS cacheRead
           FROM brain_transcript_entries
           WHERE kind = 'message' AND json_extract(payload, '$.message.role') = 'assistant'`,
        )
        .get(),
      events: ledger
        .query<{ sequence: number; type: string; createdAt: string; taskId: string | null }, []>(
          `SELECT sequence, event_type AS type, created_at AS createdAt,
             json_extract(envelope_json, '$.taskId') AS taskId
           FROM session_events ORDER BY created_at, sequence`,
        )
        .all(),
    };
  } finally {
    ledger.close();
  }
}

const IMAGE_MARKS = [
  Buffer.from("89504e470d0a1a0a", "hex"),
  Buffer.from("iVBORw0KGgo"),
  Buffer.from("/9j/4AAQ"),
  Buffer.from("data:image/"),
];

/** Whether a file holds a screen capture, raw or encoded. */
export const holdsImage = (bytes: Buffer) => IMAGE_MARKS.some((mark) => bytes.includes(mark));
