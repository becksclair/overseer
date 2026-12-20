/**
 * The parts of the packaged desktop voice run (voice-desktop-harness.ts) that need no app and no
 * call: its options and guest check, the fixture manifest, spoken cues, outcome checks, and reducing what is kept to what is safe to keep.
 */
import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { closeSync, existsSync, openSync, readdirSync, readFileSync, readSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { verifyExcalidrawScene } from "./desktop-fixture-drawing.ts";
import { PAUSE_MS, type VoiceEvent } from "./voice-transcript.ts";

/** The longest call a run may hold, whatever it is asked for. */
export const MAX_CALL_SECONDS = 1_200;
/** One spoken task stays bounded even when a longer scene covers several tasks. */
export const MAX_TASK_REQUESTS = 140;
const MAX_REQUESTS = 240;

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
    "--sky-cua-manifest-sha256",
    "--max-s",
    "--max-requests",
    "--compare",
    "--max-usd",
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
  const maxRequests = Number(values.get("--max-requests") ?? MAX_TASK_REQUESTS);
  if (!Number.isInteger(maxRequests) || maxRequests < 1 || maxRequests > MAX_REQUESTS)
    throw new Error(`--max-requests must be between 1 and ${MAX_REQUESTS}`);
  const maxUsd = values.has("--max-usd") ? Number(values.get("--max-usd")) : undefined;
  if (maxUsd !== undefined && !(Number.isFinite(maxUsd) && maxUsd > 0))
    throw new Error("--max-usd must be a number above 0");
  const arm = values.get("--compare");
  if (arm !== undefined && arm !== "terra" && arm !== "deepseek")
    throw new Error("--compare must be terra or deepseek");
  const keys = values.get("--keys");
  if (keys !== "-") path("--keys");
  const skyCuaManifestSha256 = values.get("--sky-cua-manifest-sha256");
  if (!skyCuaManifestSha256 || !/^[a-f0-9]{64}$/u.test(skyCuaManifestSha256))
    throw new Error("--sky-cua-manifest-sha256 needs the verified release manifest digest");
  return {
    live,
    ...(arm && ({ arm } as const)),
    app: path("--app"),
    scene: path("--partner"),
    partnerName: values.get("--partner-name") ?? "Joe",
    partnerVoice: values.get("--partner-voice") ?? "vesper",
    fixture: path("--fixture"),
    keys: keys!,
    evidence: path("--evidence"),
    skyCuaClient: values.has("--sky-cua-client") ? path("--sky-cua-client") : undefined,
    skyCuaManifestSha256,
    maxSeconds,
    limits: { maxRequests, maxUsd },
  };
}

/** The options of a rehearsal, which takes no keys and so cannot be given any. */
export function parseRehearsal(argv: string[]) {
  const values = new Map<string, string>();
  for (let index = 0; index < argv.length; index += 1) {
    const name = argv[index]!;
    if (name === "--rehearse") continue;
    if (!["--app", "--evidence", "--max-s"].includes(name))
      throw new Error("--rehearse takes only --app, --evidence and --max-s");
    values.set(name, argv[++index] ?? "");
  }
  const [app, evidence] = [values.get("--app") ?? "", values.get("--evidence") ?? ""];
  if (!isAbsolute(app) || !isAbsolute(evidence))
    throw new Error("--app and --evidence need absolute paths");
  const seconds = Number(values.get("--max-s") ?? 90);
  if (!Number.isFinite(seconds) || seconds < 10 || seconds > MAX_CALL_SECONDS)
    throw new Error(`--max-s must be between 10 and ${MAX_CALL_SECONDS}`);
  return { app, evidence, seconds };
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
  /** Which lines the caller is given. `desk` unless the fixture says otherwise. */
  play: "desk" | "video";
  /** Spoken names that fill `{{placeholders}}` in the scene. */
  scene: Record<string, string>;
  moved: Array<{ from: string; to: string }>;
  created: Array<{
    path: string;
    type: "png" | "svg" | "excalidraw";
    contains: string[];
    /** Checked when it is there, but the run passes without it. */
    optional: boolean;
    /** Only when the caller asks for the capitalization of `contains` in an Excalidraw drawing. */
    exactCase: boolean;
  }>;
  downloaded: Video[];
  answers: ExpectedAnswer[];
};

/** A question the caller asks, by its line's label, and words that show Kate answered it. */
export type ExpectedAnswer = { line: string; says: string[] };

/** A video the caller asks to have downloaded, and the folder it belongs in. */
export type Video = { folder: string; id: string; title: string };

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const isText = (field: unknown) => typeof field === "string" && field.trim() !== "";

const absolute = (path: unknown): path is string => typeof path === "string" && isAbsolute(path);

export function parseFixture(text: string): Fixture {
  const value: unknown = JSON.parse(text);
  if (
    !isRecord(value) ||
    !isRecord(value.scene) ||
    !Object.values(value.scene).every((words) => typeof words === "string" && words.trim())
  )
    throw new Error("The fixture needs `scene`: spoken text for each placeholder");
  const { play = "desk", downloaded = [], answers = [] } = value;
  if (play !== "desk" && play !== "video")
    throw new Error("The fixture's `play` must be desk or video");
  if (
    !Array.isArray(downloaded) ||
    !downloaded.every(
      (item) => isRecord(item) && absolute(item.folder) && [item.id, item.title].every(isText),
    )
  )
    throw new Error("The fixture needs `downloaded`: [{ folder, id, title }] with absolute paths");
  if (
    !Array.isArray(answers) ||
    !answers.every(
      (item) =>
        isRecord(item) &&
        isText(item.line) &&
        Array.isArray(item.says) &&
        item.says.length > 0 &&
        item.says.every(isText),
    )
  )
    throw new Error("The fixture needs `answers`: [{ line, says: [words] }]");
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
        (item.exactCase === undefined ||
          (typeof item.exactCase === "boolean" && item.type === "excalidraw")) &&
        (item.contains === undefined ||
          (Array.isArray(item.contains) &&
            item.contains.every((label) => typeof label === "string"))),
    )
  )
    throw new Error(
      "The fixture needs `created`: [{ path, type, contains?, optional?, exactCase? }] with absolute paths, and exactCase only for excalidraw",
    );
  if (value.moved.length + value.created.length + downloaded.length === 0)
    throw new Error("The fixture names no outcome to check");
  return {
    play,
    scene: value.scene as Fixture["scene"],
    moved: value.moved.map(({ from, to }) => ({ from, to })),
    created: value.created.map(({ path, type, contains, optional, exactCase }) => ({
      path,
      type,
      contains: contains ?? [],
      optional: optional ?? false,
      exactCase: exactCase ?? false,
    })),
    downloaded: downloaded.map(({ folder, id, title }: Video) => ({ folder, id, title })),
    answers: answers.map(({ line, says }: ExpectedAnswer) => ({ line, says })),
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
    /** A cue said before its line was `given` is a slip. It is passed over, and has to come again. */
    said(cue: string, given = true): boolean {
      // Padded so a cue matches whole words, and positions survive text appended later.
      const at = ` ${words(heard)} `.indexOf(` ${cue} `, from);
      if (at < 0) return false;
      from = at + cue.length + 1;
      return given;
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

const letters = (text: string) => text.toLowerCase().replaceAll(/[^\p{L}\p{N}]+/gu, "");

/**
 * The finished download of this video, if it has arrived. yt-dlp first writes the picture and the
 * sound to files of their own ("title [id].f399.mp4"), which are whole files but not the video.
 */
export function findVideo({ folder, id, title }: Video): string | undefined {
  const name = readdirSync(folder).find(
    (file) =>
      /\.(?:mp4|m4v|mov|webm|mkv)$/iu.test(file) &&
      !/\.(?:f\d+(?:-\w+)?|temp)\.\w+$/iu.test(file) &&
      (file.includes(id) || letters(file).includes(letters(title))),
  );
  if (!name) return undefined;
  const start = Buffer.alloc(8);
  const file = openSync(join(folder, name), "r");
  try {
    readSync(file, start, 0, 8, 0);
  } finally {
    closeSync(file);
  }
  const isVideo =
    start.subarray(4).toString("latin1") === "ftyp" ||
    start.subarray(0, 4).equals(Buffer.from("1a45dfa3", "hex"));
  return isVideo ? join(folder, name) : undefined;
}

/** Checks what the operator really did to the files, independently of what anyone said. */
export function outcomeChecks(fixture: Fixture) {
  for (const { from, to } of fixture.moved) {
    if (!existsSync(from)) throw new Error("A fixture file to move is missing");
    if (existsSync(to)) throw new Error("A fixture file was already moved; stage a fresh fixture");
  }
  if (fixture.created.some(({ path }) => existsSync(path)))
    throw new Error("A fixture export already exists; stage a fresh fixture");
  if (fixture.downloaded.some(findVideo))
    throw new Error("The video is already there; stage a fresh fixture");
  return [
    ...fixture.moved.map(({ from, to }, index) => {
      const before = hash(from);
      return {
        name: `moved.${index}`,
        optional: false,
        check: settled(() => !existsSync(from) && hash(to) === before),
      };
    }),
    ...fixture.created.map(({ path, optional, ...expected }, index) => ({
      name: `created.${index}`,
      optional,
      check: settled(() => isExport(readFileSync(path), expected)),
    })),
    ...fixture.downloaded.map((video, index) => ({
      name: `downloaded.${index}`,
      optional: false,
      check: settled(() => findVideo(video) !== undefined),
    })),
  ];
}

function isExport(
  bytes: Buffer,
  { type, contains, exactCase }: Omit<Fixture["created"][number], "path" | "optional">,
): boolean {
  // A PNG still being written has its header but not its end marker. Its labels are pixels, which
  // the fixture's scorer judges.
  if (type === "png")
    return (
      bytes.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex")) &&
      bytes.subarray(-8, -4).toString("latin1") === "IEND"
    );
  const text = bytes.toString("utf8");
  if (type === "svg")
    return (
      contains.every((label) => text.includes(label)) &&
      /<svg[\s>]/u.test(text) &&
      text.trimEnd().endsWith("</svg>")
    );

  // Use the same complete labels, box associations, connector and case policy as the scorer.
  if (contains.length > 0) {
    return verifyExcalidrawScene(text, contains, { exactCase }).ok;
  }
  const drawing = JSON.parse(text) as { type?: unknown; elements?: unknown };
  return (
    drawing.type === "excalidraw" &&
    Array.isArray(drawing.elements) &&
    drawing.elements.some((element) => isRecord(element) && element.isDeleted !== true)
  );
}

export type PageEvent = {
  at: number;
  type: string;
  transcript?: string;
  usage?: unknown;
  startMs?: number;
  endMs?: number;
  appendReceipt?: boolean;
};

/** Preserve arrival order and service audio time separately. No words or provider identifiers. */
export function mediaTiming(events: readonly PageEvent[]) {
  const deltas: [at: number, role: "user" | "assistant", start: number, end: number][] = [];
  const appends: [at: number, kind: "instructions" | "thinking", matchedPrefix: boolean][] = [];
  for (const { at, type, startMs, endMs, appendReceipt } of events) {
    if (!Number.isSafeInteger(at)) continue;
    if (type === "session.input_transcript.delta" || type === "session.output_transcript.delta") {
      if (
        typeof startMs !== "number" ||
        typeof endMs !== "number" ||
        !Number.isSafeInteger(startMs) ||
        !Number.isSafeInteger(endMs) ||
        startMs < 0 ||
        endMs < startMs
      )
        continue;
      deltas.push([
        at,
        type === "session.input_transcript.delta" ? "user" : "assistant",
        startMs,
        endMs,
      ]);
    }
    if (
      typeof appendReceipt === "boolean" &&
      (type === "session.instructions.appended" || type === "session.thinking.appended")
    )
      appends.push([
        at,
        type === "session.instructions.appended" ? "instructions" : "thinking",
        appendReceipt,
      ]);
  }
  return { deltas, appends };
}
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

/**
 * When each piece of transcript arrived, in epoch milliseconds, and how long it was, by event type.
 * `utterances` joins the pieces, which hides the pauses between them. None of the words are kept.
 */
export function deltaTimes(events: readonly PageEvent[]) {
  const times: Record<string, Array<[at: number, characters: number]>> = {};
  for (const { at, type, transcript } of events)
    if (transcript !== undefined) (times[type] ??= []).push([at, transcript.length]);
  return times;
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
    .replaceAll(/\b(?:sk|fw)[-_][\w-]{8,}/gu, "[key]")
    .replaceAll(/\b(?:sess|live|rtc|call|resp|item|event)_(?=\w*\d)[\w-]{10,}/gu, "[id]");
}

/**
 * The daemon prints this, and nothing more on the line, when the provider's own `session.closed`
 * arrives on its connection. It prints nothing when it only asked for the close or gave up waiting.
 */
export const SESSION_CLOSED_LINE = "Live session closed by provider";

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
  if (line === SESSION_CLOSED_LINE) return line;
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
      decisionsUsage: ledger
        .query<
          Record<
            "requests" | "input" | "cacheRead" | "cacheWrite" | "costUsd" | "reported" | "missing",
            number
          >,
          []
        >(
          `SELECT count(*) AS requests,
             total(input_tokens + cached_input_tokens + cache_write_tokens) AS input,
             total(cached_input_tokens) AS cacheRead, total(cache_write_tokens) AS cacheWrite,
             total(cost_usd) AS costUsd, count(reported_cost_usd) AS reported,
             count(*) FILTER (WHERE reported_cost_usd IS NULL AND cost_usd = 0) AS missing
           FROM usage_events WHERE provider = 'openai' AND model = 'gpt-6-luna:decisions'`,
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

/** Finished requests and their tokens. `unpriced` ones came with no usage. */
export type Spend = { requests: number; unpriced: number; input: number; output: number };

/** What the Brain has used so far, from the ledger of a run still going. Cached input counts too. */
export function ledgerSpend(path: string): Spend {
  const ledger = new Database(path, { readonly: true });
  try {
    return ledger
      .query<Spend, []>(
        `WITH answers AS (
           SELECT coalesce(json_extract(payload, '$.message.usage.input'), 0)
               + coalesce(json_extract(payload, '$.message.usage.cacheRead'), 0)
               + coalesce(json_extract(payload, '$.message.usage.cacheWrite'), 0) AS input,
             coalesce(json_extract(payload, '$.message.usage.output'), 0) AS output
           FROM brain_transcript_entries
           WHERE kind = 'message' AND json_extract(payload, '$.message.role') = 'assistant')
         SELECT count(*) AS requests, coalesce(sum(input + output = 0), 0) AS unpriced,
           coalesce(sum(input), 0) AS input, coalesce(sum(output), 0) AS output FROM answers`,
      )
      .get()!;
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
