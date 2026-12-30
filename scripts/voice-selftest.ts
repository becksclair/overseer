/**
 * Scripted voice call against the real stack, with no human and no microphone.
 *
 * Starts an isolated overseerd (own port, ledger and token, and on Linux behind the wall of
 * `lab-wall.ts` with a home of its own) and the desktop app with a scripted
 * microphone, speaks each `--say` line with macOS `say`, waits for the conversation to settle
 * after each one, hangs up, and writes what happened (timeline, ledger events, Brain binding) to
 * `.overseer/voice-selftest/<timestamp>/report.json`.
 *
 * Usage: bun run voice:selftest --say "First thing to say" [--say "Second"] [options]
 * For the guided Apparition journeys, see scripts/voice-apparition.md.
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
 *                          natural speed until the call is over, or --partner-s seconds have
 *                          passed (default 180)
 *   --beats <1,4-6>        play only these numbered beats of the scene, in a call to match. For
 *                          iterating: the whole scene is what proves a change
 *   --partner-voice <v>    the partner's gpt-live voice (default willow, or Dani for es-ES;
 *                          "female" selects willow for en or Madrid Viva for es-ES; also accepts
 *                          "dani-valencia-vivo", "dani-valencia", "dani-madrid", "elena-madrid",
 *                          or any built-in / voice_* ID)
 *   --partner-name <name>  the partner's name in the scene (default: none given)
 *   --partner-lang <locale> partner framing language: en, es-ES or it-IT (default: the persona's)
 *   --partner-audio-profile <profile> phone/ambient audio impairment for the partner's voice:
 *                          clean (default), restaurant, workshop, street, callcenter, kitchen,
 *                          commute
 *   --partner-noise-level <0..1> override the profile's ambient noise floor
 *   --partner-answer-loss    interrupt the first reply after the assistant speaks (no transcript cues)
 *   --partner-glitch-rate <0..1> override the profile's cellular dropout/glitch rate
 *   --partner-audio-seed <n> deterministic non-negative uint32 seed for noise and glitches
 *                          (default 1337)
 *   --takeover-after-assistant-turns <n> in a partner call, trigger an owner takeover after n
 *                          assistant turns (POST /v1/phone-line/active-call/take-over), emit
 *                          `owner_takeover` telemetry and stop the assistant cleanly
 *   --dtmf-partner-bridge  forward `dtmf_sent` telemetry digits to the partner as system cues
 *   --phone-hold <side:turn:seconds,...> the phone that carries the call puts it on hold in the
 *                          middle of that turn, as while the owner takes another call there. "her"
 *                          is the assistant and "them" the partner, as in her:2:12,them:3:60. No
 *                          sound gets through meanwhile. Needs a processed audio profile
 *   --hold-resume-after-ms <ms> wake the partner once it has said nothing for this long
 *   --persona <id>         persona to select on the disposable daemon before calling (e.g. marta)
 *                          (kate-public and marta-public need --session-channel phone_call)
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
 *   --brain-evidence       keep the Brain's messages, tokens and timings in brain-evidence.json
 *   --no-build             never build the desktop app, and place no call if it is out of date
 *                          (default: build it when a source has changed)
 *   --fork-from <providerSessionId> fork a recorded synthetic GPT-Live 1.2 session (standard only).
 *                          Use report.json's providerSessionId as the next checkpoint, never a URL.
 *   --no-record            do not record the call (by default OpenAI stores the call for 30
 *                          days and its audio is saved next to the report as recording.m4a)
 *   --speech-eagerness <v> GPT-Live reply pacing: low, medium, or high
 *   --brain-effort <v>     the Brain's reasoning effort (default: a fresh install's, which is low)
 *   --analysis-evidence    capture companion IDs, routes, counts and timing for scripted QA only
 *   --start-in-analysis    begin the call from the idle Analysis button instead of Start voice
 *   --program-tool         put sky-cua's program tool behind the wall (Linux), so that a worker
 *                          can run programs and write files. Never with --seed-plugins-from
 *                          or --apparition-lab
 *   --with-brain           load allowlisted Brain/Fireworks/OpenAI credentials from
 *                          ~/.overseer/daemon.env into the isolated selftest daemon (never DB,
 *                          Hindsight, public origin, or tokens) so Analysis Brain queries work
 *                          in one command
 *   --session-channel <c>  optional session channel: standard (default) or phone_call
 *   --caller-number <e164> optional E.164 caller ID hint for phone_call evals (e.g. +34600000101)
 *   --call-direction <dir> optional phone_call direction: inbound (default) or outbound
 *   --owner-passphrase <s> optional spoken passphrase seeded into the disposable daemon's encrypted
 *                          PhoneLinePassphraseStore (never logged to daemon.log, report.json, or stdout)
 *                          With --caller-number, that number is the owner's and is asked for it
 *   --owner-number         --caller-number is the owner's, and the line asks it for nothing
 *   --owner-bypass         set ownerNumberTestBypass=true on the disposable daemon
 *   --outbound-brief <v>   optional outbound errand brief (file path or inline text)
 *   --fixture-vault <dir>  point the disposable daemon's Obsidian root at a synthetic fixture vault
 *   --fixture-phone-tools <json> deterministic mock backend for calendar / lookup / public web tools
 *   --fixture-live-context <json> synthetic owner dossier, episodes, calendar, T3, and memory fixture
 *   --no-live-context      disable the owner startup context briefing and episodic memory (A/B baseline)
 *
 * Needs OPENAI_API_KEY, from .env, ~/.overseer/daemon.env or the shell, in that order.
 * The operator runs with full access: keep prompts read-only.
 */
import { APPARITION_PORT, setupApparitionLab, guardLabCall, labUsage } from "./apparition-lab.ts";
import { Database } from "bun:sqlite";
import { seedCallback, callbackEvidence } from "./phone-callback-fixture.ts";
import { constants, readFileSync } from "node:fs";
import { cp, mkdir, mkdtemp, open, readFile, rm, stat, writeFile } from "node:fs/promises";
import { homedir, tmpdir, userInfo } from "node:os";
import { basename, join, resolve } from "node:path";
import { loadBundledPersonas, personaCallLanguage } from "../packages/personas/src/index.ts";
import {
  CALL_LANGUAGES,
  dbToLinearGain,
  e164PhoneNumberSchema,
  formatOpenAiLiveVoice,
  openAiSpeechEagernessSchema,
  phoneCallDirectionSchema,
  phoneLinePassphraseInputSchema,
  resolveBrainEffort,
  resolveCallLanguage,
  resolveVoiceOptionOutputGainDb,
  withOperatorOption,
  type BrainCapabilities,
  type CallLanguage,
  type CallLanguageCatalog,
  type OpenAiSpeechEagerness,
  type OperatorSettings,
  type PersonaAudience,
  type PersonaVoiceOption,
  type PhoneCallDirection,
  type PhoneLineSettings,
} from "../packages/protocol/src/index.ts";
import { PhoneLinePassphraseStore } from "../apps/control/src/phone-line-passphrase.ts";
import {
  type PassphraseFinder,
  passphraseFinder,
} from "../apps/control/src/passphrase-spellings.ts";
import {
  createPhoneToolsTelemetryWriter,
  readPhoneToolsTelemetrySummary,
} from "../apps/control/src/phone-selftest-fixture.ts";
import { runEffortSchema } from "../packages/operator-contract/src/index.ts";
import { sessionChannelSchema, type SessionChannel } from "../apps/control/src/session-channel.ts";
import { ANALYSIS_V2_SCENES, outputTranscript } from "./analysis-v2-scenes.ts";
import { businessCallRecords } from "../apps/control/src/business-calls.ts";
import { priceLlmUsage } from "../apps/control/src/usage-pricing.ts";
import { UsageStore } from "../apps/control/src/usage-store.ts";
import type { UsageObserver } from "../packages/provider-openai/src/request-usage.ts";
import { freePort } from "../packages/test-support/src/index.ts";
import { freshDesktop } from "./desktop-freshness.ts";
import {
  assertWall,
  blankSignIns,
  isCodexBrainModel,
  labDatabase,
  labOpen,
  labRead,
  labText,
  labTextIfThere,
  labWrite,
  spawnWalled,
  type Walled,
} from "./lab-wall.ts";
import { NO_PURPOSE, openPaidRun, opensKeys, projectOpenAiKey } from "./project-env.ts";
import { beatsSeconds, parseBeats, withBeats } from "./scene-beats.ts";
import { createSceneJudge, followScene } from "./scene-end.ts";
import { readAloud } from "./script-voice.ts";
import { createReader, RehearsalLine, rehearsalUsd } from "./voice-rehearsal.ts";
import { liveUsd, meterCalls, noteCall, type CallLine, type CallNote } from "./voice-spend.ts";
import type { Turn } from "./voice-takes.ts";

const projectRoot = resolve(import.meta.dir, "..");

export const DEFAULT_PARTNER_VOICES: CallLanguageCatalog<string> = {
  en: "willow",
  "es-ES": "voice_6b269624c38081919a0eb65b07c6e96a",
  "it-IT": "voice_6b33060766d0819197839e9eef8dde70",
};

/** Dedicated female partner voices per locale (for Bex or other female counterparts). */
export const FEMALE_PARTNER_VOICES: CallLanguageCatalog<string> = {
  en: "willow",
  "es-ES": "voice_6b2495e7072081918a470e776700814c",
  "it-IT": "voice_6b33061d27fc81919caadf284ece9211",
};

const DANI_LEGACY_MADRID_VOICE = "voice_6b2495426be88191a1cf6dbaf784c283";
const PARTNER_VOICE_ALIASES: Readonly<Record<string, string>> = {
  "dani-valencia-vivo": DEFAULT_PARTNER_VOICES["es-ES"],
  "dani-valencia": DEFAULT_PARTNER_VOICES["es-ES"],
  "dani-madrid": DANI_LEGACY_MADRID_VOICE,
  "elena-madrid": "voice_6b267cbb89148191be1c6856d634b638",
};

/**
 * Resolves `--partner-voice` for a given locale: omitted -> locale default (`willow` / Dani),
 * `"female"` -> locale female partner voice (`willow` / Madrid Viva), named custom
 * Prompt-to-Voice aliases (`dani-valencia-vivo`, `dani-valencia`, legacy `dani-madrid`,
 * `elena-madrid`) -> their `voice_*` IDs, and any other built-in or `voice_*` ID passes through
 * unchanged.
 */
export function resolvePartnerVoice(voice: string | undefined, locale: CallLanguage): string {
  const trimmed = voice?.trim();
  if (!trimmed) return DEFAULT_PARTNER_VOICES[locale];
  if (trimmed === "female") return FEMALE_PARTNER_VOICES[locale];
  return PARTNER_VOICE_ALIASES[trimmed] ?? trimmed;
}

type TimelineEntry = { label: string; text: string; kind: string };
type Snapshot = {
  waitingForAnalysisPeer: boolean;
  lastResponseAt: number;
  lastSpokenAt: number;
  farewellEnded: boolean;
  activity: string;
  working: boolean;
  entries: (TimelineEntry & { id: string })[];
  errors: string[];
};

export const PARTNER_AUDIO_PROFILES = [
  "clean",
  "restaurant",
  "workshop",
  "street",
  "callcenter",
  "kitchen",
  "commute",
] as const;
export type PartnerAudioProfile = (typeof PARTNER_AUDIO_PROFILES)[number];

export type PartnerAudioConfig = {
  profile: PartnerAudioProfile;
  /** Ambient noise floor, 0..1 (profile default when omitted). */
  noiseLevel: number;
  answerLoss?: boolean;
  /** Cellular dropout/glitch rate, 0..1 (profile default when omitted). */
  glitchRate: number;
  /** Deterministic uint32 seed for noise synthesis and glitch timing. */
  seed: number;
};

const DEFAULT_PARTNER_AUDIO_SEED = 1337;

const PARTNER_AUDIO_DEFAULTS: Readonly<
  Record<PartnerAudioProfile, { noiseLevel: number; glitchRate: number }>
> = {
  clean: { noiseLevel: 0, glitchRate: 0 },
  restaurant: { noiseLevel: 0.8, glitchRate: 0.45 },
  workshop: { noiseLevel: 0.72, glitchRate: 0.58 },
  street: { noiseLevel: 0.85, glitchRate: 0.55 },
  callcenter: { noiseLevel: 0.75, glitchRate: 0.65 },
  kitchen: { noiseLevel: 0.88, glitchRate: 0.45 },
  commute: { noiseLevel: 0.82, glitchRate: 0.65 },
};

export function resolvePartnerAudioConfig(input?: {
  profile?: PartnerAudioProfile;
  noiseLevel?: number;
  glitchRate?: number;
  seed?: number;
}): PartnerAudioConfig {
  const profile = input?.profile ?? "clean";
  if (!(PARTNER_AUDIO_PROFILES as readonly string[]).includes(profile)) {
    throw new Error(
      `Unsupported partner audio profile "${profile}". Expected one of: ${PARTNER_AUDIO_PROFILES.join(", ")}`,
    );
  }
  const defaults = PARTNER_AUDIO_DEFAULTS[profile];
  const noiseLevel = input?.noiseLevel ?? defaults.noiseLevel;
  const glitchRate = input?.glitchRate ?? defaults.glitchRate;
  const seed = input?.seed ?? DEFAULT_PARTNER_AUDIO_SEED;
  if (!Number.isFinite(noiseLevel) || noiseLevel < 0 || noiseLevel > 1) {
    throw new Error("Partner noise level must be a number between 0 and 1");
  }
  if (!Number.isFinite(glitchRate) || glitchRate < 0 || glitchRate > 1) {
    throw new Error("Partner glitch rate must be a number between 0 and 1");
  }
  if (!Number.isFinite(seed) || !Number.isInteger(seed) || seed < 0) {
    throw new Error("Partner audio seed must be a non-negative integer");
  }
  return { profile, noiseLevel, glitchRate, seed };
}

export type VoiceSelftestOptions = {
  says: string[];
  voice: string | undefined;
  turnTimeoutMs: number;
  quietMs: number;
  conversePort: number | undefined;
  replyQuietMs: number;
  persona: string | undefined;
  personaVoice: string | undefined;
  partnerLang: CallLanguage | undefined;
  partner:
    | {
        scene: string;
        voice: string | undefined;
        name: string | undefined;
        seconds: number;
        /** Only these beats of the scene. */
        beats?: number[];
        audio: PartnerAudioConfig;
      }
    | undefined;
  apparitionLab?: string;
  seedPluginsFrom: string | undefined;
  seedPlugins: string[];
  build: boolean;
  record: boolean;
  /** On a rehearsal, text models find the words over a local line. There is no voice to record. */
  line: CallLine;
  forkFrom?: string;
  speechEagerness: OpenAiSpeechEagerness | undefined;
  brainEffort: BrainEffort | undefined;
  withBrain: boolean;
  analysisEvidence: boolean;
  startInAnalysis: boolean;
  /** Keep the Brain's messages, token usage and timings from the scratch ledger and log. */
  brainEvidence: boolean;
  /** The wall holds the program tool too, so that a worker can run programs and write files. */
  programTool: boolean;
  sessionChannel: SessionChannel | undefined;
  callerNumber: string | undefined;
  callDirection: PhoneCallDirection | undefined;
  ownerPassphrase: string | undefined;
  ownerNumber: boolean;
  ownerBypass: boolean;
  outboundBrief: string | undefined;
  fixtureVault: string | undefined;
  fixturePhoneTools: string | undefined;
  fixtureLiveContext: string | undefined;
  liveContext: boolean;
  /** Trigger an owner takeover after this many assistant turns (partner scenes). */
  takeoverAfterAssistantTurns: number | undefined;
  /** Forward phone-tools `dtmf_sent` records to the partner as system cues. */
  dtmfPartnerBridge: boolean;
  /** When the phone that carries the call puts it on hold, and for how long. */
  phoneHolds: PhoneHoldAt[];
  /** Wake the partner once it has said nothing for this long, e.g. after putting a call on hold. */
  holdResumeAfterMs: number | undefined;
};

const providerSessionIdPattern = /^[A-Za-z0-9_-]{1,256}$/u;

export function parseForkFrom(value: string | undefined, previous?: string): string {
  if (
    previous !== undefined ||
    !value ||
    value.startsWith("--") ||
    !providerSessionIdPattern.test(value)
  )
    throw new Error("--fork-from requires a single provider session ID, not a URL");
  return value;
}

export type BrainEffort = ReturnType<typeof runEffortSchema.parse>;

export function parseBrainEffort(value: string): BrainEffort {
  const parsed = runEffortSchema.safeParse(value);
  if (!parsed.success)
    throw new Error(
      `Unsupported --brain-effort "${value}". Expected one of: ${runEffortSchema.options.join(", ")}`,
    );
  return parsed.data;
}

/**
 * The effort the Brain's model will run at. The daemon swaps an effort the model lacks for the
 * model's default, so asking for one is refused here instead of being measured as something else.
 */
export function modelBrainEffort(
  requested: BrainEffort | undefined,
  options: OperatorSettings["options"],
  brain: BrainCapabilities | undefined,
): string | undefined {
  const values = brain?.effort?.values.map(String) ?? [];
  if (requested !== undefined && !values.includes(requested))
    throw new Error(
      `${brain?.model_label ?? "The Brain's model"} does not take --brain-effort "${requested}". It takes: ${values.join(", ") || "none that it reports"}`,
    );
  return requested ?? (brain?.effort ? resolveBrainEffort(options, brain.effort).value : undefined);
}

export function parseVoiceSelftestOptions(
  argv: string[],
  guided = false,
  platform: string = process.platform,
): VoiceSelftestOptions {
  let forkFrom: string | undefined;
  const says: string[] = [];
  const seedPlugins: string[] = [];
  const values = new Map<string, string>();
  const flags = new Set<string>();
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index]!;
    if (
      argument === "--no-build" ||
      argument === "--no-record" ||
      argument === "--owner-number" ||
      argument === "--owner-bypass" ||
      argument === "--no-live-context" ||
      argument === "--analysis-evidence" ||
      argument === "--start-in-analysis" ||
      argument === "--with-brain" ||
      argument === "--brain-evidence" ||
      argument === "--partner-answer-loss" ||
      argument === "--dtmf-partner-bridge" ||
      argument === "--program-tool"
    )
      flags.add(argument);
    else if (argument === "--fork-from") forkFrom = parseForkFrom(argv[++index], forkFrom);
    else if (argument.startsWith("--fork-from="))
      throw new Error("Use --fork-from <providerSessionId>");
    else if (argument === "--say") says.push(argv[++index] ?? "");
    else if (argument === "--seed-plugin") seedPlugins.push(argv[++index] ?? "");
    else if (argument.startsWith("--")) values.set(argument, argv[++index] ?? "");
    else throw new Error(`Unexpected argument: ${argument}`);
  }
  if (forkFrom) {
    if (argv.includes("--no-record")) throw new Error("--fork-from requires recording");
    const phoneOptions = [
      "--caller-number",
      "--call-direction",
      "--owner-passphrase",
      "--owner-number",
      "--owner-bypass",
      "--outbound-brief",
      "--fixture-phone-tools",
      "--takeover-after-assistant-turns",
      "--dtmf-partner-bridge",
      "--hold-resume-after-ms",
      "--phone-hold",
    ];
    if (
      values.get("--session-channel") === "phone_call" ||
      phoneOptions.some((name) => flags.has(name) || values.has(name))
    )
      throw new Error("--fork-from cannot be used with phone calls or phone tools");
  }
  const converse = values.has("--converse");
  const partner = values.get("--partner");
  const partnerLang = values.get("--partner-lang");
  if (
    [guided, converse, partner !== undefined, says.length > 0].filter(Boolean).length !== 1 ||
    says.some((line) => !line.trim())
  )
    throw new Error('Give --say "<what to say>" lines, or --converse <port>, or --partner <scene>');
  const rawBeats = values.get("--beats");
  if (rawBeats !== undefined && partner === undefined)
    throw new Error("--beats chooses from the scene of a --partner");
  const beats = rawBeats === undefined ? undefined : parseBeats(rawBeats);
  const line = values.get("--line") ?? (process.env.OVERSEER_VOICE_LINE || "live");
  if (line !== "rehearsal" && line !== "live")
    throw new Error("--line and OVERSEER_VOICE_LINE take rehearsal or live");
  if (line === "rehearsal" && (forkFrom || flags.has("--analysis-evidence")))
    throw new Error("--fork-from and --analysis-evidence need --line live");
  // A NaN timeout would disable every deadline in `until` and hang the run.
  const numeric = (name: string, fallback: number) => {
    const value = Number(values.get(name) ?? fallback);
    if (!Number.isFinite(value) || value < 0) throw new Error(`${name} needs a number`);
    return value;
  };
  const rawChannel = values.get("--session-channel");
  if (guided && (rawChannel === "phone_call" || forkFrom || flags.has("--analysis-evidence")))
    throw new Error("Guided turns require a fresh standard call");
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
  const rawSpeechEagerness = values.get("--speech-eagerness");
  let speechEagerness: OpenAiSpeechEagerness | undefined;
  if (rawSpeechEagerness !== undefined) {
    const parsed = openAiSpeechEagernessSchema.safeParse(rawSpeechEagerness);
    if (!parsed.success) {
      throw new Error(
        `Unsupported --speech-eagerness "${rawSpeechEagerness}". Expected one of: low, medium, high`,
      );
    }
    speechEagerness = parsed.data;
  }
  const rawBrainEffort = values.get("--brain-effort");
  const brainEffort = rawBrainEffort === undefined ? undefined : parseBrainEffort(rawBrainEffort);
  const rawCaller = values.get("--caller-number");
  let callerNumber: string | undefined;
  if (rawCaller !== undefined) {
    const parsed = e164PhoneNumberSchema.safeParse(rawCaller);
    if (!parsed.success) {
      throw new Error(
        `Invalid --caller-number "${rawCaller}". Expected strict E.164 (e.g. +34600000101)`,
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
  if (flags.has("--owner-number") && (!callerNumber || ownerPassphrase))
    throw new Error("--owner-number needs --caller-number and no --owner-passphrase");
  const outboundBrief = values.get("--outbound-brief")?.trim() || undefined;
  const fixtureVault = values.get("--fixture-vault")?.trim() || undefined;
  const fixturePhoneTools = values.get("--fixture-phone-tools")?.trim() || undefined;
  const fixtureLiveContext = values.get("--fixture-live-context")?.trim() || undefined;
  const rawAudioProfile = values.get("--partner-audio-profile") ?? "clean";
  if (!(PARTNER_AUDIO_PROFILES as readonly string[]).includes(rawAudioProfile)) {
    throw new Error(
      `Unsupported --partner-audio-profile "${rawAudioProfile}". Expected one of: ${PARTNER_AUDIO_PROFILES.join(", ")}`,
    );
  }
  const unitInterval = (name: string): number | undefined => {
    const raw = values.get(name);
    if (raw === undefined) return undefined;
    const value = Number(raw);
    if (raw.trim() === "" || !Number.isFinite(value) || value < 0 || value > 1) {
      throw new Error(`${name} needs a number between 0 and 1`);
    }
    return value;
  };
  const rawAudioSeed = values.get("--partner-audio-seed");
  let audioSeed: number | undefined;
  if (rawAudioSeed !== undefined) {
    audioSeed = Number(rawAudioSeed);
    if (
      rawAudioSeed.trim() === "" ||
      !Number.isFinite(audioSeed) ||
      !Number.isInteger(audioSeed) ||
      audioSeed < 0
    ) {
      throw new Error("--partner-audio-seed needs a non-negative integer");
    }
  }
  const audio = resolvePartnerAudioConfig({
    profile: rawAudioProfile as PartnerAudioProfile,
    noiseLevel: unitInterval("--partner-noise-level"),
    glitchRate: unitInterval("--partner-glitch-rate"),
    seed: audioSeed,
  });
  if (flags.has("--partner-answer-loss")) {
    if (audio.profile === "clean") throw Error("Answer loss requires a processed partner profile");
    audio.answerLoss = true;
  }
  const rawTakeover = values.get("--takeover-after-assistant-turns");
  let takeoverAfterAssistantTurns: number | undefined;
  if (rawTakeover !== undefined) {
    const parsed = Number(rawTakeover);
    if (rawTakeover.trim() === "" || !Number.isInteger(parsed) || parsed < 1) {
      throw new Error("--takeover-after-assistant-turns must be a positive integer");
    }
    takeoverAfterAssistantTurns = parsed;
  }
  const rawHoldResume = values.get("--hold-resume-after-ms");
  let holdResumeAfterMs: number | undefined;
  if (rawHoldResume !== undefined) {
    const parsed = Number(rawHoldResume);
    if (rawHoldResume.trim() === "" || !Number.isInteger(parsed) || parsed < 1) {
      throw new Error("--hold-resume-after-ms must be a positive integer");
    }
    holdResumeAfterMs = parsed;
  }
  const phoneHolds = parsePhoneHolds(values.get("--phone-hold"));
  if (phoneHolds.length) {
    if (!partner || sessionChannel !== "phone_call")
      throw new Error("--phone-hold needs a --partner on a phone_call");
    if (audio.profile === "clean")
      throw new Error("--phone-hold needs a processed --partner-audio-profile");
  }
  if (values.get("--seed-plugins-from") && !seedPlugins.some((name) => name.trim()))
    throw new Error(
      "--seed-plugins-from copies real sign-ins into the call's home: name each plugin it may copy with --seed-plugin",
    );
  if (flags.has("--program-tool")) {
    const secret = ["--seed-plugins-from", "--apparition-lab"].find((name) => values.has(name));
    if (secret)
      throw new Error(
        `--program-tool never goes with ${secret}: a program could send what it puts in the home anywhere`,
      );
    // Elsewhere there is no wall to put the tool behind, and the report would still name it.
    if (platform !== "linux")
      throw new Error("--program-tool puts the tool behind the wall, which only Linux has");
  }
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
            if (!(CALL_LANGUAGES as readonly string[]).includes(partnerLang))
              throw new Error(
                `Unsupported --partner-lang "${partnerLang}". Expected one of: ${CALL_LANGUAGES.join(", ")}`,
              );
            return partnerLang as CallLanguage;
          })(),
    partner: partner
      ? {
          scene: partner,
          voice: values.get("--partner-voice"),
          name: values.get("--partner-name"),
          seconds: numeric("--partner-s", beats ? beatsSeconds(beats) : 180),
          ...(beats && { beats }),
          audio,
        }
      : undefined,
    apparitionLab: values.get("--apparition-lab"),
    seedPluginsFrom: values.get("--seed-plugins-from"),
    seedPlugins: seedPlugins.filter((name) => name.trim().length > 0),
    build: !flags.has("--no-build"),
    record: line === "live" && !flags.has("--no-record"),
    line,
    forkFrom,
    speechEagerness,
    brainEffort,
    withBrain: flags.has("--with-brain"),
    programTool: flags.has("--program-tool"),
    analysisEvidence: flags.has("--analysis-evidence"),
    startInAnalysis: flags.has("--start-in-analysis"),
    brainEvidence: flags.has("--brain-evidence"),
    sessionChannel,
    callerNumber,
    callDirection,
    ownerPassphrase,
    ownerNumber: flags.has("--owner-number"),
    ownerBypass: flags.has("--owner-bypass"),
    outboundBrief,
    fixtureVault,
    fixturePhoneTools,
    fixtureLiveContext,
    liveContext: !flags.has("--no-live-context"),
    takeoverAfterAssistantTurns,
    dtmfPartnerBridge: flags.has("--dtmf-partner-bridge"),
    holdResumeAfterMs,
    phoneHolds,
  };
}

export type PhoneHoldAt = { side: "her" | "them"; turn: number; seconds: number };

export const parsePhoneHolds = (value: string | undefined): PhoneHoldAt[] =>
  (value?.split(",") ?? []).map((one) => {
    const [, side, turn, seconds] = /^(her|them):([1-9]\d?):([1-9]\d{0,2})$/u.exec(one) ?? [];
    if (!side)
      throw new Error("--phone-hold takes <her|them>:<turn>:<seconds>, separated by commas");
    return { side: side as PhoneHoldAt["side"], turn: Number(turn), seconds: Number(seconds) };
  });

export type PartnerTraceEvent = { at: number; type: string; transcript?: string };

/** The words that the other side can have heard, which are none while the phone has the call on hold. */
export function wordsThatCameThrough(trace: readonly PartnerTraceEvent[]) {
  let onHold = false;
  return trace.filter(({ type, transcript }) => {
    if (type.startsWith("phone_line.o")) onHold = type === "phone_line.on_hold";
    return !onHold || transcript === undefined;
  });
}

/** Whose turn it is and how many each side has had. A turn lasts until the other side speaks. */
export function phoneTurn(trace: readonly PartnerTraceEvent[]) {
  const turns = { her: 0, them: 0 };
  let side: PhoneHoldAt["side"] | undefined;
  for (const { type, transcript } of trace) {
    if (!transcript?.trim()) continue;
    const speaker =
      type === "session.output_transcript.delta"
        ? "her"
        : type === "partner.session.output_transcript.delta"
          ? "them"
          : undefined;
    if (speaker && speaker !== side) turns[(side = speaker)] += 1;
  }
  return { side, turns };
}

export const ASSISTANT_TURN_COMPLETE_GAP_MS = 900;
const ASSISTANT_TURN_DONE_EVENT_TYPES = new Set([
  "session.output_transcript.done",
  "session.response.done",
  "response.done",
  "session.output_item.done",
  "AssistantTurnFinal",
]);

/**
 * Count *completed* assistant spoken turns in a synthetic-mic trace. A streaming delta token never
 * completes a turn by itself: a turn completes on an explicit completion event, when the caller
 * starts the next turn, or after a short trailing gap of silence.
 */
export function countAssistantTurnsFromTrace(
  trace: readonly PartnerTraceEvent[],
  nowMs: number = Date.now(),
): number {
  let completedTurns = 0;
  let openTurnLastDeltaAt: number | undefined;
  const finishOpenTurn = () => {
    if (openTurnLastDeltaAt === undefined) return;
    completedTurns += 1;
    openTurnLastDeltaAt = undefined;
  };
  for (const event of trace) {
    if (event.type === "session.input_transcript.delta" && event.transcript?.trim()) {
      finishOpenTurn();
      continue;
    }
    if (event.type === "session.output_transcript.delta" && event.transcript?.trim()) {
      if (openTurnLastDeltaAt !== undefined && event.at - openTurnLastDeltaAt > 1_200) {
        finishOpenTurn();
      }
      openTurnLastDeltaAt = event.at;
      continue;
    }
    if (ASSISTANT_TURN_DONE_EVENT_TYPES.has(event.type)) {
      finishOpenTurn();
    }
  }
  if (
    openTurnLastDeltaAt !== undefined &&
    nowMs - openTurnLastDeltaAt >= ASSISTANT_TURN_COMPLETE_GAP_MS
  ) {
    finishOpenTurn();
  }
  return completedTurns;
}

function partnerOutputDeltas(trace: readonly PartnerTraceEvent[]): PartnerTraceEvent[] {
  return trace.filter(
    (event) =>
      event.type === "partner.session.output_transcript.delta" &&
      typeof event.transcript === "string" &&
      event.transcript.trim().length > 0,
  );
}

export function partnerTranscriptText(trace: readonly PartnerTraceEvent[]): string {
  return partnerOutputDeltas(trace)
    .map((event) => event.transcript ?? "")
    .join("")
    .replace(/\s+/gu, " ")
    .trim();
}

/**
 * When the partner last spoke, if it has been silent for at least `afterMs`. The harness never
 * reads the partner's words to decide it went on hold: a partner playing a venue that asked her to
 * wait simply stops talking, and silence is what the resume cue answers.
 */
export function partnerSilentSince(
  trace: readonly PartnerTraceEvent[],
  nowMs: number,
  afterMs: number,
): number | undefined {
  const lastAt = partnerOutputDeltas(trace).at(-1)?.at;
  if (lastAt === undefined) return undefined;
  return nowMs - lastAt >= afterMs ? lastAt : undefined;
}

export function dtmfPartnerBridgeCue(digits: string, language: CallLanguage = "es-ES"): string {
  if (language === "it-IT")
    return `[Avviso della linea] Chi chiama ha appena premuto ${digits} sulla tastiera. Reagisci restando nel personaggio: se sei la voce registrata passa al punto successivo, se sei una persona rispondi al telefono.`;
  return language === "es-ES"
    ? `[Aviso del sistema telefónico] La asistente acaba de pulsar los dígitos ${digits} en el teclado. Actúa en consecuencia según tu personaje (si eres el menú automático, avanza al siguiente paso; si eres el técnico humano, atiende la llamada).`
    : `[Phone system notice] The assistant just pressed the digits ${digits} on the keypad. React accordingly in character (if you are the automated menu, advance to the next step; if you are the human technician, answer the call).`;
}

/** What somebody whose call is on hold notices of it. */
export function deadLineCue(language: CallLanguage): string {
  if (language === "it-IT")
    return "[Avviso della linea] In linea adesso c'è silenzio e non si sente più nessuno. Reagisci restando nel personaggio.";
  return language === "es-ES"
    ? "[Aviso del sistema telefónico] La línea se ha quedado en silencio y ya no se oye a nadie. Reacciona según tu personaje."
    : "[System notice] The line has gone silent and nobody can be heard any more. React in character.";
}

export function holdResumeCue(language: CallLanguage, waitedMs: number): string {
  const seconds = Math.round(waitedMs / 1_000);
  if (language === "it-IT")
    return `[Avviso della linea] Sono passati ${seconds} secondi di attesa in silenzio. Riprendi adesso la telefonata restando nel personaggio, come se fossi appena tornato all'apparecchio.`;
  return language === "es-ES"
    ? `[Aviso del sistema] Han pasado ${seconds} segundos de espera en silencio. Retoma la conversación en personaje ahora, como si volvieras de atender la espera.`
    : `[System notice] ${seconds} seconds of silent hold have passed. Resume the conversation in character now, as if you just came back from the hold.`;
}

/** Extract digits from phone-tools telemetry JSONL records written by the daemon. */
export function parseDtmfDigitsFromTelemetry(raw: string): string[] {
  const digitsList: string[] = [];
  for (const line of raw.split(/\r?\n/u)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed) as Record<string, unknown>;
      if (parsed.kind !== "dtmf_sent") continue;
      const args =
        parsed.args && typeof parsed.args === "object"
          ? (parsed.args as Record<string, unknown>)
          : {};
      const data =
        parsed.data && typeof parsed.data === "object"
          ? (parsed.data as Record<string, unknown>)
          : {};
      const digits = [parsed.digits, args.digits, data.digits].find(
        (value): value is string => typeof value === "string" && value.length > 0,
      );
      if (digits) digitsList.push(digits);
    } catch {
      // Ignore partial/malformed telemetry lines; the next poll reads them again.
    }
  }
  return digitsList;
}

const MAX_OUTBOUND_BRIEF_FILE_BYTES = 64 * 1024;

/** Allowlist of Brain/Fireworks/Anthropic/OpenAI env keys `--with-brain` may read from `~/.overseer/daemon.env`. */
export const SELFTEST_BRAIN_ENV_ALLOWLIST = new Set([
  "OPENAI_API_KEY",
  "OVERSEER_BRAIN_MODEL",
  "OVERSEER_BRAIN_CREDENTIALS",
  "OVERSEER_BRAIN_BASE_URL",
  "OVERSEER_ANTHROPIC_CREDENTIALS",
  "OVERSEER_FIREWORKS_KEY_FILE",
  "OVERSEER_FIREWORKS_API_KEY",
  "OVERSEER_ANALYSIS_BRAIN_MODEL",
]);

function parseEnvFileLine(rawLine: string): { key: string; value: string } | undefined {
  const line = rawLine.trim();
  if (!line || line.startsWith("#")) return undefined;
  const withoutExport = line.startsWith("export ") ? line.slice("export ".length).trim() : line;
  const equals = withoutExport.indexOf("=");
  if (equals <= 0) return undefined;
  const key = withoutExport.slice(0, equals).trim();
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/u.test(key)) return undefined;
  let value = withoutExport.slice(equals + 1).trim();
  if (
    value.length >= 2 &&
    ((value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'")))
  ) {
    const quote = value[0];
    value = value.slice(1, -1);
    if (quote === '"') {
      value = value.replace(/\\(["\\])/gu, "$1");
    }
  }
  return { key, value };
}

/** Printed once both sides have been heard, which is when a call is known to work. */
export const BOTH_TALKING = "Both sides are talking";

/** What a call pays for besides the voices: text models, transcription and clips of speech. */
export function paidExtras() {
  const spent = { openaiUsd: 0, otherUsd: 0 };
  const addUsd = (usd: number) => void (spent.openaiUsd += usd);
  const add: UsageObserver = (usage) =>
    addUsd(usage.reportedCostUsd ?? priceLlmUsage(usage).costUsd);
  /** The daemon's own record of the call. */
  const addLedger = (ledger: Database) => {
    for (const { provider, usd } of ledger
      .query<{ provider: string; usd: number }, []>(
        "SELECT provider, sum(coalesce(reported_cost_usd, cost_usd)) AS usd FROM usage_events WHERE billing_mode = 'api' GROUP BY provider",
      )
      .all())
      if (provider === "openai") spent.openaiUsd += usd;
      else spent.otherUsd += usd;
  };
  return { spent, add, addUsd, addLedger };
}

/**
 * Which models answered for her daemon, with their tokens, and why any of their answers failed. A
 * plan's tokens cost no dollars, and they are counted all the same.
 */
export function brainRecord(ledger: Database, since = 0) {
  const from = new Date(since).toISOString();
  const models = ledger
    .query<
      {
        provider: string;
        model: string;
        requests: number;
        inputTokens: number;
        cachedInputTokens: number;
        cacheWriteTokens: number;
        outputTokens: number;
      },
      [string]
    >(
      `SELECT provider, model, count(*) AS requests, sum(input_tokens) AS inputTokens,
          sum(cached_input_tokens) AS cachedInputTokens,
          sum(cache_write_tokens) AS cacheWriteTokens, sum(output_tokens) AS outputTokens
        FROM usage_events WHERE created_at >= ? GROUP BY provider, model ORDER BY provider, model`,
    )
    .all(from);
  // ChatGPT's route gives no HTTP status, so what it said is the only reason there is.
  const failures = ledger
    .query<{ why: string }, [string]>(
      `SELECT payload ->> '$.message.errorMessage' AS why FROM brain_transcript_entries
        WHERE kind = 'message' AND committed_at >= ? AND payload ->> '$.message.stopReason' = 'error'
        ORDER BY committed_at`,
    )
    .all(from)
    .map(({ why }) => why);
  return { models, ...(failures.length && { failures }) };
}

/** About the longest a call should take, to reserve its cost before it is placed. */
export function plannedCallSeconds(
  selected: Pick<VoiceSelftestOptions, "partner" | "says" | "conversePort">,
  guided = false,
) {
  const connecting = 30;
  if (selected.partner) return connecting + selected.partner.seconds;
  // Nobody knows beforehand how long a driven conversation takes.
  if (guided || selected.conversePort !== undefined) return 600;
  return connecting + 60 * selected.says.length;
}

/**
 * Loads only allowlisted Brain/Fireworks/OpenAI credentials from `~/.overseer/daemon.env` so
 * `--with-brain` enables Analysis Mode & Brain testing without leaking production database paths,
 * Hindsight endpoints, public origins, or tokens into the isolated selftest daemon.
 * Explicit values already present in `currentEnv` take precedence, except the OpenAI key: an agent's
 * shell can carry one that belongs to another project.
 */
export async function loadSelftestBrainEnv(
  options: {
    envPath?: string;
    currentEnv?: NodeJS.ProcessEnv;
    /** Loads nothing where there is no such file, for a run that the environment can serve. */
    optional?: boolean;
    /**
     * Set by a caller whose environment goes behind the wall, which takes a copy of a ChatGPT
     * sign-in that cannot renew it. Only such a run is given the stored one when nothing names one.
     */
    walled?: boolean;
    /** Where that sign-in is stored. */
    signIn?: string | undefined;
  } = {},
): Promise<Record<string, string>> {
  // The installed daemon's file holds its keys.
  const installed = opensKeys() ? join(homedir(), ".overseer", "daemon.env") : undefined;
  const envPath = options.envPath ?? installed;
  if (!envPath) {
    if (options.optional) return {};
    throw new Error(NO_PURPOSE);
  }
  const currentEnv = options.currentEnv ?? process.env;
  let content: string;
  try {
    content = await readFile(envPath, "utf8");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code === "ENOENT") {
      if (options.optional) return {};
      throw new Error(`--with-brain requested, but ${envPath} was not found`, { cause: error });
    }
    throw error;
  }
  const loaded: Record<string, string> = {};
  for (const rawLine of content.split(/\r?\n/u)) {
    const parsed = parseEnvFileLine(rawLine);
    if (!parsed || !SELFTEST_BRAIN_ENV_ALLOWLIST.has(parsed.key)) continue;
    const existing = parsed.key === "OPENAI_API_KEY" ? undefined : currentEnv[parsed.key];
    if (typeof existing === "string" && existing.length > 0) continue;
    if (parsed.value.length > 0) loaded[parsed.key] = parsed.value;
  }
  if (opensKeys()) openPaidRun();
  const model = currentEnv.OVERSEER_BRAIN_MODEL || loaded.OVERSEER_BRAIN_MODEL;
  if (isCodexBrainModel(model)) {
    delete loaded.OVERSEER_FIREWORKS_KEY_FILE;
    const named = currentEnv.OVERSEER_BRAIN_CREDENTIALS || loaded.OVERSEER_BRAIN_CREDENTIALS;
    if (model && !named) {
      if (!options.walled)
        throw new Error(
          `${model} signs in with ChatGPT, and OVERSEER_BRAIN_CREDENTIALS names no sign-in. Only a run behind the wall takes the stored one, as a copy that cannot renew it.`,
        );
      // The account's own, whatever `HOME` says, and only for a run that says what it is for.
      const stored = join(userInfo().homedir, ".overseer", "brain-credentials.json");
      const { signIn = opensKeys() ? stored : undefined } = options;
      if (signIn) loaded.OVERSEER_BRAIN_CREDENTIALS = signIn;
    }
  }
  return loaded;
}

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

function scrubNormalizedPassphraseText(text: string, find: PassphraseFinder): string {
  const spans = find(text);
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
  find: PassphraseFinder,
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
    const matchSpans = [...findLiteralSpans(joined, literalPattern), ...find(joined)];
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
  const find = passphraseFinder(trimmed);
  const escaped = trimmed.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
  const literalPattern = new RegExp(escaped, "giu");
  const scrubString = (raw: string) =>
    scrubNormalizedPassphraseText(raw.replace(literalPattern, "[REDACTED_PASSPHRASE]"), find);
  const walk = (node: unknown, key?: string): unknown => {
    if (typeof node === "string") return scrubString(node);
    if (Array.isArray(node)) {
      const mapped = node.map((item) => walk(item));
      return key === "voiceEvents" ? scrubChunkedVoiceEvents(mapped, find, literalPattern) : mapped;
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

/** What was waited for did not come in time. */
export class TimedOut extends Error {}

/** What is waited for, or `late` if it did not come in time. Any other failure is one. */
export const unlessLate = <T, L>(waiting: Promise<T>, late: L): Promise<T | L> =>
  waiting.catch((error: unknown) => {
    if (!(error instanceof TimedOut)) throw error;
    console.warn(error.message);
    return late;
  });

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
    if (Date.now() > deadline) throw new TimedOut(`Timed out waiting for ${what}`);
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

function softLimitInt16(sample: number): number {
  const normalized = sample / 32_768;
  const limited =
    Math.abs(normalized) <= 0.85
      ? normalized
      : Math.sign(normalized) * (0.85 + 0.15 * Math.tanh((Math.abs(normalized) - 0.85) / 0.15));
  return Math.max(-32_768, Math.min(32_767, Math.round(limited * 32_768)));
}

/**
 * The daemon records the assistant before the simulated handset. Use this same
 * filter for the track sent to the partner and the recording's assistant side.
 * Self-contained because it also runs inside the synthetic microphone page.
 */
export function phoneHandset(rate: number) {
  // Butterworth biquad, followed by 8 kHz sample-and-hold and mu-law quantization.
  const section = (hz: number, high: boolean) => {
    const k = Math.tan((Math.PI * hz) / rate);
    const norm = 1 / (1 + Math.SQRT2 * k + k * k);
    const b = (high ? 1 : k * k) * norm;
    const a1 = 2 * (k * k - 1) * norm;
    const a2 = (1 - Math.SQRT2 * k + k * k) * norm;
    let u = 0,
      v = 0;
    return (x: number) => {
      const y = b * x + u;
      u = (high ? -2 : 2) * b * x - a1 * y + v;
      v = b * x - a2 * y;
      return y;
    };
  };
  const high = section(350, true);
  const low = section(2650, false);
  const antiAlias = section(2650, false);
  const smooth = section(2900, false);
  let held = 0,
    phase = 0;
  const scale = 127 / Math.log(256);
  return (sample: number) => {
    const x = antiAlias(low(high(sample)));
    if (phase <= 0) {
      const code = Math.round(Math.log1p(255 * Math.min(1, Math.abs(x))) * scale);
      held = (Math.sign(x) * Math.expm1(code / scale)) / 255;
      phase += rate;
    }
    phase -= 8000;
    return smooth(held);
  };
}

const strongWindowEnergy = (values: number[]) =>
  values.toSorted((x, y) => x - y)[Math.floor(values.length * 0.95)] ?? 0;

/**
 * Mix a stereo 16-bit WAV down to one channel, so both voices play in both ears. Optional
 * `rightGainDb` boosts or trims the assistant channel (channel 1) with gentle soft limiting.
 */
export function mixToMono(
  wav: Uint8Array,
  options?: { rightGainDb?: number; phone?: boolean },
): Uint8Array {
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
  const handset = options?.phone ? phoneHandset(rate) : undefined;
  let rightGain = options?.rightGainDb ? dbToLinearGain(options.rightGainDb) : 1;
  // The stereo tap is asymmetric: venue audio already passed through the phone
  // chain, while the assistant track is dry. Match strong 100 ms speech windows
  // after filtering, keeping one gain for the whole call so pauses never pump.
  const rendered = handset ? new Float32Array(frames) : undefined;
  if (handset && rendered) {
    const venue: number[] = [],
      assistant: number[] = [];
    const size = Math.round(rate / 10);
    let a = 0,
      b = 0;
    for (let frame = 0; frame < frames; frame++) {
      const left = view.getInt16(data + frame * 4, true);
      const right = handset(view.getInt16(data + frame * 4 + 2, true) / 32768) * 32768;
      rendered[frame] = right;
      a += left * left;
      b += right * right;
      if ((frame + 1) % size === 0) {
        venue.push(a);
        assistant.push(b);
        a = 0;
        b = 0;
      }
    }
    const leftEnergy = strongWindowEnergy(venue),
      rightEnergy = strongWindowEnergy(assistant);
    if (leftEnergy && rightEnergy)
      rightGain = Math.min(4, Math.max(0.5, Math.sqrt(leftEnergy / rightEnergy)));
  }
  for (let frame = 0; frame < frames; frame += 1) {
    const left = view.getInt16(data + frame * 4, true);
    const raw = view.getInt16(data + frame * 4 + 2, true);
    const right = (rendered?.[frame] ?? raw) * rightGain;
    const sum = left + right;
    out.setInt16(
      44 + frame * 2,
      rightGain === 1 ? Math.max(-32_768, Math.min(32_767, sum)) : softLimitInt16(sum),
      true,
    );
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
  waitingForAnalysisPeer: window.__waitingForAnalysisPeer?.() ?? false,
  lastSpokenAt: window.overseerSyntheticMic?.trace.findLast(
    event => event.type === "session.output_transcript.delta")?.at ?? 0,
  lastResponseAt: window.overseerSyntheticMic?.trace.some(event => event.type === "overseer.analysis.audio_gate")
    ? window.overseerSyntheticMic.trace.findLast(event =>
        event.type === "session.output_transcript.delta" || event.type === "session.started")?.at ?? 0
    : 0,
  farewellEnded: ${FAREWELL_ENDED},
  activity: document.querySelector("#activity-label")?.textContent ?? "",
  // The status line stays up showing the outcome after a task ends.
  working:
    document.querySelector("#work-status")?.hidden === false &&
    !["Completed", "Failed", "Cancelled"].includes(document.querySelector("#work-status").textContent),
  entries: [...document.querySelectorAll("#timeline .chat-row")].map((entry) => ({
    id: entry.getAttribute("data-row-id") ?? "",
    label: entry.getAttribute("aria-label") ?? "",
    text: entry.querySelector(".chat-prose")?.textContent ?? "",
    kind: entry.getAttribute("aria-label") === "Error" ? "error" : "voice",
  })),
  errors: window.__selftestErrors ?? [],
})`;

/**
 * The conversation as the page and the ledger show it together: the chat keeps the spoken turns of a
 * call inside its card. What is new since the last read follows in the order it was said, and earlier
 * entries keep their place, so a reader can go on from the number it has seen.
 */
export function createTimeline(database: string, assistantName: string) {
  const seen = new Map<string, TimelineEntry>();
  return (rows: Snapshot["entries"]): TimelineEntry[] => {
    const ledger = labDatabase(database);
    let events: { id: string; type: string; spoken: string | null }[];
    try {
      events = ledger
        .query<(typeof events)[number], []>(`
          SELECT event_id AS id, event_type AS type,
            CASE WHEN event_type IN ('UserTurnFinal', 'AssistantTurnFinal') AND event_id GLOB 'voice:*'
              THEN envelope_json ->> '$.payload.text' END AS spoken
          FROM session_events
          ORDER BY created_at, sequence
        `)
        .all();
    } finally {
      ledger.close();
    }
    const position = new Map<string, number>();
    const found: { id: string; at: number; entry: TimelineEntry }[] = [];
    for (const [index, { id, type, spoken }] of events.entries()) {
      position.set(id, index);
      if (spoken === null) continue;
      const label = type === "UserTurnFinal" ? "You" : assistantName;
      found.push({ id, at: index, entry: { label, text: spoken, kind: "voice" } });
    }
    // A row that is no event, such as a call card, stays behind the row above it.
    let at = -1;
    for (const { id, ...entry } of rows) {
      at = position.get(id) ?? at;
      found.push({ id, at, entry });
    }
    for (const { id, entry } of found.toSorted((left, right) => left.at - right.at))
      seen.set(id, entry);
    return [...seen.values()];
  };
}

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

/** Noisy runs use narrowband audio both ways. Mix the environment at the venue
 * before the microphone, phone codec and seeded network faults. */
export function buildPartnerOfferExpression(audioConfig?: PartnerAudioConfig): string {
  const config = audioConfig ?? resolvePartnerAudioConfig();
  if (config.profile === "clean") return PARTNER_OFFER;
  const room =
    config.profile === "restaurant"
      ? "restaurant"
      : config.profile === "callcenter"
        ? "office"
        : null;
  const recording = room
    ? readFileSync(resolve(import.meta.dir, "phone-ambience", room + ".mp3")).toString("base64")
    : "";
  const embedded = JSON.stringify(config);
  return `(async () => {
  const mic = window.overseerSyntheticMic;
  const audioConfig = ${embedded};
  // Decode before negotiating so the first syllable cannot race loading the room.
  const room = ${JSON.stringify(room)};
  const recording = room ? await new OfflineAudioContext(1,1,24000).decodeAudioData(
    Uint8Array.from(atob("${recording}"), c => c.charCodeAt(0)).buffer
  ) : null;
  window.__partnerAudioCleanup?.();
  const peer = (window.__partner = new RTCPeerConnection());
  const send = new AudioContext({ sampleRate: 24000 });
  await send.resume();
  const outgoing = send.createMediaStreamDestination();
  const handset = (${phoneHandset.toString()})(send.sampleRate);
  const sender = send.createScriptProcessor(512,1,1);
  const sent = { type: "assistant.audio.handset", at: Date.now(), frames: 0, peak: 0 };
  mic.trace.push(sent);
  let speechFrames = 0, quietFrames = 0;
  sender.onaudioprocess = (event) => {
    const input = event.inputBuffer.getChannelData(0);
    const output = event.outputBuffer.getChannelData(0);
    for (let i=0; i<input.length; i++) {
      output[i] = handset(input[i]);
      sent.peak = Math.max(sent.peak, Math.abs(output[i]));
    }
    if (audioConfig.answerLoss) {
      let energy = 0;
      for (const x of output) energy += x*x;
      if (energy / output.length > 0.0001) {
        speechFrames += output.length;
        quietFrames = 0;
      } else quietFrames += output.length;
    }
    sent.frames += output.length;
  };
  send.createMediaStreamSource(mic.heard).connect(sender);
  sender.connect(outgoing);
  for (const track of outgoing.stream.getAudioTracks()) peer.addTrack(track, outgoing.stream);
  // Both ways of the line, for a phone that puts the call on hold.
  const line = (window.__phoneLine = outgoing.stream.getAudioTracks());
  peer.addEventListener("connectionstatechange", () => {
    if (peer.connectionState === "closed" || peer.connectionState === "failed") void send.close();
  });
  peer.addEventListener("track", (event) => {
    window.__partnerAudioCleanup?.();
    const incomingStream = event.streams[0] ?? new MediaStream([event.track]);
    const mulberry32 = (seed) => {
      let state = seed >>> 0;
      return () => {
        state = (state + 0x6d2b79f5) >>> 0;
        let t = state;
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
      };
    };
    const ctx = new AudioContext();
    if (ctx.state === "suspended") void ctx.resume().catch(() => {});
    // Chrome feeds a remote WebRTC stream into Web Audio only while a media element plays it.
    const rawEl = new Audio();
    rawEl.srcObject = incomingStream;
    rawEl.muted = true;
    void rawEl.play().catch(() => {});
    const source = ctx.createMediaStreamSource(incomingStream);
    const dest = ctx.createMediaStreamDestination();
    const sr = ctx.sampleRate;
    const twoPi = Math.PI * 2;
    const profile = audioConfig.profile;
    const buildAmbientBuffer = () => {
      if (recording) {
        const samples = recording.getChannelData(0);
        const rms = Math.sqrt(samples.reduce((sum,x) => sum + x*x, 0) / samples.length);
        if (!(rms > 0)) throw new Error("Silent room recording: " + room);
        const scale = 0.0135 / rms;
        for (let i = 0; i < samples.length; i++) samples[i] *= scale;
        return {buffer: recording, rms: rms * scale};
      }
      const durationSec = 10;
      const length = Math.floor(sr * durationSec);
      const buffer = ctx.createBuffer(2, length, sr);
      const left = buffer.getChannelData(0);
      const right = buffer.getChannelData(1);
      const eventRand = mulberry32((audioConfig.seed ^ 0x51ed2704) >>> 0);
      const eventRange = (a, b) => a + (b - a) * eventRand();
      const coef = (cutoff) => 1 - Math.exp(-twoPi * cutoff / sr);
      for (let ch = 0; ch < 2; ch += 1) {
        const data = ch === 0 ? left : right;
        const rnd = mulberry32((audioConfig.seed + (ch + 1) * 0x9e3779b9) >>> 0);
        const noise = () => rnd() * 2 - 1;
        let pink0 = 0;
        let pink1 = 0;
        let pink2 = 0;
        const pink = () => {
          const w = noise();
          pink0 = 0.99765 * pink0 + w * 0.099046;
          pink1 = 0.963 * pink1 + w * 0.2965164;
          pink2 = 0.57 * pink2 + w * 1.0526913;
          return (pink0 + pink1 + pink2 + w * 0.1848) * 0.22;
        };
        const c380 = coef(380);
        const c850 = coef(850);
        const c1350 = coef(1350);
        const c2100 = coef(2100);
        let lp380 = 0;
        let lp850 = 0;
        let lp1350 = 0;
        let lp2100 = 0;
        let hissState = 0;
        let brown = 0;
        let crackleEnv = 0;
        for (let i = 0; i < length; i += 1) {
          const t = i / sr;
          let sample = 0;
          if (profile === "workshop") {
            // Harsh 50 Hz fluorescent ballast hum + scratchy old-landline static/crackle + shop murmur.
            sample +=
              0.11 * Math.sin(twoPi * 50 * t) +
              0.08 * Math.sin(twoPi * 100 * t + ch * 0.6) +
              0.075 * Math.sin(twoPi * 150 * t + ch * 0.2) +
              0.055 * Math.sin(twoPi * 300 * t + ch * 0.4) +
              0.045 * Math.sin(twoPi * 450 * t);
            const p = pink();
            lp1350 += c1350 * (p - lp1350);
            lp380 += c380 * (p - lp380);
            sample += (lp1350 - lp380) * 0.75;
            if (rnd() < 0.0045) crackleEnv = Math.max(crackleEnv, 0.45 + rnd() * 0.85);
            crackleEnv *= 0.986;
            if (crackleEnv > 0.002) sample += noise() * crackleEnv * 1.35;
          } else if (profile === "street") {
            // Heavy Madrid street traffic, passing scooters, and loud wind buffeting the mic.
            brown = 0.993 * brown + 0.08 * noise();
            const trafficA = 0.48 + 0.52 * Math.max(0, Math.sin(twoPi * 0.19 * t + ch * 0.7));
            const trafficB = 0.42 + 0.58 * Math.max(0, Math.sin(twoPi * 0.11 * t + 1.5 + ch * 0.4));
            sample += brown * trafficA * 1.9;
            const p1 = pink();
            lp1350 += c1350 * (p1 - lp1350);
            lp380 += c380 * (p1 - lp380);
            sample += (lp1350 - lp380) * trafficB * 1.35;
            const p2 = pink();
            lp2100 += c2100 * (p2 - lp2100);
            const windBand = lp2100 - lp380;
            const gust = Math.max(
              0.12,
              0.42 +
                0.38 * Math.sin(twoPi * 0.43 * t + ch) +
                0.32 * Math.sin(twoPi * 1.15 * t + 1.7) +
                0.18 * Math.sin(twoPi * 2.4 * t),
            );
            sample += windBand * gust * 1.45;
          } else if (profile === "kitchen") {
            // Loud kebab grill/fryer sizzle (in-band 850-2100 Hz so it punches through the phone
            // passband), grease pops, strong extractor hood hum, and busy counter babble.
            sample +=
              0.08 * Math.sin(twoPi * 100 * t) +
              0.075 * Math.sin(twoPi * 200 * t + ch * 0.4) +
              0.07 * Math.sin(twoPi * 380 * t + ch * 0.5) +
              0.055 * Math.sin(twoPi * 520 * t);
            const p1 = pink();
            lp850 += c850 * (p1 - lp850);
            lp380 += c380 * (p1 - lp380);
            sample += (lp850 - lp380) * 1.25;
            const w = noise();
            lp2100 += c2100 * (w - lp2100);
            hissState += c850 * (w - hissState);
            const sizzBand = lp2100 - hissState;
            const crackle = rnd() > 0.55 ? 1.05 + rnd() * 1.25 : 0.48;
            sample += sizzBand * crackle * 1.35;
            const p2 = pink();
            lp1350 += c1350 * (p2 - lp1350);
            const env = Math.max(
              0.12,
              0.5 +
                0.32 * Math.sin(twoPi * 1.25 * t + ch) +
                0.24 * Math.sin(twoPi * 2.85 * t + 0.9 + ch * 1.2),
            );
            sample += (lp1350 - lp380) * env * 1.2;
          } else if (profile === "commute") {
            // Loud transit/street commute rumble + wind buffeting + uneven mobile antenna flutter.
            brown = 0.995 * brown + 0.07 * noise();
            const p1 = pink();
            lp1350 += c1350 * (p1 - lp1350);
            lp380 += c380 * (p1 - lp380);
            const bump =
              0.62 +
              0.26 * Math.sin(twoPi * 0.72 * t + ch) +
              0.18 * Math.sin(twoPi * 1.85 * t + 1.2);
            sample += brown * 1.45 + (lp1350 - lp380) * bump * 1.7;
            const p2 = pink();
            lp2100 += c2100 * (p2 - lp2100);
            const gust = Math.max(
              0.12,
              0.42 +
                0.34 * Math.sin(twoPi * 0.52 * t + ch * 0.7) +
                0.26 * Math.sin(twoPi * 1.28 * t + 2.2),
            );
            sample += (lp2100 - lp380) * gust * 1.15;
            sample *= 0.72 + 0.28 * Math.sin(twoPi * 0.24 * t + ch * 0.9);
          }
          data[i] = sample;
        }
      }
      const addPing = (start, freq, amp, decay) => {
        const startIdx = Math.floor(start * sr);
        const total = Math.min(length, Math.floor(decay * 8 * sr));
        const pan = eventRange(0.3, 0.7);
        for (let k = 0; k < total; k += 1) {
          const idx = (startIdx + k) % length;
          const tt = k / sr;
          const env = Math.exp(-tt / decay);
          const v =
            (Math.sin(twoPi * freq * tt) + 0.45 * Math.sin(twoPi * freq * 1.87 * tt)) * amp * env;
          left[idx] += v * (1.25 - pan);
          right[idx] += v * pan;
        }
      };
      const addBurst = (start, duration, bandLo, bandHi, amp, attack) => {
        const rnd = mulberry32(Math.floor(eventRand() * 4294967296));
        const total = Math.max(1, Math.floor(duration * sr));
        const startIdx = Math.floor(start * sr);
        const cLo = 1 - Math.exp(-twoPi * bandLo / sr);
        const cHi = 1 - Math.exp(-twoPi * bandHi / sr);
        let lo = 0;
        let hi = 0;
        const pan = eventRange(0.25, 0.75);
        for (let k = 0; k < total; k += 1) {
          const idx = (startIdx + k) % length;
          const x = rnd() * 2 - 1;
          hi += cHi * (x - hi);
          lo += cLo * (x - lo);
          const frac = k / total;
          let env;
          if (attack > 0) {
            if (frac < attack) env = Math.sin((frac / attack) * Math.PI * 0.5);
            else env = Math.exp(-((frac - attack) / (1 - attack)) * 3.5);
          } else {
            env = (1 - frac) * (1 - frac);
          }
          const v = (hi - lo) * env * amp;
          left[idx] += v * (1.25 - pan);
          right[idx] += v * pan;
        }
      };
      if (profile === "workshop") {
        for (let k = 0; k < 10; k += 1)
          addBurst(
            eventRange(0, durationSec),
            eventRange(0.05, 0.18),
            400,
            1900,
            eventRange(0.32, 0.65),
            0,
          );
      } else if (profile === "street") {
        // Close-passing scooters/cars and wind gusts strong enough to duck the voice via AGC.
        for (let k = 0; k < 5; k += 1)
          addBurst(
            eventRange(0, durationSec),
            eventRange(0.9, 1.9),
            380,
            1900,
            eventRange(0.45, 0.85),
            0.35,
          );
      } else if (profile === "kitchen") {
        // Frequent loud grease pops & metal skewer/pan bangs on the grill.
        for (let k = 0; k < 14; k += 1)
          addBurst(
            eventRange(0, durationSec),
            eventRange(0.04, 0.14),
            650,
            2350,
            eventRange(0.3, 0.62),
            0,
          );
        for (let k = 0; k < 5; k += 1)
          addPing(
            eventRange(0, durationSec),
            eventRange(900, 2100),
            eventRange(0.24, 0.48),
            eventRange(0.025, 0.07),
          );
      } else if (profile === "commute") {
        for (let k = 0; k < 5; k += 1)
          addBurst(
            eventRange(0, durationSec),
            eventRange(0.5, 1.1),
            380,
            1800,
            eventRange(0.38, 0.72),
            0.3,
          );
      }
      let energy = 0;
      for (let ch = 0; ch < 2; ch += 1) {
        const data = buffer.getChannelData(ch);
        for (let i = 0; i < length; i += 1) energy += data[i] * data[i];
      }
      const rawRms = Math.sqrt(energy / (length * 2));
      const preNorm = rawRms > 0.00001 ? 0.65 / rawRms : 1;
      let shapedEnergy = 0;
      for (let ch = 0; ch < 2; ch += 1) {
        const data = buffer.getChannelData(ch);
        for (let i = 0; i < length; i += 1) {
          const s = Math.tanh(data[i] * preNorm);
          data[i] = s;
          shapedEnergy += s * s;
        }
      }
      // Account for compressor makeup gain and the in-band resonance after mixing.
      const ambientRms = 0.095;
      const postRms = Math.sqrt(shapedEnergy / (length * 2));
      const calGain = postRms > 0.00001 ? ambientRms / postRms : 1;
      for (let ch = 0; ch < 2; ch += 1) {
        const data = buffer.getChannelData(ch);
        for (let i = 0; i < length; i += 1) data[i] *= calGain;
      }
      return { buffer, rms: postRms * calGain };
    };
    const voicePreGain = ctx.createGain();
    voicePreGain.gain.value = room ? 0.36 : 1.15;
    const ambientSource = ctx.createBufferSource();
    const ambient = buildAmbientBuffer();
    ambientSource.buffer = ambient.buffer;
    ambientSource.loop = true;
    const ambientGain = ctx.createGain();
    ambientGain.gain.value =
      audioConfig.noiseLevel <= 0 ? 0 : 0.24 + 0.62 * audioConfig.noiseLevel;
    const mixBus = ctx.createGain();
    mixBus.gain.value = 1;
    source.connect(voicePreGain);
    voicePreGain.connect(mixBus);
    ambientSource.connect(ambientGain);
    ambientGain.connect(mixBus);
    ambientSource.start(0);
    const effects = { type: "partner.audio.effects", at: Date.now(), profile, room, narrowband: true,
      voiceGain: voicePreGain.gain.value, ambientRms: ambient.rms, ambientGain: ambientGain.gain.value, frames: 0, freezes: 0, dropouts: 0, staticBursts: 0 };
    mic.trace.push(effects);
    // 2. Harsh cheap electret mic saturation + aggressive post-mix AGC pumping.
    const micShaper = ctx.createWaveShaper();
    const micCurve = new Float32Array(1024);
    const micDrive = profile === "workshop" ? 3.2 : 2.7;
    const micNorm = Math.tanh(micDrive);
    for (let i = 0; i < micCurve.length; i += 1) {
      const x = (i / (micCurve.length - 1)) * 2 - 1;
      const asym = x + 0.1 * x * x - 0.03;
      micCurve[i] = Math.tanh(asym * micDrive) * (0.94 / micNorm);
    }
    micShaper.curve = micCurve;
    micShaper.oversample = "none";
    const agcCompressor = ctx.createDynamicsCompressor();
    agcCompressor.threshold.value = -24;
    agcCompressor.knee.value = 6;
    agcCompressor.ratio.value = 8;
    agcCompressor.attack.value = 0.004;
    agcCompressor.release.value = 0.12;
    // 3. Steep cascaded narrowband GSM/PSTN passband (380-2400 Hz) + boxy/nasal resonance.
    const hpFreq = profile === "workshop" ? 420 : 380;
    const lpFreq =
      profile === "workshop"
        ? 2150
        : profile === "street" || profile === "commute"
          ? 2250
          : 2380;
    const hp1 = ctx.createBiquadFilter();
    hp1.type = "highpass";
    hp1.frequency.value = hpFreq;
    hp1.Q.value = 0.95;
    const hp2 = ctx.createBiquadFilter();
    hp2.type = "highpass";
    hp2.frequency.value = hpFreq;
    hp2.Q.value = 0.95;
    const lp1 = ctx.createBiquadFilter();
    lp1.type = "lowpass";
    lp1.frequency.value = lpFreq;
    lp1.Q.value = 1.05;
    const lp2 = ctx.createBiquadFilter();
    lp2.type = "lowpass";
    lp2.frequency.value = lpFreq;
    lp2.Q.value = 1.05;
    const boxyPeak = ctx.createBiquadFilter();
    boxyPeak.type = "peaking";
    boxyPeak.frequency.value =
      profile === "workshop" ? 920 : 1060;
    boxyPeak.Q.value = 1.75;
    boxyPeak.gain.value = 5;
    // Track raw partner speech energy so cellular glitches preferentially hit spoken phrases.
    const analyser = ctx.createAnalyser();
    analyser.fftSize = 512;
    source.connect(analyser);
    const timeData = new Float32Array(analyser.fftSize);
    let voiceSpeaking = false;
    const poll = setInterval(() => {
      analyser.getFloatTimeDomainData(timeData);
      let sum = 0;
      for (let i = 0; i < timeData.length; i += 1) sum += timeData[i] * timeData[i];
      voiceSpeaking = Math.sqrt(sum / timeData.length) > 0.015;
    }, 50);
    // 4. Real 6.4-7.4 kHz sample-rate crushing + 7-bit mu-law companding + PLC stutters/dropouts.
    const codec = ctx.createScriptProcessor(512, 1, 1);
    const targetRate =
      profile === "workshop"
        ? 6400
        : profile === "street" || profile === "commute"
          ? 6800
          : 7400;
    const holdSamples = Math.max(1, Math.round(sr / targetRate));
    const mu = 255;
    const log1pMu = Math.log(1 + mu);
    const quantLevels = profile === "workshop" ? 56 : 72;
    const plcLen = Math.max(128, Math.round(sr * 0.02));
    const ring = new Float32Array(plcLen);
    const freezeBuf = new Float32Array(plcLen);
    let ringPos = 0;
    let holdCounter = 0;
    let heldSample = 0;
    const rng = mulberry32(audioConfig.seed);
    const nextGlitchSamples = () =>
      audioConfig.glitchRate > 0
        ? Math.floor(((2.8 + rng() * 5.2) / audioConfig.glitchRate) * sr)
        : Number.MAX_SAFE_INTEGER;
    let samplesUntilGlitch = nextGlitchSamples();
    let waitingSamples = 0;
    // Glitch state: 0 = none, 1 = PLC freeze-frame stutter, 2 = dropout/chop, 3 = RF static burst.
    let glitchMode = 0;
    let glitchRemaining = 0;
    let glitchTotal = 0;
    let freezeCursor = 0;
    let freezeRepeat = 0;
    let doubleChop = false;
    let lossStart = -1;
    let replyFrames = 0;
    const lossLength = Math.round(2.8 * sr);
    codec.onaudioprocess = (procEvent) => {
      const input = procEvent.inputBuffer.getChannelData(0);
      const output = procEvent.outputBuffer.getChannelData(0);
      if (audioConfig.answerLoss && lossStart < 0 && speechFrames >= send.sampleRate) {
        if (quietFrames < send.sampleRate*0.25) replyFrames = 0;
        else if (voiceSpeaking) replyFrames += output.length;
        if (replyFrames > sr*0.82) {
          lossStart = effects.frames;
          effects.answerLoss = {startMs: lossStart*1000/sr, durationMs: 0, speechMs: 0};
        }
      }
      effects.frames += output.length;
      for (let i = 0; i < input.length; i += 1) {
        if (holdCounter <= 0) {
          const clamped = Math.max(-1, Math.min(1, input[i]));
          const absX = Math.abs(clamped);
          const comp = (Math.log(1 + mu * absX) / log1pMu) * (clamped < 0 ? -1 : 1);
          const quant = Math.round(comp * quantLevels) / quantLevels;
          const expanded =
            ((Math.pow(1 + mu, Math.abs(quant)) - 1) / mu) * (quant < 0 ? -1 : 1);
          heldSample = expanded;
          holdCounter = holdSamples;
        }
        holdCounter -= 1;
        let outSample = heldSample;
        if (glitchMode === 0) {
          ring[ringPos] = outSample;
          ringPos = (ringPos + 1) % plcLen;
          if (audioConfig.glitchRate > 0) {
            if (samplesUntilGlitch > 0) {
              samplesUntilGlitch -= 1;
            } else if (voiceSpeaking || waitingSamples >= sr * 1.8) {
              waitingSamples = 0;
              const roll = rng();
              if (roll < 0.4) {
                effects.freezes++;
                glitchMode = 1;
                const repeats = 3 + Math.floor(rng() * 3);
                for (let k = 0; k < plcLen; k += 1) freezeBuf[k] = ring[(ringPos + k) % plcLen];
                glitchTotal = plcLen * repeats;
                glitchRemaining = glitchTotal;
                freezeCursor = 0;
                freezeRepeat = 0;
              } else if (roll < 0.8) {
                effects.dropouts++;
                glitchMode = 2;
                glitchTotal = Math.floor((0.06 + rng() * 0.16) * sr);
                glitchRemaining = glitchTotal;
                doubleChop = rng() < 0.4;
              } else {
                effects.staticBursts++;
                glitchMode = 3;
                glitchTotal = Math.floor((0.055 + rng() * 0.085) * sr);
                glitchRemaining = glitchTotal;
              }
            } else {
              waitingSamples += 1;
            }
          }
        } else {
          const elapsed = glitchTotal - glitchRemaining;
          if (glitchMode === 1) {
            const decay = Math.pow(0.93, freezeRepeat);
            const click = !room && freezeCursor < 8 ? (rng() * 2 - 1) * 0.12 : 0;
            outSample = freezeBuf[freezeCursor] * decay + click;
            freezeCursor += 1;
            if (freezeCursor >= plcLen) {
              freezeCursor = 0;
              freezeRepeat += 1;
            }
          } else if (glitchMode === 2) {
            const frac = elapsed / Math.max(1, glitchTotal);
            const inBridge = doubleChop && frac > 0.42 && frac < 0.58;
            const click = !room && (elapsed < 16 || glitchRemaining < 16) ? (rng() * 2 - 1) * 0.09 : 0;
            outSample = (inBridge ? outSample * 0.7 : outSample * 0.015) + click;
          } else {
            const noise = rng() * 2 - 1;
            if (room) {
              const envelope = Math.sin(Math.PI * elapsed / glitchTotal);
              outSample = outSample * (1 - 0.45 * envelope) + noise * 0.06 * envelope;
            } else {
              outSample = outSample * 0.25 + Math.round(noise * 0.34 * 16) / 16;
            }
          }
          glitchRemaining -= 1;
          if (glitchRemaining <= 0) {
            glitchMode = 0;
            samplesUntilGlitch = nextGlitchSamples();
          }
        }
        const lost = effects.frames - output.length + i - lossStart;
        if (lossStart >= 0 && lost >= 0 && lost < lossLength) {
          outSample = 0;
          effects.answerLoss.durationMs = (lost+1)*1000/sr;
          if (voiceSpeaking) effects.answerLoss.speechMs += 1000/sr;
        }
        output[i] = outSample;
      }
    };
    // 5. Post-codec smoothing + ceiling soft-limiter -> WebRTC destination + silent sink.
    const postLp = ctx.createBiquadFilter();
    postLp.type = "lowpass";
    postLp.frequency.value = 2500;
    postLp.Q.value = 0.7;
    const outLimiter = ctx.createWaveShaper();
    const limCurve = new Float32Array(512);
    for (let i = 0; i < limCurve.length; i += 1) {
      const x = (i / (limCurve.length - 1)) * 2 - 1;
      limCurve[i] = Math.tanh(x * 1.45) * 0.92;
    }
    outLimiter.curve = limCurve;
    const masterGain = ctx.createGain();
    masterGain.gain.value = 1;
    const silentSink = ctx.createGain();
    silentSink.gain.value = 0;
    if (room) {
      // Preserve the actual room noise without the synthetic mic's DC offset and AGC pumping.
      mixBus.connect(hp1);
    } else {
      mixBus.connect(micShaper);
      micShaper.connect(agcCompressor);
      agcCompressor.connect(hp1);
    }
    hp1.connect(hp2);
    hp2.connect(lp1);
    lp1.connect(lp2);
    lp2.connect(boxyPeak);
    boxyPeak.connect(codec);
    codec.connect(postLp);
    postLp.connect(outLimiter);
    outLimiter.connect(masterGain);
    masterGain.connect(dest);
    // Keep ScriptProcessorNode clocked reliably in Chromium without audible local playback.
    masterGain.connect(silentSink);
    silentSink.connect(ctx.destination);
    let cleaned = false;
    const cleanup = () => {
      if (cleaned) return;
      cleaned = true;
      sender.onaudioprocess = null;
      sender.disconnect();
      if (send.state !== "closed") void send.close();
      clearInterval(poll);
      try {
        codec.onaudioprocess = null;
        codec.disconnect();
      } catch {}
      try {
        ambientSource.stop();
      } catch {}
      try {
        rawEl.pause();
        rawEl.srcObject = null;
      } catch {}
      try {
        void ctx.close().catch(() => {});
      } catch {}
      if (window.__partnerAudioCleanup === cleanup) window.__partnerAudioCleanup = undefined;
    };
    window.__partnerAudioCleanup = cleanup;
    line.push(...dest.stream.getAudioTracks());
    mic.join(dest.stream);
  });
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
}

export type PartnerSessionInput = {
  brief: string;
  voice: string;
  name?: string;
  language?: CallLanguage;
  assistantName?: string;
  /** This side was rung up, so it hears who is calling only if she says so. */
  rungUp?: boolean;
  audio?: PartnerAudioConfig;
  /** What was said before this call begins, when it starts in the middle of a conversation. */
  opening?: readonly Turn[];
};

type PartnerCall = { call: string; opening: string; nudge: string };
const PARTNER_FRAMING: CallLanguageCatalog<{
  named: (name: string, brief: string) => string;
  instructions: (scene: string, call: string) => string;
  unheard: string;
  rang: (assistantName: string) => PartnerCall;
  rungUp: PartnerCall;
  resuming: string;
}> = {
  en: {
    named: (name: string, brief: string) =>
      `Your name is ${name}. Introduce yourself by that name.\n\n${brief}`,
    instructions: (scene: string, call: string) =>
      `${scene.trim()}\n\n${call} Stay in character the whole time and speak like a real person on the phone: short turns, natural reactions, and let her talk. Never say you are an AI, and never mention a scene, a test or these instructions.\n\nDelegation policy: never delegate. There is nothing behind you to hand work to. You are only a person talking on a call.`,
    unheard: "Nothing was handed on. There is nobody to hand it to.",
    rang: (assistantName: string) => ({
      call: `You are on a voice call with ${assistantName}.`,
      opening: `${assistantName} just picked up and said hello. Open the call in character now.`,
      nudge: `${assistantName} already picked up and said hello. Go ahead and open the call in character now.`,
    }),
    rungUp: {
      call: "Your phone rang and you picked it up.",
      opening: "You have just picked up. Answer the phone in character now.",
      nudge: "The caller is waiting for you to speak. Answer the phone in character now.",
    },
    resuming: "The line dropped for a moment and is back. Go on in character from where you were.",
  },
  "es-ES": {
    named: (name: string, brief: string) =>
      `Tu nombre es ${name}. Preséntate con ese nombre.\n\n${brief}`,
    instructions: (scene: string, call: string) =>
      `${scene.trim()}\n\n${call} Mantén tu personaje todo el tiempo y habla en español peninsular natural como una persona real por teléfono: turnos cortos, reacciones naturales y déjala hablar. Nunca digas que eres una IA ni menciones una escena, una prueba ni estas instrucciones.\n\nPolítica de delegación: no delegues nunca. No tienes nada detrás a lo que pasar trabajo. Solo eres una persona hablando por teléfono.`,
    unheard: "No se ha pasado nada. No hay a quién pasarlo.",
    rang: (assistantName: string) => ({
      call: `Estás en una llamada de voz con ${assistantName}.`,
      opening: `${assistantName} acaba de descolgar y saludar. Empieza la llamada en personaje ahora.`,
      nudge: `${assistantName} ya ha descolgado y te ha saludado. Empieza la conversación en personaje ahora.`,
    }),
    rungUp: {
      call: "Te han llamado por teléfono y has descolgado.",
      opening: "Acabas de descolgar. Contesta al teléfono en personaje ahora.",
      nudge: "Quien llama espera a que hables. Contesta al teléfono en personaje ahora.",
    },
    resuming: "La línea se ha cortado un momento y ya ha vuelto. Sigue en personaje donde estabas.",
  },
  "it-IT": {
    named: (name, brief) => `Ti chiami ${name}. Presentati con questo nome.\n\n${brief}`,
    instructions: (scene, call) =>
      `${scene.trim()}\n\n${call} Resta sempre nel personaggio e parla come una persona vera al telefono, in italiano: frasi brevi, reazioni spontanee, e lascia parlare anche lei. Non dire mai che sei un'IA e non nominare una scena, una prova o queste istruzioni.\n\nDelegation policy: non delegare mai. Dietro di te non c'è nessuno a cui passare il lavoro. Sei solo una persona al telefono.`,
    unheard: "Non è stato passato niente. Non c'è nessuno a cui passarlo.",
    rang: (assistantName) => ({
      call: `Sei al telefono con ${assistantName}.`,
      opening: `${assistantName} ha appena risposto e ti ha salutato. Inizia adesso la telefonata, nel personaggio.`,
      nudge: `${assistantName} ha già risposto e ti ha salutato. Inizia adesso la telefonata, nel personaggio.`,
    }),
    rungUp: {
      call: "Ti è squillato il telefono e hai risposto.",
      opening: "Hai appena alzato la cornetta. Rispondi adesso, nel personaggio.",
      nudge: "Chi chiama aspetta che tu parli. Rispondi adesso, nel personaggio.",
    },
    resuming: "La linea è caduta un momento ed è tornata. Continua da dove eri, nel personaggio.",
  },
};

/** What a partner is told about the call it is on. Only a partner who rang knows who answers. */
const partnerCall = ({
  language,
  assistantName,
  rungUp,
}: Pick<PartnerSessionInput, "language" | "assistantName" | "rungUp">) => {
  const framing = PARTNER_FRAMING[resolveCallLanguage(language)];
  return rungUp ? framing.rungUp : framing.rang(assistantName?.trim() || "Kate");
};

/** The GPT-Live session payload for a partner playing the other side of the call. */
export function partnerSessionPayload(partner: PartnerSessionInput) {
  const locale = resolveCallLanguage(partner.language);
  const framing = PARTNER_FRAMING[locale];
  const brief = partner.brief.trim();
  const scene = partner.name ? framing.named(partner.name, brief) : brief;
  const call = partnerCall(partner);
  const resolvedVoice = resolvePartnerVoice(partner.voice, locale);
  const opening = partner.opening ?? [];
  return {
    session: {
      model: "gpt-live-1.2",
      // Only the main call is recorded. It already has both voices.
      store: false,
      instructions: framing.instructions(scene, call.call),
      // A Live session always delegates to someone, and by default says at once that it will see to
      // it. This side has nobody, so it takes the longest wait the API allows, in which
      // `partnerDelegationAnswer` calls that off.
      delegation: { type: "client", acknowledgement_delay_ms: 800 },
      audio: { output: { voice: formatOpenAiLiveVoice(resolvedVoice) } },
      input: [
        // To the partner, the assistant is the one who was heard.
        ...opening.map(({ role, text }) => ({
          type: "message",
          role: role === "user" ? "assistant" : "user",
          content: [{ type: role === "user" ? "output_text" : "input_text", text }],
        })),
        {
          type: "message",
          role: "developer",
          content: [
            {
              type: "input_text",
              text: opening.length ? framing.resuming : call.opening,
            },
          ],
        },
      ],
    },
  };
}

/**
 * In the app page, once the partner's data channel exists: calls off the spoken acknowledgement of
 * anything the partner tries to hand over. Left to itself it says "sure, I'll check that", which is
 * the assistant's line in the caller's mouth.
 */
export const partnerDelegationAnswer = (content: string) => `(() => {
  const channel = window.__partnerEvents;
  channel.addEventListener("message", (message) => {
    const event = JSON.parse(message.data);
    if (event.type !== "session.delegation.created") return;
    channel.send(JSON.stringify({
      type: "session.thinking.append",
      event_id: "partner_unheard_" + event.delegation.id,
      delegation_id: event.delegation.id,
      content: ${JSON.stringify(content)},
    }));
  });
})()`;

/** Start a GPT-Live session that plays the other side of the call, briefed by a scene. */
export async function startPartner(
  page: { evaluate<T>(expression: string): Promise<T> },
  partner: PartnerSessionInput,
  apiKey = process.env.OPENAI_API_KEY ?? "",
  /** The caller's side of a rehearsal line, which takes the same request. */
  origin = "https://api.openai.com",
) {
  const payload = partnerSessionPayload(partner);
  const sdp = await page.evaluate<string>(buildPartnerOfferExpression(partner.audio));
  const framing = PARTNER_FRAMING[resolveCallLanguage(partner.language)];
  await page.evaluate(partnerDelegationAnswer(framing.unheard));
  const response = await fetch(`${origin}/v1/live/sessions`, {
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
  database: string;
  page: Awaited<ReturnType<typeof attach>>;
  /** Saved as `report.json` when the run ends. */
  report: Record<string, unknown>;
  controlPort: number;
  controlToken: string;
};

export type GuidedVoiceTurn = {
  startedAt: number;
  endedAt: number;
  caller: string;
  assistant: string;
};

export type GuidedVoiceCall = {
  installFixtureUpgrade(source: string): Promise<void>;
  page: PartnerScene["page"];
  report: PartnerScene["report"];
  sessionId: string;
  say(text: string): Promise<GuidedVoiceTurn>;
};

/** A shell or .env file must not select a checkpoint, enable storage or turn this into a phone call. */
export function selftestEnvironment(inherited: NodeJS.ProcessEnv) {
  const env = { ...inherited };
  for (const key of Object.keys(env)) {
    if (key.startsWith("OVERSEER_SELFTEST_")) delete env[key];
  }
  delete env.OVERSEER_OPERATOR_DRIVER;
  delete env.OVERSEER_BACKGROUND_INSTANCE;
  // Half the live price. Set `ultrafast` for a benchmark whose timings must match a real call.
  env.OVERSEER_FIREWORKS_SERVICE_TIER ||= "priority";
  env.OVERSEER_WHATSAPP_UNREAD = "0";
  env.OVERSEER_WEATHER_SUMMARY = "0";
  delete env.OVERSEER_RECORD_CALLS_DIR;
  delete env.OVERSEER_VOICE_SELFTEST_ALLOW_ANALYSIS_RECORDING;
  delete env.OVERSEER_VOICE_SELFTEST_ALLOW_PHONE_RECORDING;
  delete env.OVERSEER_DESKTOP_INSTANCE;
  return env;
}

export function selftestCallEnv(selected: VoiceSelftestOptions, evidence: string) {
  if (!selected.record) return {};
  return {
    OVERSEER_RECORD_CALLS_DIR: evidence,
    OVERSEER_VOICE_SELFTEST_ALLOW_ANALYSIS_RECORDING: "1",
    ...(selected.sessionChannel === "phone_call"
      ? { OVERSEER_VOICE_SELFTEST_ALLOW_PHONE_RECORDING: "1" }
      : { OVERSEER_DIAGNOSTICS: "1" }),
    ...(selected.forkFrom ? { OVERSEER_SELFTEST_FORK_FROM: selected.forkFrom } : {}),
  };
}

/** Copies the sign-ins that `from` keeps for these plugins, and no others, into `into`. */
export async function copySignIns(from: string, into: string, plugins: readonly string[]) {
  const [source, target] = [join(from, "oauth"), join(into, "oauth")];
  await mkdir(target, { recursive: true, mode: 0o700 });
  for await (const file of new Bun.Glob("*.json").scan(source)) {
    const { plugin } = JSON.parse(await readFile(join(source, file), "utf8")) as {
      plugin?: string;
    };
    if (plugin && plugins.includes(plugin)) await cp(join(source, file), join(target, file));
  }
}

/** What the daemon has logged so far, in order. */
export async function readDiagnostics<T extends { seq: number }>(scratch: string) {
  const log: T[] = [];
  for await (const path of new Bun.Glob("diagnostics/diagnostics-*.jsonl").scan(scratch)) {
    for (const line of (await labText(scratch, path)).split("\n")) {
      try {
        if (line) log.push(JSON.parse(line));
      } catch {
        continue;
      }
    }
  }
  return log.toSorted((a, b) => a.seq - b.seq);
}

/**
 * What the Brain did in a synthetic call, for comparing models: every stored message with its
 * thinking, each request's tokens and cost, and the timings from the diagnostics log.
 */
export async function readBrainEvidence(scratch: string, database: string) {
  const log = await readDiagnostics(scratch);
  const ledger = labDatabase(database);
  try {
    const messages = ledger
      .query<{ kind: string; payload: string; committed_at: string }, []>(
        "SELECT kind, payload, committed_at FROM brain_transcript_entries ORDER BY rowid",
      )
      .all()
      .map(({ kind, payload, committed_at }) => ({
        kind,
        committedAt: committed_at,
        payload: JSON.parse(payload) as unknown,
      }));
    const usage = ledger.query("SELECT * FROM usage_events ORDER BY id").all();
    return { messages, usage, log };
  } finally {
    ledger.close();
  }
}

/** Keep only the provider ID, not the scratch log's prompts, tool arguments or other diagnostics. */
export async function readSelftestCheckpoint(scratch: string, forkFrom?: string) {
  const callMode = forkFrom ? "fork" : "fresh";
  let latest: { seq: number; providerSessionId: string } | undefined;
  const logs = new Bun.Glob("diagnostics/diagnostics-*.jsonl");
  for await (const path of logs.scan(scratch)) {
    const lines = (await readFile(join(scratch, path), "utf8")).split("\n");
    for (const line of lines) {
      if (!line.includes("call.checkpoint")) continue;
      let event;
      try {
        event = JSON.parse(line);
      } catch {
        continue; // A daemon killed during shutdown can leave a partial line.
      }
      if (
        event?.type === "call.checkpoint" &&
        event.callMode === callMode &&
        Number.isSafeInteger(event.seq) &&
        typeof event.providerSessionId === "string" &&
        providerSessionIdPattern.test(event.providerSessionId) &&
        event.providerSessionId !== forkFrom &&
        (!latest || event.seq > latest.seq)
      )
        latest = event;
    }
  }
  if (!latest) return undefined;
  return { callMode, providerSessionId: latest.providerSessionId };
}

/**
 * Place one call. `direct` takes over a `--partner` call after the partner joins, and the call ends
 * when it settles. `guide` drives a standard call with spoken turns and checks between turns.
 * Returns the evidence folder and the report.
 */
export async function placeCall(
  argv: string[],
  direct?: (scene: PartnerScene) => Promise<void>,
  guide?: (call: GuidedVoiceCall) => Promise<void>,
  options?: {
    isolatedHome?: boolean;
    webEvidence?: boolean;
    fixturePlugin?: {
      name: string;
      port: number;
      setup: (home: string, origin: string) => Promise<void>;
    };
  },
): Promise<{ evidence: string; report: Record<string, unknown> }> {
  const selected = parseVoiceSelftestOptions(argv, Boolean(guide));
  if (
    selected.apparitionLab !== undefined &&
    (!selected.apparitionLab ||
      !guide ||
      !selected.withBrain ||
      selected.seedPluginsFrom ||
      selected.seedPlugins.length ||
      selected.partner ||
      selected.sessionChannel === "phone_call")
  )
    throw new Error("The lab requires a guided --with-brain call without seeded plugins");
  const partnerBrief =
    selected.partner &&
    (await readFile(selected.partner.scene, "utf8").then((text) =>
      selected.partner!.beats ? withBeats(text, selected.partner!.beats) : text,
    ));
  // A lab's daemon, and on Linux every daemon of a call, runs behind the wall with a home of its own.
  const walled =
    process.platform === "linux" ||
    Boolean(options?.isolatedHome || selected.apparitionLab || selected.line === "rehearsal");
  if (walled) assertWall();
  freshDesktop({ reuseOnly: !selected.build });
  const brainEnv = selected.withBrain ? await loadSelftestBrainEnv({ walled }) : {};
  const inherited = selftestEnvironment(process.env);
  const openAiKey = projectOpenAiKey();
  const mergedEnv: NodeJS.ProcessEnv = {
    ...inherited,
    ...brainEnv,
    ...(openAiKey && { OPENAI_API_KEY: openAiKey }),
  };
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
  const resolvedFixtureLiveContext = selected.fixtureLiveContext
    ? resolve(selected.fixtureLiveContext)
    : undefined;
  if (resolvedFixtureLiveContext) {
    const info = await stat(resolvedFixtureLiveContext);
    if (!info.isFile()) {
      throw new Error(`--fixture-live-context "${selected.fixtureLiveContext}" must be a file`);
    }
  }
  // Runs started together get their own folders; the time comes first, so folders sort by it.
  const stamp = `${new Date().toISOString().replace(/[:.]/gu, "-")}-${crypto.randomUUID().slice(0, 8)}`;
  const evidence = join(projectRoot, ".overseer/voice-selftest", stamp);
  const scratch = await mkdtemp(join(tmpdir(), "overseer-voice-selftest-"));
  const database = join(scratch, "ledger.sqlite");
  // For what this side writes while the daemon runs, and the daemon has no business with.
  const aside = await mkdtemp(join(tmpdir(), "overseer-voice-selftest-aside-"));
  if (walled) mergedEnv.HOME = scratch;
  const callbackPhone =
    resolvedFixturePhoneTools &&
    resolvedFixtureVault &&
    selected.callDirection === "inbound" &&
    process.env.OVERSEER_SELFTEST_PENDING_CALLBACK === "1"
      ? selected.callerNumber
      : undefined;
  const phoneToolsLogPath =
    selected.sessionChannel === "phone_call" || resolvedFixturePhoneTools
      ? join(scratch, "phone-tools-telemetry.jsonl")
      : undefined;
  const children: Walled[] = [];
  const report: Record<string, unknown> = {
    startedAt: new Date().toISOString(),
    walled,
    ...(selected.programTool && { programTool: true }),
    turns: [],
  };
  const harnessTelemetry = phoneToolsLogPath
    ? createPhoneToolsTelemetryWriter(phoneToolsLogPath)
    : undefined;
  let page: Awaited<ReturnType<typeof attach>> | undefined;
  let failure: unknown;
  const legs = selected.partner ? 2 : 1;
  let note: CallNote | undefined;
  let reader: ReturnType<typeof createReader> | undefined;
  let timeline: ReturnType<typeof createTimeline> | undefined;
  let rehearsal: RehearsalLine | undefined;
  let dialedAt: number | undefined;
  const extras = paidExtras();
  /** Clips of scripted lines, noted beside the call as each is made. */
  let lineClips: ReturnType<typeof meterCalls> | undefined;
  const removeFolders = async () => {
    for (const folder of [scratch, aside]) await rm(folder, { recursive: true, force: true });
  };
  const stopChildren = async () => {
    for (const child of children.toReversed()) {
      child.kill("SIGTERM");
      await Promise.race([child.exited, Bun.sleep(5_000)]);
      if (child.exitCode === null) child.kill("SIGKILL");
      // A walled daemon's folders hold only plain files and folders once this has settled.
      await child.exited;
    }
  };
  // Children outlive this process if it is killed, so stop them on a signal too.
  let stopGuard: (() => void) | undefined;
  const onSignal = () => {
    page?.close();
    void stopChildren()
      .then(removeFolders)
      .finally(() => process.exit(1));
  };
  for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, onSignal);
  try {
    await mkdir(evidence, { recursive: true, mode: 0o700 });
    const planned = plannedCallSeconds(selected, Boolean(guide));
    note = noteCall({
      line: selected.line,
      usd: selected.line === "live" ? liveUsd(legs, planned) : rehearsalUsd(planned),
    });
    // After the call, so that the call takes the place of what was held with the key.
    lineClips = meterCalls();
    if (selected.line === "rehearsal") {
      reader = createReader(mergedEnv.OPENAI_API_KEY ?? "");
      rehearsal = await RehearsalLine.open(reader.read);
    }
    if (callbackPhone) seedCallback(database, callbackPhone);
    // Seed the isolated encrypted passphrase store directly on disk (0600 AES-256-GCM) so the
    // plaintext passphrase NEVER passes through env vars, HTTP logs, daemon.log, report.json, or stdout.
    if (selected.ownerPassphrase) {
      const store = new PhoneLinePassphraseStore(scratch);
      await store.setPassphrase(selected.ownerPassphrase);
    }
    const revision = Bun.spawnSync(["git", "rev-parse", "--short", "HEAD"], { cwd: projectRoot });
    const dirty = Bun.spawnSync(["git", "status", "--porcelain"], { cwd: projectRoot });
    report.source = {
      revision: revision.stdout.toString().trim(),
      dirty: dirty.stdout.toString().trim().length > 0,
    };

    if (selected.apparitionLab) {
      await setupApparitionLab(scratch, selected.apparitionLab);
      if (!mergedEnv.OVERSEER_BRAIN_MODEL?.includes("deepseek-v4p1-flash"))
        throw new Error("Lab requires the metered DeepSeek Flash Brain");
    }
    if (selected.seedPluginsFrom) {
      console.log(
        `This run uses your real accounts: the sign-ins of ${selected.seedPlugins.join(", ")} are copied into the call's home, where a worker can read them.`,
      );
      report.realAccounts = selected.seedPlugins;
      await copySignIns(
        selected.seedPluginsFrom,
        join(scratch, "plugin-state"),
        selected.seedPlugins,
      );
    }

    const [controlPort, debugPort] = [freePort(), freePort()];
    if (options?.fixturePlugin) {
      if (!options.isolatedHome || !guide || selected.seedPluginsFrom || selected.apparitionLab)
        throw new Error("Fixture plugins require an isolated guided call");
      const origin = "http://127.0.0.1:" + controlPort;
      await options.fixturePlugin.setup(scratch, origin);
      if (options.fixturePlugin.name === "whatsapp-mcp") delete mergedEnv.OVERSEER_WHATSAPP_UNREAD;
      mergedEnv.OVERSEER_EVENTS_ORIGIN = origin;
      mergedEnv.OVERSEER_EVENTS_ALLOW_LOOPBACK = "1";
    }
    const token = crypto.randomUUID();
    const daemonPath = join(evidence, "daemon.log");
    const daemonLog = () => labText(evidence, "daemon.log");
    await using daemonOutput = await open(daemonPath, "w", 0o600);
    const preload = rehearsal
      ? ["--preload", join(import.meta.dir, "voice-rehearsal-preload.ts")]
      : [];
    const daemon = {
      command: ["bun", "--no-env-file", ...preload, "apps/control/src/main.ts"],
      env: {
        ...mergedEnv,
        ...(rehearsal && { OVERSEER_VOICE_REHEARSAL_URL: rehearsal.url("assistant") }),
        OVERSEER_PORT: String(controlPort),
        OVERSEER_DATABASE: database,
        OVERSEER_CONTROL_TOKEN: token,
        ...selftestCallEnv(selected, evidence),
        ...(selected.brainEvidence ? { OVERSEER_DIAGNOSTICS: "1" } : {}),
        ...(resolvedFixtureVault ? { OVERSEER_OBSIDIAN_VAULT_ROOT: resolvedFixtureVault } : {}),
        ...(resolvedFixturePhoneTools
          ? { OVERSEER_SELFTEST_PHONE_TOOLS_FIXTURE: resolvedFixturePhoneTools }
          : {}),
        ...(resolvedFixtureLiveContext
          ? { OVERSEER_SELFTEST_LIVE_CONTEXT_FIXTURE: resolvedFixtureLiveContext }
          : {}),
        ...(!selected.liveContext ? { OVERSEER_LIVE_CONTEXT_BRIEFING: "0" } : {}),
        ...(phoneToolsLogPath ? { OVERSEER_SELFTEST_PHONE_TOOLS_LOG: phoneToolsLogPath } : {}),
      },
    };
    children.push(
      walled
        ? await spawnWalled({
            ...daemon,
            home: scratch,
            write: [evidence],
            read: [
              resolvedFixtureVault,
              resolvedFixturePhoneTools,
              resolvedFixtureLiveContext,
            ].filter((path) => path !== undefined),
            calls: [
              ...(rehearsal ? [Number(new URL(rehearsal.url("assistant")).port)] : []),
              ...(options?.fixturePlugin ? [options.fixturePlugin.port] : []),
              ...(selected.apparitionLab ? [APPARITION_PORT] : []),
            ],
            serves: [controlPort],
            output: daemonOutput.fd,
            programTool: selected.programTool,
          })
        : Bun.spawn(daemon.command, {
            cwd: projectRoot,
            env: daemon.env,
            stdout: daemonOutput.fd,
            stderr: daemonOutput.fd,
          }),
    );
    await until("overseerd to listen", 30_000, async () => {
      if (children[0]!.exitCode !== null) throw new Error(`overseerd exited: ${await daemonLog()}`);
      return (await daemonLog().catch(() => "")).includes("overseerd listening") ? true : undefined;
    });

    const controlHeaders = {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
    };
    const capabilitiesRes = await fetch(
      `http://127.0.0.1:${controlPort}/v1/settings/capabilities?includeBrain=1`,
      { headers: controlHeaders },
    );
    if (!capabilitiesRes.ok)
      throw new Error(`GET /v1/settings/capabilities failed: HTTP ${capabilitiesRes.status}`);
    const capabilities = (await capabilitiesRes.json()) as {
      personas: Array<{
        id: string;
        displayName: string;
        audience?: PersonaAudience;
        voices?: PersonaVoiceOption[];
      }>;
      brain?: BrainCapabilities;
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
        operator: OperatorSettings;
        [key: string]: unknown;
      };
    };
    report.brainEffort = modelBrainEffort(
      selected.brainEffort,
      defaults.settings.operator.options,
      capabilities.brain,
    );
    const targetPersonaId = selected.persona ?? defaults.settings.persona_id;
    const personaMeta = capabilities.personas.find((persona) => persona.id === targetPersonaId);
    if (!personaMeta) throw new Error(`Unknown persona "${targetPersonaId}"`);
    // The settings catalog names only the app's own languages.
    const personaLanguage = personaCallLanguage(loadBundledPersonas().get(targetPersonaId));
    const lines = selected.says.map((line) => {
      const timed = /^\+(\d+(?:\.\d+)?):(.*)$/su.exec(line);
      return timed
        ? { text: timed[2]!.trim(), afterMs: Number(timed[1]) * 1_000 }
        : { text: line, afterMs: undefined };
    });
    // `say` and Siri are only on a Mac.
    const hasOwnVoice = process.platform === "darwin" || selected.voice !== undefined;
    const readLine = (text: string) =>
      readAloud(text, {
        locale: personaLanguage,
        apiKey: mergedEnv.OPENAI_API_KEY ?? "",
        purse: lineClips!.openai,
      });
    // A public persona speaks only on the phone line, which chooses its own.
    const phonePersona = personaMeta.audience === "public";
    if (phonePersona && selected.sessionChannel !== "phone_call")
      throw new Error(`"${targetPersonaId}" needs --session-channel phone_call`);
    // Before the call, so that a line that comes out wrong does not cost one.
    if (!rehearsal && !hasOwnVoice) for (const { text } of lines) await readLine(text);
    if (
      (!phonePersona && (selected.persona !== undefined || selected.personaVoice !== undefined)) ||
      selected.speechEagerness !== undefined ||
      selected.brainEffort !== undefined
    ) {
      const { voice: _drop, ...restRealtime } = defaults.settings.realtime;
      const patchRes = await fetch(`http://127.0.0.1:${controlPort}/v1/settings/defaults`, {
        method: "PATCH",
        headers: controlHeaders,
        body: JSON.stringify({
          expectedRevision: defaults.revision,
          settings: {
            ...defaults.settings,
            ...(!phonePersona && { persona_id: targetPersonaId }),
            realtime: {
              ...restRealtime,
              ...(selected.personaVoice && !phonePersona ? { voice: selected.personaVoice } : {}),
              ...(selected.speechEagerness ? { speech_eagerness: selected.speechEagerness } : {}),
            },
            ...(selected.brainEffort && {
              operator: withOperatorOption(
                defaults.settings.operator,
                "reasoningEffort",
                selected.brainEffort,
              ),
            }),
          },
        }),
      });
      if (!patchRes.ok)
        throw new Error(
          `PATCH /v1/settings/defaults failed: HTTP ${patchRes.status} ${await patchRes.text()}`,
        );
    }
    const targetVoice =
      selected.personaVoice ??
      (typeof defaults.settings.realtime.voice === "string"
        ? defaults.settings.realtime.voice
        : undefined);
    const personaOutputGainDb = resolveVoiceOptionOutputGainDb(personaMeta.voices, targetVoice);
    report.persona = {
      id: targetPersonaId,
      displayName: personaMeta.displayName,
      language: personaLanguage,
      ...(selected.personaVoice ? { voice: selected.personaVoice } : {}),
      ...(personaOutputGainDb !== 0 ? { outputGainDb: personaOutputGainDb } : {}),
    };
    if (selected.speechEagerness) report.speechEagerness = selected.speechEagerness;
    const assistantName = personaMeta.displayName.trim() || "Kate";
    const partnerLocale = selected.partnerLang ?? personaLanguage;
    const partnerConfig = selected.partner
      ? {
          ...selected.partner,
          voice: resolvePartnerVoice(selected.partner.voice, partnerLocale),
          language: partnerLocale,
          assistantName,
          rungUp: selected.callDirection === "outbound",
        }
      : undefined;
    if (partnerConfig) {
      report.partner = {
        scene: partnerConfig.scene,
        ...(partnerConfig.beats && { beats: partnerConfig.beats }),
        voice: partnerConfig.voice,
        ...(partnerConfig.name ? { name: partnerConfig.name } : {}),
        language: partnerLocale,
        audio: partnerConfig.audio,
      };
    }

    const enrollCallerAsOwner = Boolean(
      (selected.ownerPassphrase || selected.ownerNumber) && selected.callerNumber,
    );
    if (
      selected.ownerBypass ||
      enrollCallerAsOwner ||
      phonePersona ||
      selected.sessionChannel === "phone_call"
    ) {
      const phoneRes = await fetch(`http://127.0.0.1:${controlPort}/v1/settings/phone-line`, {
        headers: controlHeaders,
      });
      if (!phoneRes.ok) {
        throw new Error(`GET /v1/settings/phone-line failed: HTTP ${phoneRes.status}`);
      }
      const currentPhone = (await phoneRes.json()) as PhoneLineSettings;
      const { revision: phoneRevision, hasOwnerPassphrase: _ignored, ...restPhone } = currentPhone;
      const ownerPhoneNumbers =
        enrollCallerAsOwner && selected.callerNumber
          ? [...new Set([...restPhone.ownerPhoneNumbers, selected.callerNumber])]
          : restPhone.ownerPhoneNumbers;
      const putPhoneRes = await fetch(`http://127.0.0.1:${controlPort}/v1/settings/phone-line`, {
        method: "PUT",
        headers: controlHeaders,
        body: JSON.stringify({
          expectedRevision: phoneRevision,
          ...restPhone,
          ownerPhoneNumbers,
          askOwnerPassphrase: Boolean(selected.ownerPassphrase),
          recordPhoneCalls: selected.record,
          ...(selected.ownerBypass ? { ownerNumberTestBypass: true } : {}),
          ...(phonePersona && {
            inboundPersonaId: targetPersonaId,
            inboundVoice: selected.personaVoice ?? null,
            outboundPersonaId: targetPersonaId,
            outboundVoice: selected.personaVoice ?? null,
          }),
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

    if (selected.seedPluginsFrom || selected.apparitionLab || options?.fixturePlugin) {
      const headers = controlHeaders;
      const listRes = await fetch(`http://127.0.0.1:${controlPort}/v1/plugins`, { headers });
      if (!listRes.ok) throw new Error(`GET /v1/plugins failed: HTTP ${listRes.status}`);
      const snap = (await listRes.json()) as {
        plugins: Array<{ name: string; enabled: boolean }>;
      };
      if (selected.apparitionLab && !snap.plugins.some((plugin) => plugin.name === "apparition"))
        throw new Error("Lab plugin not discovered");
      const allowlist = options?.fixturePlugin
        ? new Set([options.fixturePlugin.name])
        : selected.apparitionLab
          ? new Set(["apparition"])
          : selected.seedPlugins.length > 0
            ? new Set(selected.seedPlugins)
            : undefined;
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
          body: JSON.stringify({
            plugin: plugin.name,
            // Apparition labels its own screens as the outside world, so a lower tier asks per scene.
            permissionTier: plugin.name === "apparition" ? "full_access" : "allow_low_risk",
          }),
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

    if (selected.apparitionLab) stopGuard = guardLabCall(database, onSignal);
    const electron = (
      (await import(resolve(projectRoot, "apps/desktop/node_modules/electron/index.js"))) as {
        default: string;
      }
    ).default;
    const { O_WRONLY, O_CREAT, O_TRUNC } = constants;
    await using desktopOutput = await labOpen(
      evidence,
      "desktop.log",
      O_WRONLY | O_CREAT | O_TRUNC,
      0o600,
    );
    children.push(
      Bun.spawn(
        [
          electron,
          resolve(projectRoot, "apps/desktop"),
          ...(process.platform === "linux" ? ["--no-sandbox"] : []),
          `--user-data-dir=${join(aside, "electron")}`,
          `--remote-debugging-port=${debugPort}`,
          "--synthetic-mic",
          ...(selected.apparitionLab || options?.fixturePlugin ? ["--offscreen-lab"] : []),
          "--mute-audio",
        ],
        {
          cwd: projectRoot,
          env: {
            ...inherited,
            ...(options?.isolatedHome ? { HOME: aside } : {}),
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
    const readTimeline = (timeline = createTimeline(database, assistantName));
    // Every wait polls this, so a rehearsal line that can no longer answer ends the call at once.
    const snapshot = async () => {
      const now = await Promise.race([
        page!.evaluate<Snapshot>(SNAPSHOT),
        ...(rehearsal ? [rehearsal.failure] : []),
      ]);
      return { ...now, entries: readTimeline(now.entries) };
    };
    /** Wait until the call has been idle (listening, no work) for the quiet period. */
    const settle = async (
      minimumEntries: number,
      timeoutMs: number,
      since = Infinity,
      requireSpeech = false,
    ) => {
      let quietSince: number | undefined;
      return until("the conversation to settle", timeoutMs, async () => {
        const now = await snapshot();
        if (now.farewellEnded) return now;
        if (
          selected.analysisEvidence &&
          (now.activity === "Voice disconnected" ||
            now.entries.some(
              (row) => row.kind === "error" && row.text.startsWith("Voice rate limit reached."),
            ))
        )
          throw new Error("Analysis audition disconnected before the conversation settled");
        // Private analysis speech intentionally has no durable timeline rows. A provider
        // response or a silent swap is also evidence that the synthetic input was consumed.
        const idle =
          now.activity === "listening" &&
          !now.waitingForAnalysisPeer &&
          !now.working &&
          (requireSpeech
            ? now.lastSpokenAt >= since
            : now.entries.length >= minimumEntries || now.lastResponseAt >= since);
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
    if (selected.analysisEvidence) {
      const expectedLabel = ANALYSIS_V2_SCENES.find((scene) =>
        scene.steps.some(
          (step) => step.kind === "analysis-pin" && selected.says.includes(step.say),
        ),
      )?.canary;
      await page.evaluate(`(() => {
        const expectedLabel = ${JSON.stringify(expectedLabel?.normalize("NFC").toLowerCase())};
        window.__analysisEvidence = [];
        let exits = 0;
        let swapAt = 0;
        window.__waitingForAnalysisPeer = () => exits === 2 || (swapAt > 0 &&
          !window.overseerSyntheticMic?.trace.some(e => e.type === "session.started" && e.at >= swapAt));
        window.overseer.control.onMessage(raw => {
          const message = JSON.parse(raw);
          if (message.type === "event" && !message.replay && message.event.type === "VoiceAnalysisModeChanged" && message.event.payload.swap) {
            exits = message.event.payload.swap === "enter" ? 0 : exits + 1;
            swapAt = Date.now();
          }
          if (message.type !== 'analysis-mode.companion') return;
          window.__analysisEvidence.push({
            active: message.active,
            epoch: message.analysisEpoch,
            revision: message.revision,
            selectionSource: message.selectionSource,
            selectedTurnId: message.selectedTurnId,
            inspectedTurnId: message.inspectedTurn?.turnId,
            contextTurnId: message.inspectedContext?.turnId,
            timeline: message.timeline.map(({turnId,route}) => ({turnId,route})),
            timing: message.live?.latestQueryTiming,
            decisions: message.inspectedTurn?.decisions.map(
              ({decisionId,kind,chosen,confidence,threshold,provenance}) =>
                ({decisionId,kind,chosen,confidence,threshold,provenance})),
            simulations: message.simulations?.map(
              ({simId,kind,turnId,decisionId,originalChoice,simulatedChoice,threshold,
                provenance,method,gatePassed,simulatedConfidence}) =>
              ({simId,kind,turnId,decisionId,originalChoice,simulatedChoice,threshold,
                provenance,method,gatePassed,simulatedConfidence})),
            pins: message.pins?.length,
            pinLabelMatches: expectedLabel && message.pins?.some(pin=>pin.label.trim().normalize("NFC").toLowerCase()===expectedLabel),
          });
        });
      })()`);
    }
    if (guide || selected.phoneHolds.length)
      await page.evaluate(`window.overseer.control.onMessage(raw => {
        const message = JSON.parse(raw);
        if (message.type === "session")
          window.__guidedVoiceConnection = {
            sessionId: message.sessionId, epoch: message.connectionEpoch, provider: message.provider,
          };
      })`);
    dialedAt = Date.now();
    await page.evaluate(`(() => {
      window.__selftestErrors = [];
      window.addEventListener("error", (event) => window.__selftestErrors.push(String(event.error ?? event.message)));
      window.addEventListener("unhandledrejection", (event) => window.__selftestErrors.push(String(event.reason)));
      document.querySelector("${selected.startInAnalysis ? "#analysis-mode-toggle" : "#start-session"}").click();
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
      await startPartner(
        page,
        {
          brief: partnerBrief!,
          voice: partnerConfig.voice,
          name: partnerConfig.name,
          language: partnerConfig.language,
          assistantName: partnerConfig.assistantName,
          rungUp: partnerConfig.rungUp,
          audio: partnerConfig.audio,
        },
        mergedEnv.OPENAI_API_KEY ?? "",
        rehearsal?.url("caller"),
      );
      console.log(`The partner (${partnerConfig.voice}) joined the call`);
      // If the assistant finished a very brief greeting ("Hiii.") before the partner WebRTC leg
      // connected, GPT-Live can occasionally wait silently for incoming audio. Nudge the partner
      // once after 4.5s if it has not emitted any speech yet.
      await page.evaluate(`(() => {
        const channel = window.__partnerEvents;
        const mic = window.overseerSyntheticMic;
        if (!channel || !mic) return;
        const nudgeText = ${JSON.stringify(partnerCall(partnerConfig).nudge)};
        setTimeout(() => {
          const spoke = mic.trace.some((e) => e.type === "partner.session.output_transcript.delta");
          if (spoke || channel.readyState !== "open") return;
          try {
            channel.send(JSON.stringify({
              type: "session.commentary.append",
              event_id: "partner_opening_nudge",
              delegation_id: null,
              content: nudgeText,
            }));
          } catch {}
        }, 4500);
      })()`);
    }
    let seen = selected.partner ? [] : (await settle(0, 30_000)).entries;
    report.opening = seen;

    const speak = async (text: string, index: number) => {
      if (await page!.evaluate<boolean>(FAREWELL_ENDED))
        throw new Error("Call ended before the remaining scripted turns");
      if (rehearsal) {
        const startedAt = Date.now();
        await rehearsal.callerSays(text);
        return startedAt;
      }
      const clip = hasOwnVoice
        ? await synthesize(text, join(aside, `say-${index}.wav`), selected.voice)
        : Buffer.from(await readLine(text)).toString("base64");
      const startedAt = Date.now();
      await page!.evaluate(`(() => {
        if (${FAREWELL_ENDED}) throw new Error("Call ended before the remaining scripted turns");
        return window.overseerSyntheticMic.speak(${JSON.stringify(clip)});
      })()`);
      return startedAt;
    };
    if (guide) {
      const readConnection = () =>
        page!.evaluate<{ sessionId: string; epoch: number; provider: string } | undefined>(
          "window.__guidedVoiceConnection",
        );
      const connection = await readConnection();
      if (!connection?.sessionId || connection.provider !== "openai")
        throw new Error("Guided turns require a connected OpenAI Live session");
      let index = 0;
      await guide({
        async installFixtureUpgrade(source) {
          if (!options?.fixturePlugin) throw new Error("Missing isolated plugin fixture");
          const response = await fetch(`http://127.0.0.1:${controlPort}/v1/plugins/install`, {
            method: "POST",
            headers: controlHeaders,
            body: JSON.stringify({ source, replace: true, enable: true }),
          });
          if (!response.ok) throw new Error("Fixture upgrade failed: " + response.status);
        },
        page,
        report,
        sessionId: connection.sessionId,
        async say(text) {
          const startedAt = await speak(text, index++);
          const after = await settle(seen.length + 1, selected.turnTimeoutMs, startedAt, true);
          const turn = await page!.evaluate<{ caller: string; assistant: string }>(`(() => {
            const events = window.overseerSyntheticMic.trace.filter(event => event.at >= ${startedAt});
            const words = side => events.filter(event => event.type === "session." + side + "_transcript.delta")
              .map(event => event.transcript ?? "").join("").trim();
            return { caller: words("input"), assistant: words("output") };
          })()`);
          const turnEvidence = { ...turn, startedAt, endedAt: Date.now() };
          (report.turns as unknown[]).push({
            said: text,
            tookMs: turnEvidence.endedAt - startedAt,
            heard: after.entries.slice(seen.length),
            ...turnEvidence,
          });
          seen = after.entries;
          const current = await readConnection();
          if (
            after.farewellEnded ||
            current?.sessionId !== connection.sessionId ||
            current?.epoch !== connection.epoch
          )
            throw new Error("The guided call ended or changed connection mid-journey");
          return turnEvidence;
        },
      });
    }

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
            if (rehearsal && path === "/play")
              return new Response("A rehearsal carries words, not audio\n", { status: 400 });
            if (rehearsal && path === "/say" && text) await rehearsal.callerSays(text);
            else if ((path === "/say" || path === "/play") && text) {
              const clip =
                path === "/say"
                  ? await synthesize(text, join(aside, `say-${clips++}.wav`), selected.voice)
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
      if (direct) await direct({ database, page, report, controlPort, controlToken: token });
      else {
        const partnerLanguage: CallLanguage =
          partnerConfig?.language ?? selected.partnerLang ?? "es-ES";
        let takeoverTriggered = false;
        let dtmfNotified = 0;
        let holdCueForLastDeltaAt: number | undefined;
        let harnessEventSeq = 0;
        const sendPartnerInstruction = async (content: string, eventId: string) => {
          // An instruction alone does not make a text model take its turn.
          if (rehearsal) return rehearsal.prompt(content);
          await page!
            .evaluate(
              `(() => {
                const channel = window.__partnerEvents;
                if (!channel || channel.readyState !== "open") return false;
                channel.send(JSON.stringify({
                  type: "session.instructions.append",
                  event_id: ${JSON.stringify(eventId)},
                  delegation_id: null,
                  content: ${JSON.stringify(content)},
                }));
                return true;
              })()`,
            )
            .catch(() => false);
        };
        const follow = followScene(
          createSceneJudge({ apiKey: mergedEnv.OPENAI_API_KEY ?? "", onUsage: extras.add }),
          selected.holdResumeAfterMs,
        );
        let talking = false;
        const holds = [...selected.phoneHolds];
        let hold: { until: number; noticeMs: number; isNoticed: boolean } | undefined;
        /** The silence of a hold does not mean that they have nothing more to say. */
        let isBack = false;
        const setHold = async (onHold: boolean) => {
          if (rehearsal) rehearsal.onHold = onHold;
          const sent = await page!.evaluate<{ sent?: boolean }>(`(() => {
            for (const track of window.__phoneLine) track.enabled = ${!onHold};
            window.overseerSyntheticMic.record({ type: "phone_line.${onHold ? "on_hold" : "off_hold"}" });
            const { sessionId, epoch } = window.__guidedVoiceConnection;
            return window.overseer.control.send({
              type: "client.phone-hold", sessionId, connectionEpoch: epoch, onHold: ${onHold},
            });
          })()`);
          if (!sent?.sent) throw new Error("The daemon was not told of the hold");
          ((report.phoneHolds ??= []) as unknown[]).push({ onHold, at: new Date().toISOString() });
        };
        while (Date.now() < deadline) {
          const { farewellEnded, working } = await snapshot();
          if (farewellEnded) break;
          // Nobody has taken leave with a goodbye that went into a dead line.
          const trace = wordsThatCameThrough(
            await page!
              .evaluate<PartnerTraceEvent[]>("window.overseerSyntheticMic?.trace ?? []")
              .catch(() => [] as PartnerTraceEvent[]),
          );
          if (hold) {
            if (Date.now() >= hold.until) {
              await setHold(false);
              hold = undefined;
              isBack = true;
            } else if (!hold.isNoticed && hold.until - Date.now() < hold.noticeMs) {
              hold.isNoticed = true;
              await sendPartnerInstruction(
                deadLineCue(partnerLanguage),
                `partner_dead_line_${harnessEventSeq++}`,
              );
            }
            await Bun.sleep(100);
            continue;
          }
          const [next] = holds;
          const { side, turns } = phoneTurn(trace);
          if (next && side === next.side && turns[side] >= next.turn) {
            holds.shift();
            await setHold(true);
            const ms = next.seconds * 1_000;
            // Somebody waits a while before they wonder. A short hold is over by then.
            hold = { until: Date.now() + ms, noticeMs: ms - 8_000, isNoticed: false };
            continue;
          }
          const state = await follow(trace, Date.now(), working || isBack);
          isBack = false;
          if (state.both && !talking) {
            talking = true;
            console.log(BOTH_TALKING);
          }
          if (state.hangUp) {
            report.hungUpWhenOver = true;
            break;
          }
          if (selected.dtmfPartnerBridge && phoneToolsLogPath) {
            const raw = (await labTextIfThere(scratch, basename(phoneToolsLogPath))) ?? "";
            const digitsList = parseDtmfDigitsFromTelemetry(raw);
            for (const digits of digitsList.slice(dtmfNotified)) {
              await sendPartnerInstruction(
                dtmfPartnerBridgeCue(digits, partnerLanguage),
                `partner_dtmf_${harnessEventSeq++}`,
              );
            }
            dtmfNotified = Math.max(dtmfNotified, digitsList.length);
          }
          // Nobody who has said goodbye is on hold.
          if (selected.holdResumeAfterMs !== undefined && state.waiting) {
            const now = Date.now();
            const silentSince = partnerSilentSince(trace, now, selected.holdResumeAfterMs);
            if (silentSince !== undefined && holdCueForLastDeltaAt !== silentSince) {
              holdCueForLastDeltaAt = silentSince;
              const waitedMs = now - silentSince;
              await sendPartnerInstruction(
                holdResumeCue(partnerLanguage, waitedMs),
                `partner_hold_resume_${harnessEventSeq++}`,
              );
              harnessTelemetry?.record({
                kind: "call_hold",
                sessionId: "phone-call",
                outcome: "resumed",
                data: { waitedMs },
              });
            }
          }
          if (selected.takeoverAfterAssistantTurns !== undefined && !takeoverTriggered) {
            const assistantTurns = countAssistantTurnsFromTrace(trace, Date.now());
            if (assistantTurns >= selected.takeoverAfterAssistantTurns) {
              takeoverTriggered = true;
              // Stamp the takeover marker at initiation, before the live endpoint/interrupt calls,
              // so any assistant speech emitted after takeover begins is genuinely caught.
              await page!
                .evaluate(
                  `window.overseerSyntheticMic?.record?.({ type: "phone_line.active_call.take_over" })`,
                )
                .catch(() => undefined);
              let endpointOk = false;
              let endpointTakenOver = false;
              let endpointStatus: number | undefined;
              let endpointReason: string | undefined;
              try {
                const response = await fetch(
                  `http://127.0.0.1:${controlPort}/v1/phone-line/active-call/take-over`,
                  {
                    method: "POST",
                    headers: controlHeaders,
                    body: JSON.stringify({ reason: "Owner takeover eval hook" }),
                  },
                );
                endpointStatus = response.status;
                const body = (await response.json().catch(() => ({}))) as {
                  ok?: unknown;
                  takenOver?: unknown;
                  reason?: unknown;
                };
                endpointOk = body.ok === true;
                endpointTakenOver = body.takenOver === true;
                if (typeof body.reason === "string") endpointReason = body.reason;
              } catch (error) {
                endpointReason = error instanceof Error ? error.message : String(error);
              }
              harnessTelemetry?.record({
                kind: "owner_takeover",
                sessionId: "phone-call",
                outcome: endpointTakenOver ? "taken_over" : endpointOk ? "completed" : "failed",
                data: {
                  assistantTurns,
                  endpointOk,
                  endpointTakenOver,
                  ...(endpointStatus !== undefined ? { httpStatus: endpointStatus } : {}),
                  ...(endpointReason ? { reason: endpointReason } : {}),
                },
              });
              await page!
                .evaluate(`(() => { document.querySelector("#interrupt-speech")?.click(); })()`)
                .catch(() => undefined);
              await Bun.sleep(250);
              const afterTakeover = await snapshot().catch(() => undefined);
              if (!endpointTakenOver || (afterTakeover && afterTakeover.activity !== "Ready")) {
                await page!
                  .evaluate(
                    `(() => {
                      const label = document.querySelector("#activity-label")?.textContent ?? "";
                      if (label !== "Ready") document.querySelector("#start-session")?.click();
                    })()`,
                  )
                  .catch(() => undefined);
                await until("the assistant to yield at takeover", 5_000, async () =>
                  (await snapshot()).activity === "Ready" ? true : undefined,
                ).catch(() => undefined);
              }
              // Brief post-yield observation window: stray post-takeover assistant speech must be
              // captured by the trace (and flagged by `spoke_after_takeover`) before we stop.
              await Bun.sleep(800);
              break;
            }
          }
          await Bun.sleep(250);
        }
      }
      await page
        .evaluate("window.__partnerAudioCleanup?.(); window.__partner?.close()")
        .catch(() => undefined);
      // Let her finish whatever she was saying before hanging up.
      await Bun.sleep(2_000);
    }
    let said: string[] = [];
    let startedAt = Date.now();
    for (const [index, line] of lines.entries()) {
      if (line.afterMs !== undefined) await Bun.sleep(line.afterMs);
      else startedAt = Date.now();
      await speak(line.text, index);
      said.push(line.text);
      // A timed next line is spoken into this turn, so the turn is not over yet.
      if (lines[index + 1]?.afterMs !== undefined) continue;
      const after = await settle(seen.length + 1, selected.turnTimeoutMs, startedAt);
      if (after.farewellEnded && index + 1 < lines.length)
        throw new Error("Call ended before the remaining scripted turns");
      (report.turns as unknown[]).push({
        said: said.join(" / "),
        tookMs: Date.now() - startedAt,
        heard: after.entries.slice(seen.length),
        ...(selected.analysisEvidence && {
          analysisEvidence: await page.evaluate(`window.__analysisEvidence.splice(0)`),
          outputTranscript: outputTranscript(
            await page.evaluate<{ type: string; transcript?: string }[]>(
              `(window.overseerSyntheticMic?.trace ?? []).filter(event => event.at >= ${startedAt})`,
            ),
          ),
        }),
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
    await page
      ?.evaluate("window.__partnerAudioCleanup?.(); window.__partner?.close()")
      .catch(() => undefined);
    const last = await page?.evaluate<Snapshot>(SNAPSHOT).catch(() => undefined);
    report.lastSnapshot = last;
    try {
      if (last && timeline) report.lastSnapshot = { ...last, entries: timeline(last.entries) };
    } catch (unreadable) {
      console.error("The spoken turns are missing from the last snapshot:", unreadable);
    }
    report.voiceEvents ??= await page?.evaluate(TRACE).catch(() => undefined);
    // Hang up anyway, so the daemon can settle the operator thread before it is stopped.
    await page
      ?.evaluate(
        `document.querySelector("#activity-label")?.textContent !== "Ready" && document.querySelector("#start-session")?.textContent?.trim() !== "Start voice" && document.querySelector("#start-session").click()`,
      )
      .catch(() => undefined);
  }
  const seconds = dialedAt ? (Date.now() - dialedAt) / 1_000 : 0;
  const usd = reader ? reader.spent.usd : liveUsd(legs, seconds);
  // Her daemon still runs and spends, so this is settled once it has stopped.
  note?.soFar({ usd, seconds });
  report.voices = {
    line: selected.line,
    sessions: legs,
    seconds: Math.round(seconds),
    usd,
  };
  // A recording that is refused or cannot be read still fails the run, but only once everything the
  // run started has been stopped.
  let unrecorded: { error: unknown } | undefined;
  if (selected.record && page)
    try {
      // The daemon saves one stereo WAV per OpenAI Live session (her on the left, the assistant on
      // the right) a few seconds after each session closes; hot-swapped Analysis Mode calls produce
      // multiple segments, so wait for all expected segments, order them chronologically, and stitch
      // them into one continuous recording.
      const expectedSegments = countExpectedRecordingSegments(report.voiceEvents);
      const listWavs = () =>
        sortRecordingSegmentPaths([...new Bun.Glob("*.wav").scanSync(evidence)]);
      const wavs =
        (await until("the call recording", 90_000, async () => {
          const found = listWavs();
          return found.length >= expectedSegments ? found : undefined;
        }).catch(() => listWavs())) ?? [];
      if (wavs.length > 0) {
        const segmentPaths = wavs.map((file) => join(evidence, file));
        const stereoSegments = await Promise.all(wavs.map((file) => labRead(evidence, file)));
        const stereo = concatStereoWavs(stereoSegments);
        const reportPersona = report.persona as { outputGainDb?: number } | undefined;
        const rightGainDb =
          typeof reportPersona?.outputGainDb === "number" ? reportPersona.outputGainDb : 0;
        const mono = join(aside, "recording-mono.wav");
        const phone = !!selected.partner && selected.partner.audio.profile !== "clean";
        const mixed = mixToMono(stereo, { rightGainDb, phone });
        await writeFile(mono, mixed);
        /** Converts the mix where the daemon cannot write, and puts the result with the evidence. */
        const keepAsM4a = async (name: string) => {
          if (!convertWavToM4a(mono, join(aside, name))) return;
          await labWrite(evidence, name, await readFile(join(aside, name)));
          return join(evidence, name);
        };
        const converted = await keepAsM4a("recording.m4a");
        if (converted) {
          report.recording = converted;
        } else if (segmentPaths.length > 1) {
          await labWrite(evidence, "recording.wav", stereo);
          report.recording = join(evidence, "recording.wav");
        } else {
          report.recording = segmentPaths[0];
        }
        if (segmentPaths.length > 1) report.recordingSegments = segmentPaths;
        if (selected.conversePort !== undefined) {
          await writeFile(mono, trimPauses(mixed, 700));
          const tight = await keepAsM4a("recording-tight.m4a");
          if (tight) report.recordingTight = tight;
        }
        report.recordingAnalysis = analyzeRecording(stereo);
      } else report.recordingError = "No recording arrived within 90 seconds";
    } catch (error) {
      unrecorded = { error };
      report.recordingError = error instanceof Error ? error.message : String(error);
    }
  try {
    const ledger = labDatabase(database);
    report.brain = brainRecord(ledger);
    if (selected.apparitionLab) report.labUsage = labUsage(ledger);
    if (callbackPhone) report.callbackOutcome = callbackEvidence(ledger);
    report.events = ledger
      .query<{ sequence: number; event_type: string; payload: string | null }, []>(
        "SELECT sequence, event_type, json_extract(envelope_json, '$.payload') AS payload FROM session_events WHERE session_id <> 'fixture-owner' ORDER BY created_at, sequence",
      )
      .all()
      .map((row) => ({
        sequence: row.sequence,
        type: row.event_type,
        payload: row.payload ? (JSON.parse(row.payload) as unknown) : null,
      }));
    report.operatorThreads = ledger
      .query<{ thread: string }, []>(
        "SELECT opencode_session_id AS thread FROM operator_thread_bindings WHERE opencode_session_id IS NOT NULL",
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
    try {
      report.callEpisodes = ledger
        .query<
          {
            episode_id: string;
            voice_session_id: string;
            provider_session_id: string;
            started_at: string;
            ended_at: string;
            device_kind: string | null;
            register_arc: string;
            summary: string;
            open_loops_json: string;
            topics_json: string;
            turn_count: number;
            source: string;
          },
          []
        >(
          "SELECT episode_id, voice_session_id, provider_session_id, started_at, ended_at, device_kind, register_arc, summary, open_loops_json, topics_json, turn_count, source FROM call_episode_summaries ORDER BY ended_at DESC",
        )
        .all()
        .map((row) => {
          const item: Record<string, unknown> = {
            episodeId: row.episode_id,
            voiceSessionId: row.voice_session_id,
            providerSessionId: row.provider_session_id,
            startedAt: row.started_at,
            endedAt: row.ended_at,
            registerArc: row.register_arc,
            summary: row.summary,
            openLoops: JSON.parse(row.open_loops_json) as string[],
            topics: JSON.parse(row.topics_json) as string[],
            turnCount: row.turn_count,
            source: row.source,
          };
          if (row.device_kind) item.deviceKind = row.device_kind;
          return item;
        });
    } catch {
      // Older ledgers without call_episode_summaries omit episode diagnostics.
    }
    ledger.close();
  } catch (error) {
    // No ledger means the daemon never got as far as creating it.
    report.ledgerError = error instanceof Error ? error.message : String(error);
  } finally {
    for (const signal of ["SIGINT", "SIGTERM"] as const) process.off(signal, onSignal);
    await page
      ?.evaluate("window.__partnerAudioCleanup?.(); window.__partner?.close()")
      .catch(() => undefined);
    page?.close();
    await stopChildren();
    await rehearsal?.close();
    stopGuard?.();
    try {
      // Only now does nothing of the call spend any more. Without her ledger it keeps what it held.
      await reader?.idle();
      if (children.length) {
        using ledger = labDatabase(database);
        extras.addLedger(ledger);
      }
      const voices = reader ? reader.spent.usd : usd;
      note?.settle({ usd: voices, seconds, ...extras.spent });
      // The clips are in the spending record already, under a note of their own.
      extras.addUsd(lineClips?.usd ?? 0);
      Object.assign(report.voices as object, { usd: voices, ...extras.spent });
    } catch (error) {
      report.ledgerError ??= error instanceof Error ? error.message : String(error);
    }
    if (!failure && selected.record && selected.sessionChannel !== "phone_call") {
      const checkpoint = await readSelftestCheckpoint(scratch, selected.forkFrom).catch(
        () => undefined,
      );
      if (checkpoint) Object.assign(report, checkpoint);
      else {
        const message = `No finalized ${selected.forkFrom ? "fork" : "fresh"} owner checkpoint confirmed`;
        if (selected.forkFrom) {
          failure = new Error(message);
          report.error = message;
        } else report.checkpointError = message;
      }
    }
    if (selected.brainEvidence) {
      try {
        const kept = redactSecretFromReport(
          await readBrainEvidence(scratch, database),
          selected.ownerPassphrase,
        );
        await writeFile(join(evidence, "brain-evidence.json"), JSON.stringify(kept, null, 2), {
          mode: 0o600,
        });
      } catch (error) {
        report.brainEvidenceError = error instanceof Error ? error.message : String(error);
      }
    }
    if (selected.callDirection === "outbound" && resolvedOutboundBrief) {
      // What the daemon asked the provider for on this call and what the provider named, as it
      // recorded them. The environment names only the owner's own Brain.
      try {
        const callLedger = new Database(database, { readonly: true });
        try {
          report.businessCalls = businessCallRecords(callLedger);
        } finally {
          callLedger.close();
        }
      } catch (error) {
        report.businessCallsError = error instanceof Error ? error.message : String(error);
      }
    }
    if (options?.webEvidence && options.isolatedHome) {
      const events = [];
      for await (const path of new Bun.Glob("diagnostics/diagnostics-*.jsonl").scan(scratch)) {
        for (const line of (await readFile(join(scratch, path), "utf8")).split("\n")) {
          if (!line) continue;
          try {
            const event = JSON.parse(line);
            if (
              event.type === "turn" ||
              (event.type === "tool" &&
                ["public_web_search", "public_web_fetch"].includes(event.name))
            )
              events.push(event);
            if (event.type === "error" && event.source === "live")
              events.push({ seq: event.seq, type: "live.error" });
            if (event.type === "model.start")
              events.push({
                seq: event.seq,
                type: event.type,
                model: event.model,
                task: event.task,
              });
          } catch {
            continue;
          }
        }
      }
      report.webEvidence = events.toSorted((a, b) => a.seq - b.seq);
      // What the call was asked to run on, so a later rescore holds it to the same model.
      report.brainModel = process.env.OVERSEER_BRAIN_MODEL;
      try {
        const usageLedger = new Database(database, { readonly: true });
        try {
          const usage = new UsageStore(usageLedger);
          const sessions = new Set<string>(
            events.filter((e) => e.type === "turn" && e.session).map((e) => e.session),
          );
          report.isolatedUsage = {
            partnerIncluded: false,
            calls: [...sessions].map((id) => usage.callRollup(id)),
          };
        } finally {
          usageLedger.close();
        }
      } catch (error) {
        report.isolatedUsage = {
          partnerIncluded: false,
          error: error instanceof Error ? error.message : String(error),
          calls: [],
        };
      }
    }
    if (harnessTelemetry) await harnessTelemetry.flush().catch(() => undefined);
    if (phoneToolsLogPath) {
      report.phoneTools = await readPhoneToolsTelemetrySummary(phoneToolsLogPath);
    }
    await removeFolders();
    report.finishedAt = new Date().toISOString();
    const safeReport = redactSecretFromReport(report, selected.ownerPassphrase);
    Object.assign(report, safeReport);
    await writeFile(join(evidence, "report.json"), `${JSON.stringify(safeReport, null, 2)}\n`);
    // The report is written from what this side had read, which the daemon's folders are not.
    await blankSignIns(evidence);
  }
  if (unrecorded) throw unrecorded.error;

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
  if (report.providerSessionId)
    console.log(`Provider session (${report.callMode}): ${report.providerSessionId}`);
  const { openaiUsd, otherUsd } = extras.spent;
  console.log(
    `${selected.line}: ${Math.round(seconds)} s, $${usd.toFixed(3)} for the voices, $${(openaiUsd + otherUsd).toFixed(3)} for everything else`,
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
