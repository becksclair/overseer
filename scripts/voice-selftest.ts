/**
 * Scripted voice call against the real stack, with no human and no microphone.
 *
 * Starts an isolated overseerd (own port, ledger and token) and the desktop app with a scripted
 * microphone, speaks each `--say` line with macOS `say`, waits for the conversation to settle
 * after each one, hangs up, and writes what happened (timeline, ledger events, T3 thread) to
 * `.overseer/voice-selftest/<timestamp>/report.json`.
 *
 * Usage: bun run voice:selftest --say "First thing to say" [--say "Second"] [options]
 *   --say "+4:Text"        speak this 4 seconds after the previous line ended, without waiting
 *                          for that turn to settle (to add to or cancel work in progress)
 *   --converse <port>      instead of scripted lines, hold a live conversation: the call stays
 *                          up and each line is given as it is needed, so it can answer her.
 *                            curl -d "Hi, it's me" http://127.0.0.1:<port>/say    speaks the line
 *                              and returns what she said back, once she has stopped speaking
 *                            curl -X POST http://127.0.0.1:<port>/listen          what she says next
 *                            curl -d /path/to/sound.wav http://127.0.0.1:<port>/play  plays an audio
 *                              file into the call instead (a bang, a yawn) and returns her reaction
 *                            curl -X POST http://127.0.0.1:<port>/hangup          ends the call
 *                          Also saves recording-tight.m4a, with the pauses between turns cut
 *                          short: the driver takes seconds to decide what to say next.
 *   --reply-quiet-ms <n>   in a conversation, her turn is over after this long silent (default 1400)
 *   --partner <scene.md>   instead of scripted lines, a second GPT-Live session plays the other
 *                          side of the call, briefed by the scene file, and talks with her at
 *                          natural speed until --partner-s seconds have passed (default 180)
 *   --partner-voice <v>    the partner's gpt-live voice (default willow, or Dani for es-ES)
 *   --partner-name <name>  the partner's name in the scene (default: none given)
 *   --partner-lang <locale> partner framing language: en or es-ES (default: the persona's)
 *   --persona <id>         persona to select on the disposable daemon before calling (e.g. marta)
 *   --persona-voice <voice> optional OpenAI voice override for the selected persona
 *   --voice <name|id>      voice for the user's lines: a `say -v` name; a voice identifier for
 *                          voices `say` cannot select, such as Siri voices
 *                          (`com.apple.siri.natural.en-US-G`; list them in Swift with
 *                          AVSpeechSynthesisVoice.speechVoices()); or a pocket-tts voice:
 *                          `male` / `female` (TTS_VOICE_MALE / TTS_VOICE_FEMALE, with
 *                          POCKET_TTS_API_KEY, from env or .env) or `pocket:<name>`.
 *                          Default: the system voice.
 *   --turn-timeout-s <n>   give up on a turn after n seconds (default 120)
 *   --quiet-ms <n>         a turn is over after this long idle (default 4000)
 *   --no-build             reuse apps/desktop/dist instead of rebuilding it
 *   --no-record            do not record the call (by default OpenAI stores the call for 30
 *                          days and its audio is saved next to the report as recording.m4a)
 *   --session-channel <c>  optional session channel: standard (default) or phone_call
 *   --caller-number <e164> optional E.164 caller ID hint for phone_call evals (e.g. +34669910242)
 *   --call-direction <dir> optional phone_call direction: inbound (default) or outbound
 *   --owner-passphrase <s> optional spoken passphrase seeded into the disposable daemon's encrypted
 *                          PhoneLinePassphraseStore (never logged to daemon.log, report.json, or stdout)
 *   --owner-bypass         set ownerNumberTestBypass=true on the disposable daemon
 *   --outbound-brief <v>   optional outbound errand brief (file path or inline text)
 *   --fixture-vault <dir>  point the disposable daemon's Obsidian root at a synthetic fixture vault
 *   --fixture-phone-tools <json> deterministic mock backend for calendar / lookup / public web tools
 *
 * Needs T3 Code running and signed in (`bun run t3:sign-in`) and OPENAI_API_KEY (env or .env).
 * The operator runs with full access: keep prompts read-only.
 */
import { Database } from "bun:sqlite";
import { cp, mkdir, mkdtemp, open, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  SUPPORTED_VOICE_LOCALES,
  defineLocaleCatalog,
  e164PhoneNumberSchema,
  formatOpenAiLiveVoice,
  forLocale,
  phoneCallDirectionSchema,
  phoneLinePassphraseInputSchema,
  resolveVoiceLocale,
  type PhoneCallDirection,
  type PhoneLineSettings,
  type VoiceLocale,
} from "../packages/protocol/src/index.ts";
import {
  normalizeSpokenTokens,
  PhoneLinePassphraseStore,
} from "../apps/control/src/phone-line-passphrase.ts";
import { readPhoneToolsTelemetrySummary } from "../apps/control/src/phone-selftest-fixture.ts";
import { sessionChannelSchema, type SessionChannel } from "../apps/control/src/session-channel.ts";

const projectRoot = resolve(import.meta.dir, "..");

export const DEFAULT_PARTNER_VOICES: Readonly<Record<VoiceLocale, string>> = defineLocaleCatalog({
  en: "willow",
  "es-ES": "voice_6b2495426be88191a1cf6dbaf784c283",
});

type TimelineEntry = { label: string; text: string; kind: string };
type Snapshot = {
  farewellEnded: boolean;
  activity: string;
  working: boolean;
  entries: TimelineEntry[];
  errors: string[];
};

export type VoiceSelftestOptions = {
  says: string[];
  voice: string | undefined;
  turnTimeoutMs: number;
  quietMs: number;
  conversePort: number | undefined;
  replyQuietMs: number;
  persona: string | undefined;
  personaVoice: string | undefined;
  partnerLang: VoiceLocale | undefined;
  partner:
    | {
        scene: string;
        voice: string | undefined;
        name: string | undefined;
        seconds: number;
      }
    | undefined;
  seedPluginsFrom: string | undefined;
  seedPlugins: string[];
  build: boolean;
  record: boolean;
  sessionChannel: SessionChannel | undefined;
  callerNumber: string | undefined;
  callDirection: PhoneCallDirection | undefined;
  ownerPassphrase: string | undefined;
  ownerBypass: boolean;
  outboundBrief: string | undefined;
  fixtureVault: string | undefined;
  fixturePhoneTools: string | undefined;
};

export function parseVoiceSelftestOptions(argv: string[]): VoiceSelftestOptions {
  const says: string[] = [];
  const seedPlugins: string[] = [];
  const values = new Map<string, string>();
  const flags = new Set<string>();
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index]!;
    if (argument === "--no-build" || argument === "--no-record" || argument === "--owner-bypass")
      flags.add(argument);
    else if (argument === "--say") says.push(argv[++index] ?? "");
    else if (argument === "--seed-plugin") seedPlugins.push(argv[++index] ?? "");
    else if (argument.startsWith("--")) values.set(argument, argv[++index] ?? "");
    else throw new Error(`Unexpected argument: ${argument}`);
  }
  const converse = values.has("--converse");
  const partner = values.get("--partner");
  const partnerLang = values.get("--partner-lang");
  if (
    [converse, partner !== undefined, says.length > 0].filter(Boolean).length !== 1 ||
    says.some((line) => !line.trim())
  )
    throw new Error('Give --say "<what to say>" lines, or --converse <port>, or --partner <scene>');
  // A NaN timeout would disable every deadline in `until` and hang the run.
  const numeric = (name: string, fallback: number) => {
    const value = Number(values.get(name) ?? fallback);
    if (!Number.isFinite(value) || value < 0) throw new Error(`${name} needs a number`);
    return value;
  };
  const rawChannel = values.get("--session-channel");
  let sessionChannel: SessionChannel | undefined;
  if (rawChannel !== undefined) {
    const parsed = sessionChannelSchema.safeParse(rawChannel);
    if (!parsed.success) {
      throw new Error(
        `Unsupported --session-channel "${rawChannel}". Expected one of: standard, phone_call`,
      );
    }
    sessionChannel = parsed.data;
  }
  const rawCaller = values.get("--caller-number");
  let callerNumber: string | undefined;
  if (rawCaller !== undefined) {
    const parsed = e164PhoneNumberSchema.safeParse(rawCaller);
    if (!parsed.success) {
      throw new Error(
        `Invalid --caller-number "${rawCaller}". Expected strict E.164 (e.g. +34669910242)`,
      );
    }
    callerNumber = parsed.data;
  }
  const rawDirection = values.get("--call-direction");
  let callDirection: PhoneCallDirection | undefined;
  if (rawDirection !== undefined) {
    const parsed = phoneCallDirectionSchema.safeParse(rawDirection);
    if (!parsed.success) {
      throw new Error(
        `Unsupported --call-direction "${rawDirection}". Expected one of: inbound, outbound`,
      );
    }
    callDirection = parsed.data;
  }
  const rawPassphrase = values.get("--owner-passphrase");
  let ownerPassphrase: string | undefined;
  if (rawPassphrase !== undefined) {
    const parsed = phoneLinePassphraseInputSchema.safeParse(rawPassphrase);
    if (!parsed.success) {
      throw new Error("Invalid --owner-passphrase (must be 4-128 characters without NUL bytes)");
    }
    ownerPassphrase = parsed.data;
  }
  const outboundBrief = values.get("--outbound-brief")?.trim() || undefined;
  const fixtureVault = values.get("--fixture-vault")?.trim() || undefined;
  const fixturePhoneTools = values.get("--fixture-phone-tools")?.trim() || undefined;
  return {
    says,
    voice: values.get("--voice"),
    turnTimeoutMs: numeric("--turn-timeout-s", 120) * 1_000,
    quietMs: numeric("--quiet-ms", 4_000),
    conversePort: converse ? numeric("--converse", 0) : undefined,
    replyQuietMs: numeric("--reply-quiet-ms", 1_400),
    persona: values.get("--persona"),
    personaVoice: values.get("--persona-voice"),
    partnerLang:
      partnerLang === undefined
        ? undefined
        : (() => {
            if (!(SUPPORTED_VOICE_LOCALES as readonly string[]).includes(partnerLang))
              throw new Error(
                `Unsupported --partner-lang "${partnerLang}". Expected one of: ${SUPPORTED_VOICE_LOCALES.join(", ")}`,
              );
            return partnerLang as VoiceLocale;
          })(),
    partner: partner
      ? {
          scene: partner,
          voice: values.get("--partner-voice"),
          name: values.get("--partner-name"),
          seconds: numeric("--partner-s", 180),
        }
      : undefined,
    seedPluginsFrom: values.get("--seed-plugins-from"),
    seedPlugins: seedPlugins.filter((name) => name.trim().length > 0),
    build: !flags.has("--no-build"),
    record: !flags.has("--no-record"),
    sessionChannel,
    callerNumber,
    callDirection,
    ownerPassphrase,
    ownerBypass: flags.has("--owner-bypass"),
    outboundBrief,
    fixtureVault,
    fixturePhoneTools,
  };
}

const MAX_OUTBOUND_BRIEF_FILE_BYTES = 64 * 1024;

/** Resolves `--outbound-brief` as a UTF-8 file when it points to an existing regular file, else inline text. */
export async function resolveOutboundBrief(input: string | undefined): Promise<string | undefined> {
  if (!input) return undefined;
  const trimmed = input.trim();
  if (!trimmed) return undefined;
  if (!/[\r\n\0]/u.test(trimmed) && trimmed.length <= 512) {
    const candidate = resolve(trimmed);
    try {
      const info = await stat(candidate);
      if (info.isFile()) {
        if (info.size > MAX_OUTBOUND_BRIEF_FILE_BYTES) {
          throw new Error(`Outbound brief file "${input}" exceeds 64 KB limit`);
        }
        const content = (await readFile(candidate, "utf8")).trim();
        if (!content) throw new Error(`Outbound brief file "${input}" is empty`);
        return content;
      }
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code;
      if (code !== "ENOENT" && code !== "ENAMETOOLONG" && code !== "ENOTDIR") throw error;
    }
  }
  return trimmed;
}

function findNormalizedPassphraseSpans(
  text: string,
  targetTokens: readonly string[],
): Array<{ start: number; end: number }> {
  if (!text || targetTokens.length === 0) return [];
  const wordTokens: Array<{ start: number; end: number; norm: string }> = [];
  for (const match of text.matchAll(/[\p{L}\p{M}\p{N}]+/gu)) {
    const norm = match[0]
      .normalize("NFD")
      .replace(/\p{M}+/gu, "")
      .toLowerCase();
    if (!norm) continue;
    wordTokens.push({ start: match.index, end: match.index + match[0].length, norm });
  }
  if (wordTokens.length < targetTokens.length) return [];
  const spans: Array<{ start: number; end: number }> = [];
  const windowLength = targetTokens.length;
  for (let index = 0; index <= wordTokens.length - windowLength;) {
    let equal = true;
    for (let offset = 0; offset < windowLength; offset += 1) {
      if (wordTokens[index + offset]!.norm !== targetTokens[offset]) {
        equal = false;
        break;
      }
    }
    if (equal) {
      spans.push({
        start: wordTokens[index]!.start,
        end: wordTokens[index + windowLength - 1]!.end,
      });
      index += windowLength;
    } else {
      index += 1;
    }
  }
  return spans;
}

function findLiteralSpans(text: string, pattern: RegExp): Array<{ start: number; end: number }> {
  if (!text) return [];
  const matcher = new RegExp(pattern.source, pattern.flags);
  const spans: Array<{ start: number; end: number }> = [];
  for (const match of text.matchAll(matcher)) {
    if (match[0].length === 0) continue;
    spans.push({ start: match.index, end: match.index + match[0].length });
  }
  return spans;
}

function scrubNormalizedPassphraseText(text: string, targetTokens: readonly string[]): string {
  const spans = findNormalizedPassphraseSpans(text, targetTokens);
  if (spans.length === 0) return text;
  let out = "";
  let cursor = 0;
  for (const span of spans) {
    out += text.slice(cursor, span.start);
    out += "[REDACTED_PASSPHRASE]";
    cursor = span.end;
  }
  out += text.slice(cursor);
  return out;
}

function scrubChunkedVoiceEvents(
  events: unknown[],
  targetTokens: readonly string[],
  literalPattern: RegExp,
): unknown[] {
  const result = events.map((entry) =>
    entry && typeof entry === "object" ? { ...(entry as Record<string, unknown>) } : entry,
  );
  const streamsByType = new Map<string, Array<{ eventIndex: number; text: string }>>();
  for (let index = 0; index < result.length; index += 1) {
    const entry = result[index];
    if (!entry || typeof entry !== "object") continue;
    const record = entry as Record<string, unknown>;
    if (typeof record.type !== "string" || typeof record.transcript !== "string") continue;
    const stream = streamsByType.get(record.type);
    if (stream) {
      stream.push({ eventIndex: index, text: record.transcript });
    } else {
      streamsByType.set(record.type, [{ eventIndex: index, text: record.transcript }]);
    }
  }

  const matchedEventIndices = new Set<number>();
  const scanJoined = (
    stream: ReadonlyArray<{ eventIndex: number; text: string }>,
    separator: string,
  ) => {
    let joined = "";
    const eventSpans: Array<{ eventIndex: number; start: number; end: number }> = [];
    for (let i = 0; i < stream.length; i += 1) {
      if (i > 0 && separator.length > 0) joined += separator;
      const start = joined.length;
      joined += stream[i]!.text;
      const end = joined.length;
      if (end > start) {
        eventSpans.push({ eventIndex: stream[i]!.eventIndex, start, end });
      }
    }
    if (!joined) return;
    const matchSpans = [
      ...findLiteralSpans(joined, literalPattern),
      ...findNormalizedPassphraseSpans(joined, targetTokens),
    ];
    if (matchSpans.length === 0) return;
    for (const eventSpan of eventSpans) {
      for (const matchSpan of matchSpans) {
        if (eventSpan.start < matchSpan.end && eventSpan.end > matchSpan.start) {
          matchedEventIndices.add(eventSpan.eventIndex);
          break;
        }
      }
    }
  };

  for (const stream of streamsByType.values()) {
    // Raw concatenation catches BPE subword splits (e.g., "Ám"+"bar"+" hal"+"cón");
    // space-joined concatenation catches word-boundary chunks emitted without leading spaces.
    scanJoined(stream, "");
    scanJoined(stream, " ");
  }

  for (const eventIndex of matchedEventIndices) {
    const record = result[eventIndex] as Record<string, unknown>;
    record.transcript = "[REDACTED_PASSPHRASE]";
  }
  return result;
}

/**
 * Recursively redacts any accidental occurrence of the selftest passphrase before writing
 * `report.json`, including case/diacritic/punctuation variants AND passphrases split across
 * contiguous `voiceEvents` transcript deltas (including BPE subword chunks).
 */
export function redactSecretFromReport<T>(value: T, secret: string | undefined): T {
  const trimmed = secret?.trim();
  if (!trimmed || trimmed.length < 4) return value;
  const targetTokens = normalizeSpokenTokens(trimmed);
  const escaped = trimmed.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
  const literalPattern = new RegExp(escaped, "giu");
  const scrubString = (raw: string) =>
    scrubNormalizedPassphraseText(
      raw.replace(literalPattern, "[REDACTED_PASSPHRASE]"),
      targetTokens,
    );
  const walk = (node: unknown, key?: string): unknown => {
    if (typeof node === "string") return scrubString(node);
    if (Array.isArray(node)) {
      const mapped = node.map((item) => walk(item));
      return key === "voiceEvents"
        ? scrubChunkedVoiceEvents(mapped, targetTokens, literalPattern)
        : mapped;
    }
    if (node && typeof node === "object") {
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
        out[scrubString(k)] = walk(v, k);
      }
      return out;
    }
    return node;
  };
  return walk(value) as T;
}

export function freePort(): Promise<number> {
  return new Promise((done, fail) => {
    const server = createServer();
    server.once("error", fail);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      server.close(() =>
        typeof address === "object" && address ? done(address.port) : fail(new Error("no port")),
      );
    });
  });
}

export async function until<T>(
  what: string,
  timeoutMs: number,
  probe: () => Promise<T | undefined> | T | undefined,
  everyMs = 300,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await probe();
    if (value !== undefined) return value;
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
    await Bun.sleep(everyMs);
  }
}

/**
 * The pocket-tts voice for `--voice`: `male` and `female` name the voices in `TTS_VOICE_MALE` and
 * `TTS_VOICE_FEMALE`, and `pocket:<name>` any other; undefined for every other voice.
 */
export function pocketVoice(voice: string | undefined, env = process.env): string | undefined {
  if (voice === "male" || voice === "female") {
    const name = env[voice === "male" ? "TTS_VOICE_MALE" : "TTS_VOICE_FEMALE"];
    if (!name)
      throw new Error(`--voice ${voice} needs TTS_VOICE_${voice.toUpperCase()} (env or .env)`);
    if (!env.POCKET_TTS_API_KEY)
      throw new Error(`--voice ${voice} needs POCKET_TTS_API_KEY (env or .env)`);
    return name;
  }
  return voice?.startsWith("pocket:") ? voice.slice("pocket:".length) : undefined;
}

/**
 * Speak a line into a WAV file and return it as base64: with macOS `say`, or, for a voice given
 * by identifier (it contains a dot, e.g. `com.apple.siri.natural.en-US-G`), with the system
 * speech synthesizer.
 */
async function synthesize(text: string, path: string, voice?: string): Promise<string> {
  const pocket = pocketVoice(voice);
  if (pocket) {
    const response = await fetch(
      `${process.env.POCKET_TTS_URL ?? "https://tts.heliasar.com"}/v1/audio/speech`,
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${process.env.POCKET_TTS_API_KEY ?? ""}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          model: "pocket-tts",
          input: text,
          voice: pocket,
          response_format: "wav",
        }),
        signal: AbortSignal.timeout(60_000),
      },
    );
    if (!response.ok) throw new Error(`speech failed: pocket-tts answered HTTP ${response.status}`);
    const wav = new Uint8Array(await response.arrayBuffer());
    await writeFile(path, wav);
    return Buffer.from(wav).toString("base64");
  }
  // Run through the `swift` interpreter: a compiled copy of the helper is not shown Siri voices.
  const command = voice?.includes(".")
    ? ["swift", join(import.meta.dir, "speak-with-voice.swift"), voice, path, text]
    : [
        "say",
        ...(voice ? ["-v", voice] : []),
        "--file-format=WAVE",
        "--data-format=LEI16@24000",
        "-o",
        path,
        text,
      ];
  const result = Bun.spawnSync(command, { stderr: "pipe" });
  if (!result.success) throw new Error(`speech failed: ${result.stderr.toString().trim()}`);
  return Buffer.from(await readFile(path)).toString("base64");
}

type Segment = { startMs: number; endMs: number };

/**
 * Measure the conversation from the stereo recording (the user on the left channel, the
 * assistant on the right): when each side spoke, and how long the assistant took to start
 * speaking after each time the user stopped.
 */
export function analyzeRecording(wav: Uint8Array) {
  const view = new DataView(wav.buffer, wav.byteOffset, wav.byteLength);
  let offset = 12;
  let rate = 24_000;
  let channels = 2;
  while (offset + 8 <= wav.byteLength) {
    const id = String.fromCharCode(...wav.subarray(offset, offset + 4));
    const size = view.getUint32(offset + 4, true);
    if (id === "fmt ") {
      channels = view.getUint16(offset + 10, true);
      rate = view.getUint32(offset + 12, true);
    }
    if (id === "data") break;
    offset += 8 + size + (size % 2);
  }
  const data = offset + 8;
  const frame = Math.floor(rate / 50); // 20 ms
  const frames = Math.floor((wav.byteLength - data) / (frame * channels * 2));
  const speech = (channel: number): Segment[] => {
    const segments: Segment[] = [];
    for (let index = 0; index < frames; index += 1) {
      let energy = 0;
      for (let sample = 0; sample < frame; sample += 1) {
        const value = view.getInt16(
          data + ((index * frame + sample) * channels + channel) * 2,
          true,
        );
        energy += value * value;
      }
      // About -40 dBFS: above the scripted microphone's noise floor, below quiet speech.
      if (Math.sqrt(energy / frame) < 330) continue;
      const startMs = index * 20;
      const last = segments.at(-1);
      // Pauses under 400 ms are within one stretch of speech.
      if (last && startMs - last.endMs < 400) last.endMs = startMs + 20;
      else segments.push({ startMs, endMs: startMs + 20 });
    }
    return segments.filter((segment) => segment.endMs - segment.startMs >= 120);
  };
  const user = speech(0);
  const assistant = channels > 1 ? speech(1) : [];
  // After each user utterance: how long until the assistant next started speaking.
  const responseDelaysMs = user.flatMap((segment, index) => {
    const reply = assistant.find((candidate) => candidate.startMs >= segment.endMs - 200);
    const nextUser = user[index + 1];
    return reply && (!nextUser || reply.startMs < nextUser.startMs)
      ? [Math.max(0, reply.startMs - segment.endMs)]
      : [];
  });
  return { durationMs: frames * 20, user, assistant, responseDelaysMs };
}

const recordingSegmentEpoch = (name: string): number => {
  const match = /-(\d+)\.wav$/u.exec(name);
  return match ? Number(match[1]) : Number.POSITIVE_INFINITY;
};

/** Order call recording segments chronologically by trailing `-<epochMs>.wav` timestamp. */
export function sortRecordingSegmentPaths(paths: readonly string[]): string[] {
  return paths.toSorted((a, b) => {
    const ea = recordingSegmentEpoch(a);
    const eb = recordingSegmentEpoch(b);
    return ea !== eb ? ea - eb : a.localeCompare(b);
  });
}

/** Count how many OpenAI Live sessions started during the call (hot-swaps emit one each). */
export function countExpectedRecordingSegments(voiceEvents: unknown): number {
  if (!Array.isArray(voiceEvents)) return 1;
  const started = voiceEvents.filter(
    (event) =>
      typeof event === "object" &&
      event !== null &&
      (event as { type?: unknown }).type === "session.started",
  ).length;
  return Math.max(1, started);
}

/** Concatenate 16-bit PCM WAV segments into one WAV with a short silence gap between swaps. */
export function concatStereoWavs(segments: readonly Uint8Array[], gapMs = 240): Uint8Array {
  if (segments.length === 0) throw new Error("concatStereoWavs requires at least one WAV segment");
  if (segments.length === 1) return segments[0]!;
  type Parsed = { wav: Uint8Array; channels: number; rate: number; pcm: Uint8Array };
  const parsed: Parsed[] = [];
  for (const wav of segments) {
    if (wav.byteLength < 44) continue;
    const view = new DataView(wav.buffer, wav.byteOffset, wav.byteLength);
    let offset = 12;
    let channels = 2;
    let rate = 24_000;
    let dataStart = -1;
    let dataBytes = 0;
    while (offset + 8 <= wav.byteLength) {
      const id = String.fromCharCode(...wav.subarray(offset, offset + 4));
      const size = view.getUint32(offset + 4, true);
      if (id === "fmt " && offset + 16 <= wav.byteLength) {
        channels = view.getUint16(offset + 10, true);
        rate = view.getUint32(offset + 12, true);
      } else if (id === "data") {
        dataStart = offset + 8;
        dataBytes = Math.min(size, wav.byteLength - dataStart);
        break;
      }
      offset += 8 + size + (size % 2);
    }
    if (dataStart < 0 || channels < 1 || rate < 1) continue;
    const frameBytes = channels * 2;
    const aligned = Math.floor(dataBytes / frameBytes) * frameBytes;
    if (aligned <= 0) continue;
    parsed.push({ wav, channels, rate, pcm: wav.subarray(dataStart, dataStart + aligned) });
  }
  if (parsed.length === 0) return segments[0]!;
  const { channels, rate } = parsed[0]!;
  const compatible = parsed.filter((item) => item.channels === channels && item.rate === rate);
  if (compatible.length === 1) return compatible[0]!.wav;
  const frameBytes = channels * 2;
  const gapBytes = Math.max(0, Math.round((rate * gapMs) / 1_000)) * frameBytes;
  const totalPcmBytes =
    compatible.reduce((sum, item) => sum + item.pcm.byteLength, 0) +
    gapBytes * (compatible.length - 1);
  const out = new Uint8Array(44 + totalPcmBytes);
  const view = new DataView(out.buffer);
  out.set(new TextEncoder().encode("RIFF"), 0);
  view.setUint32(4, 36 + totalPcmBytes, true);
  out.set(new TextEncoder().encode("WAVEfmt "), 8);
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, channels, true);
  view.setUint32(24, rate, true);
  view.setUint32(28, rate * frameBytes, true);
  view.setUint16(32, frameBytes, true);
  view.setUint16(34, 16, true);
  out.set(new TextEncoder().encode("data"), 36);
  view.setUint32(40, totalPcmBytes, true);
  let cursor = 44;
  for (let index = 0; index < compatible.length; index += 1) {
    const { pcm } = compatible[index]!;
    out.set(pcm, cursor);
    cursor += pcm.byteLength;
    if (index + 1 < compatible.length) cursor += gapBytes;
  }
  return out;
}

/** Mix a stereo 16-bit WAV down to one channel, so both voices play in both ears. */
export function mixToMono(wav: Uint8Array): Uint8Array {
  const view = new DataView(wav.buffer, wav.byteOffset, wav.byteLength);
  let offset = 12;
  while (String.fromCharCode(...wav.subarray(offset, offset + 4)) !== "data")
    offset += 8 + view.getUint32(offset + 4, true) + (view.getUint32(offset + 4, true) % 2);
  const data = offset + 8;
  const rate = view.getUint32(24, true);
  const frames = Math.floor((wav.byteLength - data) / 4);
  const mono = new Uint8Array(44 + frames * 2);
  const out = new DataView(mono.buffer);
  mono.set(new TextEncoder().encode("RIFF"), 0);
  out.setUint32(4, 36 + frames * 2, true);
  mono.set(new TextEncoder().encode("WAVEfmt "), 8);
  out.setUint32(16, 16, true);
  out.setUint16(20, 1, true);
  out.setUint16(22, 1, true);
  out.setUint32(24, rate, true);
  out.setUint32(28, rate * 2, true);
  out.setUint16(32, 2, true);
  out.setUint16(34, 16, true);
  mono.set(new TextEncoder().encode("data"), 36);
  out.setUint32(40, frames * 2, true);
  for (let frame = 0; frame < frames; frame += 1) {
    const sum = view.getInt16(data + frame * 4, true) + view.getInt16(data + frame * 4 + 2, true);
    out.setInt16(44 + frame * 2, Math.max(-32_768, Math.min(32_767, sum)), true);
  }
  return mono;
}

/**
 * Cut every silence in a mono 16-bit WAV (as `mixToMono` writes it) down to `keepMs`, so a
 * conversation whose driver paused to think plays at the pace it was spoken.
 */
export function trimPauses(wav: Uint8Array, keepMs: number): Uint8Array {
  const view = new DataView(wav.buffer, wav.byteOffset, wav.byteLength);
  const frame = Math.floor(view.getUint32(24, true) / 50) * 2; // 20 ms of samples, in bytes
  const kept: Uint8Array[] = [];
  let quietMs = 0;
  for (let offset = 44; offset + frame <= wav.byteLength; offset += frame) {
    let energy = 0;
    for (let sample = 0; sample < frame; sample += 2) {
      const value = view.getInt16(offset + sample, true);
      energy += value * value;
    }
    quietMs = Math.sqrt(energy / (frame / 2)) < 330 ? quietMs + 20 : 0;
    if (quietMs <= keepMs) kept.push(wav.subarray(offset, offset + frame));
  }
  const out = new Uint8Array(44 + kept.length * frame);
  out.set(wav.subarray(0, 44));
  kept.forEach((bytes, index) => out.set(bytes, 44 + index * frame));
  const header = new DataView(out.buffer);
  header.setUint32(4, out.byteLength - 8, true);
  header.setUint32(40, out.byteLength - 44, true);
  return out;
}

/** Convert a WAV to AAC in an M4A container with `afconvert` on macOS or `ffmpeg` elsewhere. */
export function convertWavToM4a(wavPath: string, m4aPath: string): boolean {
  if (process.platform === "darwin") {
    try {
      if (
        Bun.spawnSync(["afconvert", "-f", "m4af", "-d", "aac", wavPath, m4aPath], {
          stderr: "pipe",
        }).success
      )
        return true;
    } catch {}
  }
  const ffmpeg = Bun.which("ffmpeg");
  if (!ffmpeg) return false;
  try {
    return Bun.spawnSync([ffmpeg, "-y", "-i", wavPath, "-c:a", "aac", "-b:a", "128k", m4aPath], {
      stderr: "pipe",
    }).success;
  } catch {
    return false;
  }
}

/** A Chrome DevTools session on the desktop app's main page. */
export async function attach(debugPort: number) {
  const target = await until("the desktop window", 30_000, async () => {
    const response = await fetch(`http://127.0.0.1:${debugPort}/json/list`).catch(() => undefined);
    const pages = response?.ok
      ? ((await response.json()) as Array<{
          type: string;
          url: string;
          webSocketDebuggerUrl: string;
        }>)
      : [];
    return pages.find((page) => page.type === "page" && page.url.includes("renderer.html"));
  });
  const socket = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((done, fail) => {
    socket.addEventListener("open", done, { once: true });
    socket.addEventListener("error", fail, { once: true });
  });
  let nextId = 0;
  const waiting = new Map<number, { done: (message: any) => void; fail: (error: Error) => void }>();
  socket.addEventListener("message", (event) => {
    const message = JSON.parse(String(event.data));
    waiting.get(message.id)?.done(message);
    waiting.delete(message.id);
  });
  // If the app goes away, fail pending calls instead of waiting on them forever.
  socket.addEventListener("close", () => {
    for (const { fail } of waiting.values()) fail(new Error("The desktop app page closed"));
    waiting.clear();
  });
  const send = (method: string, params: Record<string, unknown>) => {
    if (socket.readyState !== WebSocket.OPEN) throw new Error("The desktop app page closed");
    const id = ++nextId;
    return new Promise<any>((done, fail) => {
      waiting.set(id, { done, fail });
      socket.send(JSON.stringify({ id, method, params }));
    });
  };
  return {
    /** Click a point in the page with trusted mouse input, as the window system would. */
    async click(x: number, y: number): Promise<void> {
      for (const type of ["mousePressed", "mouseReleased"]) {
        const params = { type, x, y, button: "left", clickCount: 1 };
        const reply = await send("Input.dispatchMouseEvent", params);
        if (reply.error) throw new Error(`Page click failed: ${reply.error.message}`);
      }
    },
    async evaluate<T>(expression: string): Promise<T> {
      const reply = await send("Runtime.evaluate", {
        expression,
        awaitPromise: true,
        returnByValue: true,
      });
      const details = reply.result?.exceptionDetails;
      if (reply.error || details)
        throw new Error(
          `Page script failed: ${reply.error?.message ?? details.exception?.description ?? details.text}`,
        );
      return reply.result.result.value as T;
    },
    close: () => socket.close(),
  };
}

const FAREWELL_ENDED = `!!window.overseerSyntheticMic?.trace.some(event => event.type === "overseer.farewell.ended" || event.type === "overseer.phone_call.ended" || event.type === "overseer.voice_call.ended")`;
const SNAPSHOT = `({
  farewellEnded: ${FAREWELL_ENDED},
  activity: document.querySelector("#activity-label")?.textContent ?? "",
  // The status line stays up showing the outcome after a task ends.
  working:
    document.querySelector("#work-status")?.hidden === false &&
    !["Completed", "Failed", "Cancelled"].includes(document.querySelector("#work-status").textContent),
  entries: [...document.querySelectorAll("#timeline .chat-row")].map((entry) => ({
    label: entry.getAttribute("aria-label") ?? "",
    text: entry.querySelector(".chat-prose")?.textContent ?? "",
    kind: entry.getAttribute("aria-label") === "Error" ? "error" : "voice",
  })),
  errors: window.__selftestErrors ?? [],
})`;

/** Voice-provider events with times relative to the first one. */
const TRACE = `(() => {
  const trace = window.overseerSyntheticMic?.trace ?? [];
  return trace.map((event) => ({ ...event, at: event.at - trace[0].at }));
})()`;

/**
 * Whether a request to the conversation endpoint comes from a local driver such as curl. What it
 * says is spoken into a call whose operator has full access to this machine, so a web page must
 * not reach it: browsers send `Origin` on a cross-origin POST, and a DNS-rebound page names its
 * own host.
 */
export function fromLocalDriver(request: Request, port: number): boolean {
  return !request.headers.has("origin") && request.headers.get("host") === `127.0.0.1:${port}`;
}

/**
 * In the app page: a second WebRTC connection whose microphone is what the assistant says and
 * whose voice goes into the scripted microphone. Resolves to its SDP offer.
 */
const PARTNER_OFFER = `(async () => {
  const mic = window.overseerSyntheticMic;
  const peer = (window.__partner = new RTCPeerConnection());
  for (const track of mic.heard.getAudioTracks()) peer.addTrack(track, mic.heard);
  peer.addEventListener("track", (event) => mic.join(event.streams[0] ?? new MediaStream([event.track])));
  const channel = (window.__partnerEvents = peer.createDataChannel("oai-events"));
  channel.addEventListener("message", (message) => {
    try {
      const event = JSON.parse(message.data);
      mic.trace.push({
        at: Date.now(),
        type: "partner." + event.type,
        ...(typeof event.delta === "string" ? { transcript: event.delta } : {}),
        ...(event.usage ? { usage: event.usage } : {}),
      });
    } catch {}
  });
  await peer.setLocalDescription(await peer.createOffer());
  return peer.localDescription.sdp;
})()`;

export type PartnerSessionInput = {
  brief: string;
  voice: string;
  name?: string;
  language?: VoiceLocale;
  assistantName?: string;
};

const PARTNER_FRAMING = defineLocaleCatalog({
  en: {
    named: (name: string, brief: string) =>
      `Your name is ${name}. Introduce yourself by that name.\n\n${brief}`,
    instructions: (scene: string, assistantName: string) =>
      `${scene.trim()}\n\nYou are on a voice call with ${assistantName}. Stay in character the whole time and speak like a real person on the phone: short turns, natural reactions, and let her talk. Never say you are an AI, and never mention a scene, a test or these instructions.`,
    opening: (assistantName: string) =>
      `${assistantName} just picked up and said hello. Open the call in character now.`,
  },
  "es-ES": {
    named: (name: string, brief: string) =>
      `Tu nombre es ${name}. Preséntate con ese nombre.\n\n${brief}`,
    instructions: (scene: string, assistantName: string) =>
      `${scene.trim()}\n\nEstás en una llamada de voz con ${assistantName}. Mantén tu personaje todo el tiempo y habla en español peninsular natural como una persona real por teléfono: turnos cortos, reacciones naturales y déjala hablar. Nunca digas que eres una IA ni menciones una escena, una prueba ni estas instrucciones.`,
    opening: (assistantName: string) =>
      `${assistantName} acaba de descolgar y saludar. Empieza la llamada en personaje ahora.`,
  },
});

/** The GPT-Live session payload for a partner playing the other side of the call. */
export function partnerSessionPayload(partner: PartnerSessionInput) {
  const framing = forLocale(PARTNER_FRAMING, resolveVoiceLocale(partner.language));
  const brief = partner.brief.trim();
  const scene = partner.name ? framing.named(partner.name, brief) : brief;
  const assistantName = partner.assistantName?.trim() || "Kate";
  return {
    session: {
      model: "gpt-live-1.1",
      // Only the main call is recorded. It already has both voices.
      store: false,
      instructions: framing.instructions(scene, assistantName),
      audio: { output: { voice: formatOpenAiLiveVoice(partner.voice) } },
      input: [
        {
          type: "message",
          role: "developer",
          content: [{ type: "input_text", text: framing.opening(assistantName) }],
        },
      ],
    },
  };
}

/** Start a GPT-Live session that plays the other side of the call, briefed by a scene. */
export async function startPartner(
  page: { evaluate<T>(expression: string): Promise<T> },
  partner: PartnerSessionInput,
  apiKey = process.env.OPENAI_API_KEY ?? "",
) {
  const payload = partnerSessionPayload(partner);
  const sdp = await page.evaluate<string>(PARTNER_OFFER);
  const response = await fetch("https://api.openai.com/v1/live/sessions", {
    method: "POST",
    headers: {
      authorization: `Bearer ${apiKey}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      ...payload,
      transport: { type: "webrtc", sdp },
    }),
    signal: AbortSignal.timeout(30_000),
  });
  if (!response.ok)
    throw new Error(`The partner session failed: HTTP ${response.status} ${await response.text()}`);
  const answer = ((await response.json()) as { transport?: { sdp?: string } }).transport?.sdp;
  if (!answer) throw new Error("The partner session returned no SDP answer");
  await page.evaluate(
    `window.__partner.setRemoteDescription({ type: "answer", sdp: ${JSON.stringify(answer)} })`,
  );
}

/** What the assistant has said since a moment in the run, and when she was last audible. */
const heardSince = (since: number) => `(() => {
  const mic = window.overseerSyntheticMic;
  const words = mic.trace.filter(
    (event) => event.at >= ${since} && event.type === "session.output_transcript.delta",
  );
  return {
    text: words.map((event) => event.transcript ?? "").join("").trim(),
    lastAt: Math.max(mic.heardAt, words.at(-1)?.at ?? 0),
  };
})()`;

/** What a caller-supplied partner scene is given once the partner has joined. */
export type PartnerScene = {
  page: Awaited<ReturnType<typeof attach>>;
  /** Saved as `report.json` when the run ends. */
  report: Record<string, unknown>;
  controlPort: number;
  controlToken: string;
};

/**
 * Place one call. `direct` takes over a `--partner` call after the partner joins, and the call ends
 * when it settles. Returns the evidence folder and the report.
 */
export async function placeCall(
  argv: string[],
  direct?: (scene: PartnerScene) => Promise<void>,
): Promise<{ evidence: string; report: Record<string, unknown> }> {
  const selected = parseVoiceSelftestOptions(argv);
  const resolvedOutboundBrief = await resolveOutboundBrief(selected.outboundBrief);
  const resolvedFixtureVault = selected.fixtureVault ? resolve(selected.fixtureVault) : undefined;
  if (resolvedFixtureVault) {
    const info = await stat(resolvedFixtureVault);
    if (!info.isDirectory()) {
      throw new Error(`--fixture-vault "${selected.fixtureVault}" must be a directory`);
    }
  }
  const resolvedFixturePhoneTools = selected.fixturePhoneTools
    ? resolve(selected.fixturePhoneTools)
    : undefined;
  if (resolvedFixturePhoneTools) {
    const info = await stat(resolvedFixturePhoneTools);
    if (!info.isFile()) {
      throw new Error(`--fixture-phone-tools "${selected.fixturePhoneTools}" must be a file`);
    }
  }
  // Runs started together get their own folders; the time comes first, so folders sort by it.
  const stamp = `${new Date().toISOString().replace(/[:.]/gu, "-")}-${crypto.randomUUID().slice(0, 8)}`;
  const evidence = join(projectRoot, ".overseer/voice-selftest", stamp);
  const scratch = await mkdtemp(join(tmpdir(), "overseer-voice-selftest-"));
  const database = join(scratch, "ledger.sqlite");
  const phoneToolsLogPath =
    selected.sessionChannel === "phone_call" || resolvedFixturePhoneTools
      ? join(scratch, "phone-tools-telemetry.jsonl")
      : undefined;
  const children: Array<ReturnType<typeof Bun.spawn>> = [];
  const report: Record<string, unknown> = { startedAt: new Date().toISOString(), turns: [] };
  let page: Awaited<ReturnType<typeof attach>> | undefined;
  let failure: unknown;
  const stopChildren = async () => {
    for (const child of children.toReversed()) {
      child.kill("SIGTERM");
      await Promise.race([child.exited, Bun.sleep(5_000)]);
      if (child.exitCode === null) child.kill("SIGKILL");
    }
  };
  // Children outlive this process if it is killed, so stop them on a signal too.
  const onSignal = () => {
    page?.close();
    void stopChildren()
      .then(() => rm(scratch, { recursive: true, force: true }))
      .finally(() => process.exit(1));
  };
  for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, onSignal);
  try {
    await mkdir(evidence, { recursive: true });
    // Seed the isolated encrypted passphrase store directly on disk (0600 AES-256-GCM) so the
    // plaintext passphrase NEVER passes through env vars, HTTP logs, daemon.log, report.json, or stdout.
    if (selected.ownerPassphrase) {
      const store = new PhoneLinePassphraseStore(scratch);
      await store.setPassphrase(selected.ownerPassphrase);
    }
    if (selected.build) {
      const build = Bun.spawnSync(["bun", "run", "--cwd", "apps/desktop", "build"], {
        cwd: projectRoot,
        stdout: "pipe",
        stderr: "pipe",
      });
      if (!build.success) throw new Error(`Desktop build failed: ${build.stderr.toString()}`);
    }
    const revision = Bun.spawnSync(["git", "rev-parse", "--short", "HEAD"], { cwd: projectRoot });
    const dirty = Bun.spawnSync(["git", "status", "--porcelain"], { cwd: projectRoot });
    report.source = {
      revision: revision.stdout.toString().trim(),
      dirty: dirty.stdout.toString().trim().length > 0,
    };

    if (selected.seedPluginsFrom) {
      const oauthSource = join(selected.seedPluginsFrom, "oauth");
      const oauthDest = join(scratch, "plugin-state", "oauth");
      await mkdir(join(scratch, "plugin-state"), { recursive: true, mode: 0o700 });
      await cp(oauthSource, oauthDest, { recursive: true });
    }

    const [controlPort, debugPort] = [await freePort(), await freePort()];
    const token = crypto.randomUUID();
    const daemonPath = join(evidence, "daemon.log");
    const daemonLog = Bun.file(daemonPath);
    await using daemonOutput = await open(daemonPath, "w", 0o600);
    children.push(
      Bun.spawn(["bun", "run", "apps/control/src/main.ts"], {
        cwd: projectRoot,
        env: {
          ...process.env,
          OVERSEER_OPERATOR_DRIVER: process.env.OVERSEER_OPERATOR_DRIVER || "t3",
          OVERSEER_PORT: String(controlPort),
          OVERSEER_DATABASE: database,
          OVERSEER_CONTROL_TOKEN: token,
          ...(selected.record ? { OVERSEER_RECORD_CALLS_DIR: evidence } : {}),
          ...(selected.record && selected.sessionChannel === "phone_call"
            ? { OVERSEER_VOICE_SELFTEST_ALLOW_PHONE_RECORDING: "1" }
            : {}),
          ...(resolvedFixtureVault ? { OVERSEER_OBSIDIAN_VAULT_ROOT: resolvedFixtureVault } : {}),
          ...(resolvedFixturePhoneTools
            ? { OVERSEER_SELFTEST_PHONE_TOOLS_FIXTURE: resolvedFixturePhoneTools }
            : {}),
          ...(phoneToolsLogPath ? { OVERSEER_SELFTEST_PHONE_TOOLS_LOG: phoneToolsLogPath } : {}),
        },
        stdout: daemonOutput.fd,
        stderr: daemonOutput.fd,
      }),
    );
    await until("overseerd to listen", 30_000, async () => {
      if (children[0]!.exitCode !== null)
        throw new Error(`overseerd exited: ${await daemonLog.text()}`);
      return (await daemonLog.text().catch(() => "")).includes("overseerd listening")
        ? true
        : undefined;
    });

    const controlHeaders = {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
    };
    const capabilitiesRes = await fetch(
      `http://127.0.0.1:${controlPort}/v1/settings/capabilities`,
      { headers: controlHeaders },
    );
    if (!capabilitiesRes.ok)
      throw new Error(`GET /v1/settings/capabilities failed: HTTP ${capabilitiesRes.status}`);
    const capabilities = (await capabilitiesRes.json()) as {
      personas: Array<{ id: string; displayName: string; language?: VoiceLocale }>;
    };
    const defaultsRes = await fetch(`http://127.0.0.1:${controlPort}/v1/settings/defaults`, {
      headers: controlHeaders,
    });
    if (!defaultsRes.ok)
      throw new Error(`GET /v1/settings/defaults failed: HTTP ${defaultsRes.status}`);
    const defaults = (await defaultsRes.json()) as {
      revision: number;
      settings: {
        persona_id: string;
        realtime: Record<string, unknown>;
        [key: string]: unknown;
      };
    };
    const targetPersonaId = selected.persona ?? defaults.settings.persona_id;
    const personaMeta = capabilities.personas.find((persona) => persona.id === targetPersonaId);
    if (!personaMeta) throw new Error(`Unknown persona "${targetPersonaId}"`);
    const personaLocale = resolveVoiceLocale(personaMeta.language);
    if (selected.persona !== undefined || selected.personaVoice !== undefined) {
      const { voice: _drop, ...restRealtime } = defaults.settings.realtime;
      const patchRes = await fetch(`http://127.0.0.1:${controlPort}/v1/settings/defaults`, {
        method: "PATCH",
        headers: controlHeaders,
        body: JSON.stringify({
          expectedRevision: defaults.revision,
          settings: {
            ...defaults.settings,
            persona_id: targetPersonaId,
            realtime: {
              ...restRealtime,
              ...(selected.personaVoice ? { voice: selected.personaVoice } : {}),
            },
          },
        }),
      });
      if (!patchRes.ok)
        throw new Error(
          `PATCH /v1/settings/defaults failed: HTTP ${patchRes.status} ${await patchRes.text()}`,
        );
    }
    report.persona = {
      id: targetPersonaId,
      displayName: personaMeta.displayName,
      language: personaLocale,
      ...(selected.personaVoice ? { voice: selected.personaVoice } : {}),
    };
    const assistantName = personaMeta.displayName.trim() || "Kate";
    const partnerLocale = selected.partnerLang ?? personaLocale;
    const partnerConfig = selected.partner
      ? {
          ...selected.partner,
          voice: selected.partner.voice ?? DEFAULT_PARTNER_VOICES[partnerLocale],
          language: partnerLocale,
          assistantName,
        }
      : undefined;
    if (partnerConfig) {
      report.partner = {
        scene: partnerConfig.scene,
        voice: partnerConfig.voice,
        ...(partnerConfig.name ? { name: partnerConfig.name } : {}),
        language: partnerLocale,
      };
    }

    if (selected.ownerBypass) {
      const phoneRes = await fetch(`http://127.0.0.1:${controlPort}/v1/settings/phone-line`, {
        headers: controlHeaders,
      });
      if (!phoneRes.ok) {
        throw new Error(`GET /v1/settings/phone-line failed: HTTP ${phoneRes.status}`);
      }
      const currentPhone = (await phoneRes.json()) as PhoneLineSettings;
      const { revision: phoneRevision, hasOwnerPassphrase: _ignored, ...restPhone } = currentPhone;
      const putPhoneRes = await fetch(`http://127.0.0.1:${controlPort}/v1/settings/phone-line`, {
        method: "PUT",
        headers: controlHeaders,
        body: JSON.stringify({
          expectedRevision: phoneRevision,
          ...restPhone,
          ownerNumberTestBypass: true,
        }),
      });
      if (!putPhoneRes.ok) {
        throw new Error(
          `PUT /v1/settings/phone-line failed: HTTP ${putPhoneRes.status} ${await putPhoneRes.text()}`,
        );
      }
    }
    if (selected.sessionChannel === "phone_call") {
      report.phoneCall = {
        sessionChannel: selected.sessionChannel,
        callDirection: selected.callDirection ?? "inbound",
        ...(selected.callerNumber ? { callerNumber: selected.callerNumber } : {}),
        ownerBypass: selected.ownerBypass,
        hasOwnerPassphrase: Boolean(selected.ownerPassphrase),
        ...(resolvedOutboundBrief ? { hasOutboundBrief: true } : {}),
        ...(resolvedFixtureVault ? { fixtureVault: resolvedFixtureVault } : {}),
        ...(resolvedFixturePhoneTools ? { fixturePhoneTools: resolvedFixturePhoneTools } : {}),
      };
    }

    if (selected.seedPluginsFrom) {
      const headers = controlHeaders;
      const listRes = await fetch(`http://127.0.0.1:${controlPort}/v1/plugins`, { headers });
      if (!listRes.ok) throw new Error(`GET /v1/plugins failed: HTTP ${listRes.status}`);
      const snap = (await listRes.json()) as {
        plugins: Array<{ name: string; enabled: boolean }>;
      };
      const allowlist = selected.seedPlugins.length > 0 ? new Set(selected.seedPlugins) : undefined;
      for (const plugin of snap.plugins) {
        if (allowlist && !allowlist.has(plugin.name)) continue;
        const enableRes = await fetch(`http://127.0.0.1:${controlPort}/v1/plugins/enable`, {
          method: "POST",
          headers,
          body: JSON.stringify({ plugin: plugin.name, enabled: true }),
        });
        if (!enableRes.ok) {
          throw new Error(
            `Failed to enable seeded plugin "${plugin.name}": HTTP ${enableRes.status}`,
          );
        }
        const permRes = await fetch(`http://127.0.0.1:${controlPort}/v1/plugins/permission`, {
          method: "POST",
          headers,
          body: JSON.stringify({ plugin: plugin.name, permissionTier: "allow_low_risk" }),
        });
        if (!permRes.ok) {
          throw new Error(
            `Failed to set permission tier for seeded plugin "${plugin.name}": HTTP ${permRes.status}`,
          );
        }
      }
      const afterRes = await fetch(`http://127.0.0.1:${controlPort}/v1/plugins`, { headers });
      if (afterRes.ok) report.seededPlugins = await afterRes.json();
    }

    const electron = (
      (await import(resolve(projectRoot, "apps/desktop/node_modules/electron/index.js"))) as {
        default: string;
      }
    ).default;
    await using desktopOutput = await open(join(evidence, "desktop.log"), "w", 0o600);
    children.push(
      Bun.spawn(
        [
          electron,
          resolve(projectRoot, "apps/desktop"),
          ...(process.platform === "linux" ? ["--no-sandbox"] : []),
          `--user-data-dir=${join(scratch, "electron")}`,
          `--remote-debugging-port=${debugPort}`,
          "--synthetic-mic",
          "--mute-audio",
        ],
        {
          cwd: projectRoot,
          env: {
            ...process.env,
            ELECTRON_RUN_AS_NODE: undefined,
            OVERSEER_CONTROL_URL: `ws://127.0.0.1:${controlPort}/v1/control`,
            OVERSEER_CONTROL_TOKEN: token,
            ...(selected.sessionChannel === "phone_call"
              ? {
                  OVERSEER_SELFTEST_SESSION_CHANNEL: "phone_call",
                  ...(selected.callerNumber
                    ? { OVERSEER_SELFTEST_CALLER_NUMBER: selected.callerNumber }
                    : {}),
                  ...(selected.callDirection
                    ? { OVERSEER_SELFTEST_CALL_DIRECTION: selected.callDirection }
                    : {}),
                  ...(resolvedOutboundBrief
                    ? { OVERSEER_SELFTEST_OUTBOUND_BRIEF: resolvedOutboundBrief }
                    : {}),
                }
              : {}),
          },
          stdout: desktopOutput.fd,
          stderr: desktopOutput.fd,
        },
      ),
    );
    page = await attach(debugPort);
    const snapshot = () => page!.evaluate<Snapshot>(SNAPSHOT);
    /** Wait until the call has been idle (listening, no work) for the quiet period. */
    const settle = async (minimumEntries: number, timeoutMs: number) => {
      let quietSince: number | undefined;
      return until("the conversation to settle", timeoutMs, async () => {
        const now = await snapshot();
        if (now.farewellEnded) return now;
        const idle =
          now.activity === "listening" && !now.working && now.entries.length >= minimumEntries;
        quietSince = idle ? (quietSince ?? Date.now()) : undefined;
        return quietSince !== undefined && Date.now() - quietSince >= selected.quietMs
          ? now
          : undefined;
      });
    };

    await until("the app to load", 30_000, async () =>
      (await page!.evaluate<boolean>(
        `document.readyState === "complete" && document.querySelector("#start-session")?.disabled === false`,
      ))
        ? true
        : undefined,
    );
    await page.evaluate(`(() => {
      window.__selftestErrors = [];
      window.addEventListener("error", (event) => window.__selftestErrors.push(String(event.error ?? event.message)));
      window.addEventListener("unhandledrejection", (event) => window.__selftestErrors.push(String(event.reason)));
      document.querySelector("#start-session").click();
    })()`);
    await until("the call to connect", 30_000, async () =>
      (await snapshot()).activity === "listening" ? true : undefined,
    );
    // A partner joins straight away: it takes seconds to connect, and her greeting is for it.
    if (partnerConfig) {
      await until("her voice to arrive", 30_000, async () =>
        (await page!.evaluate<boolean>("Boolean(window.overseerSyntheticMic?.heard)"))
          ? true
          : undefined,
      );
      await startPartner(page, {
        brief: await readFile(partnerConfig.scene, "utf8"),
        voice: partnerConfig.voice,
        name: partnerConfig.name,
        language: partnerConfig.language,
        assistantName: partnerConfig.assistantName,
      });
      console.log(`The partner (${partnerConfig.voice}) joined the call`);
    }
    let seen = selected.partner ? [] : (await settle(0, 30_000)).entries;
    report.opening = seen;

    const lines = selected.says.map((line) => {
      const timed = /^\+(\d+(?:\.\d+)?):(.*)$/su.exec(line);
      return timed
        ? { text: timed[2]!.trim(), afterMs: Number(timed[1]) * 1_000 }
        : { text: line, afterMs: undefined };
    });
    if (selected.conversePort !== undefined) {
      /** Her next stretch of speech after `since`, once she has been silent for a moment. */
      const reply = (since: number) =>
        until(
          "her reply",
          selected.turnTimeoutMs,
          async () => {
            const heard = await page!.evaluate<{ text: string; lastAt: number }>(heardSince(since));
            return heard.text &&
              heard.lastAt > since &&
              Date.now() - heard.lastAt >= selected.replyQuietMs
              ? heard.text
              : undefined;
          },
          100,
        );
      let clips = 0;
      const conversation = new AbortController();
      const server = Bun.serve({
        hostname: "127.0.0.1",
        port: selected.conversePort,
        idleTimeout: 255,
        async fetch(request) {
          const path = new URL(request.url).pathname;
          if (!fromLocalDriver(request, server.port!))
            return new Response("Forbidden\n", { status: 403 });
          if (request.method !== "POST") return new Response("POST only\n", { status: 405 });
          try {
            if (path === "/hangup") {
              conversation.abort();
              return new Response("Hanging up\n");
            }
            const startedAt = Date.now();
            const text = (await request.text()).trim();
            if ((path === "/say" || path === "/play") && text) {
              const clip =
                path === "/say"
                  ? await synthesize(text, join(scratch, `say-${clips++}.wav`), selected.voice)
                  : Buffer.from(await readFile(text)).toString("base64");
              // Like a person, wait for her to finish rather than talk over her.
              await until(
                "her to stop speaking",
                selected.turnTimeoutMs,
                async () =>
                  Date.now() -
                    (await page!.evaluate<number>("window.overseerSyntheticMic.heardAt")) >=
                  selected.replyQuietMs
                    ? true
                    : undefined,
                100,
              );
              await page!.evaluate(`window.overseerSyntheticMic.speak(${JSON.stringify(clip)})`);
            } else if (path !== "/listen") return new Response("Unknown\n", { status: 404 });
            const heard = await reply(Date.now());
            (report.turns as unknown[]).push({
              said: path === "/say" ? text : path === "/play" ? `(played ${text})` : "(listening)",
              tookMs: Date.now() - startedAt,
              heard: [{ label: "Voice", text: heard, kind: "assistant" }],
            });
            return new Response(`${heard}\n`);
          } catch (error) {
            return new Response(`${error instanceof Error ? error.message : String(error)}\n`, {
              status: 500,
            });
          }
        },
      });
      console.log(`She opened with: ${seen.map((entry) => entry.text).join(" ")}`);
      console.log(
        `Conversation is live on http://127.0.0.1:${server.port} (POST /say, /listen, /hangup)`,
      );
      while (!conversation.signal.aborted && !(await snapshot()).farewellEnded)
        await Bun.sleep(300);
      await server.stop();
    }
    if (selected.partner) {
      const deadline = Date.now() + selected.partner.seconds * 1_000;
      if (direct) await direct({ page, report, controlPort, controlToken: token });
      else while (Date.now() < deadline && !(await snapshot()).farewellEnded) await Bun.sleep(250);
      await page.evaluate("window.__partner?.close()");
      // Let her finish whatever she was saying before hanging up.
      await Bun.sleep(2_000);
    }
    let said: string[] = [];
    let startedAt = Date.now();
    for (const [index, line] of lines.entries()) {
      if (line.afterMs !== undefined) await Bun.sleep(line.afterMs);
      else startedAt = Date.now();
      if (await page.evaluate<boolean>(FAREWELL_ENDED))
        throw new Error("Call ended before the remaining scripted turns");
      const clip = await synthesize(line.text, join(scratch, `say-${index}.wav`), selected.voice);
      await page.evaluate(`(() => {
        if (${FAREWELL_ENDED}) throw new Error("Call ended before the remaining scripted turns");
        return window.overseerSyntheticMic.speak(${JSON.stringify(clip)});
      })()`);
      said.push(line.text);
      // A timed next line is spoken into this turn, so the turn is not over yet.
      if (lines[index + 1]?.afterMs !== undefined) continue;
      const after = await settle(seen.length + 1, selected.turnTimeoutMs);
      if (after.farewellEnded && index + 1 < lines.length)
        throw new Error("Call ended before the remaining scripted turns");
      (report.turns as unknown[]).push({
        said: said.join(" / "),
        tookMs: Date.now() - startedAt,
        heard: after.entries.slice(seen.length),
      });
      said = [];
      seen = after.entries;
    }

    // The same button starts a new call once the assistant has hung up or stopSession begins teardown.
    await page.evaluate(
      `document.querySelector("#activity-label")?.textContent !== "Ready" && document.querySelector("#start-session")?.textContent?.trim() !== "Start voice" && document.querySelector("#start-session").click()`,
    );
    await until("the call to end", 20_000, async () =>
      (await snapshot()).activity === "Ready" ? true : undefined,
    );
    report.pageErrors = (await snapshot()).errors;
    report.voiceEvents = await page.evaluate(TRACE);
  } catch (error) {
    failure = error;
    report.error = error instanceof Error ? error.message : String(error);
    report.lastSnapshot = await page?.evaluate<Snapshot>(SNAPSHOT).catch(() => undefined);
    report.voiceEvents ??= await page?.evaluate(TRACE).catch(() => undefined);
    // Hang up anyway, so the daemon can settle the operator thread before it is stopped.
    await page
      ?.evaluate(
        `document.querySelector("#activity-label")?.textContent !== "Ready" && document.querySelector("#start-session")?.textContent?.trim() !== "Start voice" && document.querySelector("#start-session").click()`,
      )
      .catch(() => undefined);
  }
  // The daemon settles the operator thread on hang-up, polling every few seconds. After a
  // failed turn the operator may still be working, so give it longer to finish.
  await Bun.sleep(failure ? 25_000 : 8_000);
  if (selected.record && page) {
    // The daemon saves one stereo WAV per OpenAI Live session (her on the left, the assistant on
    // the right) a few seconds after each session closes; hot-swapped Analysis Mode calls produce
    // multiple segments, so wait for all expected segments, order them chronologically, and stitch
    // them into one continuous recording.
    const expectedSegments = countExpectedRecordingSegments(report.voiceEvents);
    const listWavs = () => sortRecordingSegmentPaths([...new Bun.Glob("*.wav").scanSync(evidence)]);
    const wavs =
      (await until("the call recording", 90_000, async () => {
        const found = listWavs();
        return found.length >= expectedSegments ? found : undefined;
      }).catch(() => listWavs())) ?? [];
    if (wavs.length > 0) {
      const segmentPaths = wavs.map((file) => join(evidence, file));
      const stereoSegments = await Promise.all(segmentPaths.map((file) => readFile(file)));
      const stereo = concatStereoWavs(stereoSegments);
      const mono = join(scratch, "recording-mono.wav");
      await writeFile(mono, mixToMono(stereo));
      const recording = join(evidence, "recording.m4a");
      const converted = convertWavToM4a(mono, recording);
      if (converted) {
        report.recording = recording;
      } else if (segmentPaths.length > 1) {
        const stitchedWav = join(evidence, "recording.wav");
        await writeFile(stitchedWav, stereo);
        report.recording = stitchedWav;
      } else {
        report.recording = segmentPaths[0];
      }
      if (segmentPaths.length > 1) report.recordingSegments = segmentPaths;
      if (selected.conversePort !== undefined) {
        const tight = join(evidence, "recording-tight.m4a");
        await writeFile(mono, trimPauses(mixToMono(stereo), 700));
        if (convertWavToM4a(mono, tight)) report.recordingTight = tight;
      }
      report.recordingAnalysis = analyzeRecording(stereo);
    } else report.recordingError = "No recording arrived within 90 seconds";
  }
  try {
    const ledger = new Database(database, { readonly: true });
    report.events = ledger
      .query<{ sequence: number; event_type: string; payload: string | null }, []>(
        "SELECT sequence, event_type, json_extract(envelope_json, '$.payload') AS payload FROM session_events ORDER BY created_at, sequence",
      )
      .all()
      .map((row) => ({
        sequence: row.sequence,
        type: row.event_type,
        payload: row.payload ? (JSON.parse(row.payload) as unknown) : null,
      }));
    report.operatorThreads = ledger
      .query<{ thread: string }, []>(
        "SELECT opencode_session_id AS thread FROM operator_thread_bindings",
      )
      .all()
      .map((row) => row.thread);
    try {
      report.subagents = ledger
        .query<
          {
            agent_id: string;
            agent_type: string;
            task_name: string;
            plugins_json: string;
            status: string;
            summary: string | null;
            last_error: string | null;
            loaded_skills_json: string;
            created_at: string;
            updated_at: string;
          },
          []
        >(
          "SELECT agent_id, agent_type, task_name, plugins_json, status, summary, last_error, loaded_skills_json, created_at, updated_at FROM brain_subagents ORDER BY created_at",
        )
        .all()
        .map((row) => ({
          agentId: row.agent_id,
          agentType: row.agent_type,
          taskName: row.task_name,
          plugins: JSON.parse(row.plugins_json) as string[],
          status: row.status,
          summary: row.summary,
          lastError: row.last_error,
          loadedSkills: JSON.parse(row.loaded_skills_json) as string[],
          createdAt: row.created_at,
          updatedAt: row.updated_at,
        }));
      report.subagentEvents = ledger
        .query<
          {
            seq: number;
            agent_id: string;
            event_type: string;
            detail_json: string;
            created_at: string;
          },
          []
        >(
          "SELECT seq, agent_id, event_type, detail_json, created_at FROM brain_subagent_events ORDER BY seq",
        )
        .all()
        .map((row) => ({
          seq: row.seq,
          agentId: row.agent_id,
          eventType: row.event_type,
          detail: JSON.parse(row.detail_json) as Record<string, unknown>,
          createdAt: row.created_at,
        }));
    } catch {
      // Older ledgers without subagent tables omit subagent diagnostics.
    }
    ledger.close();
  } catch (error) {
    // No ledger means the daemon never got as far as creating it.
    report.ledgerError = error instanceof Error ? error.message : String(error);
  } finally {
    for (const signal of ["SIGINT", "SIGTERM"] as const) process.off(signal, onSignal);
    page?.close();
    await stopChildren();
    if (phoneToolsLogPath) {
      report.phoneTools = await readPhoneToolsTelemetrySummary(phoneToolsLogPath);
    }
    await rm(scratch, { recursive: true, force: true });
    report.finishedAt = new Date().toISOString();
    const safeReport = redactSecretFromReport(report, selected.ownerPassphrase);
    Object.assign(report, safeReport);
    await writeFile(join(evidence, "report.json"), `${JSON.stringify(safeReport, null, 2)}\n`);
  }

  for (const turn of report.turns as Array<{
    said: string;
    tookMs: number;
    heard: TimelineEntry[];
  }>) {
    console.log(`\nSAID   ${turn.said}   (${(turn.tookMs / 1_000).toFixed(1)} s)`);
    for (const entry of turn.heard)
      console.log(`${entry.label.toUpperCase().padEnd(6)} ${entry.text}`);
  }
  const analysis = report.recordingAnalysis as ReturnType<typeof analyzeRecording> | undefined;
  if (analysis)
    console.log(
      `\nShe started speaking ${analysis.responseDelaysMs.map((ms) => `${(ms / 1_000).toFixed(1)} s`).join(", ")} after each time the user stopped.`,
    );
  if (report.recording) console.log(`Recording: ${report.recording}`);
  if (report.recordingTight) console.log(`Without the pauses: ${report.recordingTight}`);
  console.log(`Evidence: ${evidence}`);
  if (failure) console.error(`FAILED: ${report.error}`);
  return { evidence, report };
}

if (import.meta.main) {
  const { report } = await placeCall(process.argv.slice(2));
  if (report.error) process.exit(1);
}
