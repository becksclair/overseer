import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  appendNowFollowupToolName,
  configureNowFollowupWrite,
  NOW_FOLLOWUP_NOTE_PATH,
} from "../apps/control/src/now-followup-tool.ts";
import { Ledger } from "../apps/control/src/ledger.ts";
import { paCalendarCreateEventToolName } from "../apps/control/src/phone-calendar-tools.ts";
import { PhoneLinePassphraseStore } from "../apps/control/src/phone-line-passphrase.ts";
import {
  createFixtureLookupRunner,
  createFixtureLookupSources,
  createFixturePhoneCalendarBinding,
  createFixturePublicWebVerifyBinding,
  createPhoneToolsTelemetryWriter,
  loadPhoneToolsFixture,
  observePhoneToolBinding,
  readPhoneToolsTelemetrySummary,
  type PhoneToolsFixture,
} from "../apps/control/src/phone-selftest-fixture.ts";
import { migrateUsageLedger, UsageStore } from "../apps/control/src/usage-store.ts";
import {
  analyzeRecording,
  buildPartnerOfferExpression,
  concatStereoWavs,
  countAssistantTurnsFromTrace,
  countExpectedRecordingSegments,
  createTimeline,
  DEFAULT_PARTNER_VOICES,
  dtmfPartnerBridgeCue,
  FEMALE_PARTNER_VOICES,
  fromLocalDriver,
  holdResumeCue,
  brainRecord,
  loadSelftestBrainEnv,
  mixToMono,
  parseDtmfDigitsFromTelemetry,
  PARTNER_AUDIO_PROFILES,
  modelBrainEffort,
  paidExtras,
  parsePhoneHolds,
  parseVoiceSelftestOptions,
  phoneTurn,
  wordsThatCameThrough,
  copySignIns,
  readBrainEvidence,
  partnerDelegationAnswer,
  partnerSessionPayload,
  partnerSilentSince,
  placeCall,
  pocketVoice,
  readSelftestCheckpoint,
  redactSecretFromReport,
  selftestCallEnv,
  selftestEnvironment,
  resolveOutboundBrief,
  resolvePartnerAudioConfig,
  resolvePartnerVoice,
  sortRecordingSegmentPaths,
  trimPauses,
  type PartnerAudioProfile,
} from "./voice-selftest.ts";

/** A stereo 24 kHz WAV with a tone on each channel during the given spans. */
function recording(
  durationMs: number,
  left: Array<[number, number]>,
  right: Array<[number, number]>,
) {
  const rate = 24_000;
  const samples = (durationMs * rate) / 1_000;
  const bytes = new Uint8Array(44 + samples * 4);
  const view = new DataView(bytes.buffer);
  bytes.set(new TextEncoder().encode("RIFF"), 0);
  view.setUint32(4, 36 + samples * 4, true);
  bytes.set(new TextEncoder().encode("WAVEfmt "), 8);
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 2, true);
  view.setUint32(24, rate, true);
  view.setUint32(28, rate * 4, true);
  view.setUint16(32, 4, true);
  view.setUint16(34, 16, true);
  bytes.set(new TextEncoder().encode("data"), 36);
  view.setUint32(40, samples * 4, true);
  for (const [channel, spans] of [left, right].entries())
    for (const [startMs, endMs] of spans)
      for (let sample = (startMs * rate) / 1_000; sample < (endMs * rate) / 1_000; sample += 1)
        view.setInt16(44 + (sample * 2 + channel) * 2, sample % 2 ? 8_000 : -8_000, true);
  return bytes;
}

test("measures when each side spoke and how soon the assistant answered", () => {
  const analysis = analyzeRecording(
    recording(
      6_000,
      [
        [1_000, 2_000],
        [4_000, 4_500],
      ],
      [
        [200, 600],
        [2_700, 3_200],
        [3_400, 3_900],
      ],
    ),
  );
  expect(analysis.durationMs).toBe(6_000);
  expect(analysis.user).toEqual([
    { startMs: 1_000, endMs: 2_000 },
    { startMs: 4_000, endMs: 4_500 },
  ]);
  // A 200 ms pause joins two stretches of speech; a longer one separates them.
  expect(analysis.assistant).toEqual([
    { startMs: 200, endMs: 600 },
    { startMs: 2_700, endMs: 3_900 },
  ]);
  // Nothing follows the second user utterance, so only the first gets a response delay.
  expect(analysis.responseDelaysMs).toEqual([700]);
});

test("phone playback keeps a quieter assistant level with the venue across pauses", () => {
  const wav = recording(3000, [], []);
  const view = new DataView(wav.buffer);
  for (let i = 0; i < 24000; i++) {
    const x = 8000 * Math.sin((2 * Math.PI * 1000 * i) / 24000);
    view.setInt16(44 + 4 * i, x, true);
    view.setInt16(46 + 4 * (48000 + i), x / 3, true);
  }
  const samples = new Int16Array(mixToMono(wav, { phone: true, rightGainDb: 5.5 }).buffer, 44);
  const energy = (start: number) =>
    samples.slice(start, start + 24000).reduce((sum, x) => sum + x * x, 0);
  expect(energy(24000)).toBe(0);
  expect(Math.abs(10 * Math.log10(energy(0) / energy(48000)))).toBeLessThan(0.5);
});

test("phone recordings narrow the assistant channel and leave the already processed venue intact", () => {
  const sampleRate = 24_000;
  function rms(hz: number, side: number) {
    const wav = recording(1000, [], []);
    const view = new DataView(wav.buffer, wav.byteOffset, wav.byteLength);
    for (let i = 0; i < sampleRate; i++)
      view.setInt16(
        44 + 4 * i + 2 * side,
        8000 * Math.sin((2 * Math.PI * hz * i) / sampleRate),
        true,
      );
    const mono = mixToMono(wav, { phone: true });
    const samples = new Int16Array(mono.buffer, 44);
    return Math.sqrt(samples.reduce((sum, x) => sum + x * x, 0) / samples.length);
  }
  const speech = rms(1000, 1);
  expect(speech).toBeGreaterThan(4000);
  expect(rms(6500, 1)).toBeLessThan(speech / 10);
  expect(rms(80, 1)).toBeLessThan(speech / 10);
  expect(rms(6500, 0)).toBeGreaterThan(5000);
});

test("mixes both voices into one channel and applies optional assistant output gain", () => {
  const stereo = recording(2_000, [[0, 400]], [[1_200, 2_000]]);
  const mono = mixToMono(stereo);
  // One channel now carries both spans, so the analysis hears speech in each.
  expect(analyzeRecording(mono).user).toEqual([
    { startMs: 0, endMs: 400 },
    { startMs: 1_200, endMs: 2_000 },
  ]);
  const boosted = mixToMono(stereo, { rightGainDb: 5.5 });
  const viewPlain = new DataView(mono.buffer, mono.byteOffset, mono.byteLength);
  const viewBoosted = new DataView(boosted.buffer, boosted.byteOffset, boosted.byteLength);
  // Channel 0 (user) at 100 ms stays unchanged; channel 1 (assistant) at 1500 ms is boosted ~+5.5 dB.
  const userIdx = 44 + 2_401 * 2;
  const assistantIdx = 44 + 36_001 * 2;
  expect(Math.abs(viewBoosted.getInt16(userIdx, true))).toBe(
    Math.abs(viewPlain.getInt16(userIdx, true)),
  );
  expect(Math.abs(viewBoosted.getInt16(assistantIdx, true))).toBeGreaterThan(
    Math.abs(viewPlain.getInt16(assistantIdx, true)) * 1.7,
  );
});

const speechMs = (wav: Uint8Array) =>
  analyzeRecording(wav).user.reduce((total, span) => total + span.endMs - span.startMs, 0);

test("cuts long pauses short and leaves speech and short pauses alone", () => {
  // Speech, a 300 ms pause, speech, a 3 s pause, speech.
  const mono = mixToMono(
    recording(
      6_000,
      [
        [0, 1_000],
        [5_000, 6_000],
      ],
      [[1_300, 2_000]],
    ),
  );
  const tight = trimPauses(mono, 700);
  // 3 s of silence became 700 ms; everything else is still there.
  expect((tight.byteLength - 44) / 48).toBe(6_000 - 3_000 + 700);
  expect(speechMs(tight)).toBe(speechMs(mono));
  expect(new DataView(tight.buffer).getUint32(40, true)).toBe(tight.byteLength - 44);
});

test("sorts and concatenates multi-segment hot-swapped stereo WAV recordings chronologically", () => {
  expect(
    sortRecordingSegmentPaths([
      "desktop-abc-1797581887336.wav",
      "b-unnumbered.wav",
      "desktop-abc-1797581827066.wav",
      "a-unnumbered.wav",
      "desktop-abc-1797581865644.wav",
    ]),
  ).toEqual([
    "desktop-abc-1797581827066.wav",
    "desktop-abc-1797581865644.wav",
    "desktop-abc-1797581887336.wav",
    "a-unnumbered.wav",
    "b-unnumbered.wav",
  ]);
  expect(
    countExpectedRecordingSegments([
      { type: "session.started" },
      { type: "session.output_transcript.delta" },
      { type: "session.started" },
      { type: "session.started" },
    ]),
  ).toBe(3);
  expect(countExpectedRecordingSegments([])).toBe(1);

  const seg1 = recording(1_000, [[100, 400]], [[500, 800]]);
  const seg2 = recording(1_500, [[200, 600]], [[900, 1_300]]);
  const stitched = concatStereoWavs([seg1, seg2], 240);
  const analysis = analyzeRecording(stitched);
  expect(analysis.durationMs).toBe(2_740);
  expect(analysis.user).toEqual([
    { startMs: 100, endMs: 400 },
    { startMs: 1_440, endMs: 1_840 },
  ]);
  expect(analysis.assistant).toEqual([
    { startMs: 500, endMs: 800 },
    { startMs: 2_140, endMs: 2_540 },
  ]);
});

const request = (headers: Record<string, string>) =>
  new Request("http://127.0.0.1:8799/say", { method: "POST", headers });

test("rejects an unsupported --partner-lang before starting a run", async () => {
  await expect(placeCall(["--converse", "1", "--partner-lang", "fr-FR"])).rejects.toThrow(
    'Unsupported --partner-lang "fr-FR". Expected one of: en, es-ES',
  );
});

test("the conversation endpoint only answers a local driver", () => {
  expect(fromLocalDriver(request({ host: "127.0.0.1:8799" }), 8799)).toBeTrue();
  // A web page: its POST carries an Origin, even a "null" one.
  for (const origin of ["https://example.com", "null", "http://127.0.0.1:8799"])
    expect(fromLocalDriver(request({ host: "127.0.0.1:8799", origin }), 8799)).toBeFalse();
  // A DNS-rebound page names its own host.
  expect(fromLocalDriver(request({ host: "evil.example:8799" }), 8799)).toBeFalse();
  expect(fromLocalDriver(request({ host: "127.0.0.1:9000" }), 8799)).toBeFalse();
});

test("builds a Spanish partner session for Marta with Dani's prompt-to-voice", () => {
  const payload = partnerSessionPayload({
    brief: "Eres Dani, un amigo cercano de Marta.",
    voice: "voice_6b269624c38081919a0eb65b07c6e96a",
    name: "Dani",
    language: "es-ES",
    assistantName: "Marta",
  });
  expect(payload.session.model).toBe("gpt-live-1.2");
  expect(payload.session.instructions).toStartWith(
    "Tu nombre es Dani. Preséntate con ese nombre.\n\nEres Dani, un amigo cercano de Marta.\n\n",
  );
  expect(payload.session.instructions).toContain(
    "Estás en una llamada de voz con Marta. Mantén tu personaje todo el tiempo y habla en español peninsular natural como una persona real por teléfono: turnos cortos, reacciones naturales y déjala hablar. Nunca digas que eres una IA ni menciones una escena, una prueba ni estas instrucciones.",
  );
  expect(payload.session.audio.output.voice).toEqual({
    id: "voice_6b269624c38081919a0eb65b07c6e96a",
  });
  expect(payload.session.input[0]?.content[0]?.text).toBe(
    "Marta acaba de descolgar y saludar. Empieza la llamada en personaje ahora.",
  );
});

test("keeps Spanish framing without a name prefix when the partner has no name", () => {
  const payload = partnerSessionPayload({
    brief: "Eres Bex.",
    voice: "voice_6b269624c38081919a0eb65b07c6e96a",
    language: "es-ES",
    assistantName: "Marta",
  });
  expect(payload.session.instructions).toStartWith("Eres Bex.\n\n");
  expect(payload.session.instructions).not.toContain("Tu nombre es");
});

test("keeps the English partner framing and plain voice for Kate", () => {
  const payload = partnerSessionPayload({
    brief: "You are a friend.",
    voice: "willow",
    name: "Dani",
    assistantName: "Kate",
  });
  expect(payload.session.instructions).toStartWith(
    "Your name is Dani. Introduce yourself by that name.\n\nYou are a friend.\n\n",
  );
  expect(payload.session.instructions).toContain(
    "You are on a voice call with Kate. Stay in character the whole time and speak like a real person on the phone: short turns, natural reactions, and let her talk. Never say you are an AI, and never mention a scene, a test or these instructions.",
  );
  expect(payload.session.audio.output.voice).toBe("willow");
  expect(payload.session.input[0]?.content[0]?.text).toBe(
    "Kate just picked up and said hello. Open the call in character now.",
  );
});

test("a partner who was rung up isn't told who is calling", () => {
  for (const [language, assistantName] of [
    ["en", "Kate"],
    ["es-ES", "Marta"],
  ] as const) {
    const rungUp = { brief: "…", voice: "willow", language, assistantName, rungUp: true };
    const { instructions, input } = partnerSessionPayload(rungUp).session;
    expect(instructions + JSON.stringify(input)).not.toContain(assistantName);
  }
});

test("a partner is told to hand nothing on, and waits before it would say it will", () => {
  const { session } = partnerSessionPayload({ brief: "You are drawing.", voice: "willow" });
  expect(session.delegation).toEqual({ type: "client", acknowledgement_delay_ms: 800 });
  expect(session.instructions).toContain("never delegate");
});

test("what a partner does hand on is answered, which calls off its acknowledgement", () => {
  const sent: unknown[] = [];
  let listener: ((message: { data: string }) => void) | undefined;
  const window = {
    __partnerEvents: {
      addEventListener: (_type: string, added: NonNullable<typeof listener>) =>
        void (listener = added),
      send: (data: string) => void sent.push(JSON.parse(data)),
    },
  };
  new Function("window", `return ${partnerDelegationAnswer("Nobody to hand it to.")}`)(window);
  listener!({ data: JSON.stringify({ type: "session.output_transcript.delta", delta: "Hi" }) });
  listener!({
    data: JSON.stringify({ type: "session.delegation.created", delegation: { id: "item_1" } }),
  });
  expect(sent).toEqual([
    {
      type: "session.thinking.append",
      event_id: "partner_unheard_item_1",
      delegation_id: "item_1",
      content: "Nobody to hand it to.",
    },
  ]);
});

test("defaults Spanish partner voice to Dani Valencia Vivo and English to willow", () => {
  expect(DEFAULT_PARTNER_VOICES.en).toBe("willow");
  expect(DEFAULT_PARTNER_VOICES["es-ES"]).toBe("voice_6b269624c38081919a0eb65b07c6e96a");
});

test("exposes a dedicated Spanish female partner voice distinct from Dani and Marta", () => {
  expect(FEMALE_PARTNER_VOICES.en).toBe("willow");
  expect(FEMALE_PARTNER_VOICES["es-ES"]).toBe("voice_6b2495e7072081918a470e776700814c");
  expect(FEMALE_PARTNER_VOICES["es-ES"]).not.toBe(DEFAULT_PARTNER_VOICES["es-ES"]);
  expect(FEMALE_PARTNER_VOICES["es-ES"]).not.toBe("senda");
  expect(FEMALE_PARTNER_VOICES["es-ES"]).not.toBe("voice_6b2692dbdc8c8191b159fadfaa537ca6");
  expect(FEMALE_PARTNER_VOICES["es-ES"]).not.toBe("voice_6b267cbb89148191be1c6856d634b638");
  expect(FEMALE_PARTNER_VOICES["es-ES"]).not.toBe("voice_6b249545b0e881918315b31f2c7ba90b");

  expect(resolvePartnerVoice(undefined, "en")).toBe("willow");
  expect(resolvePartnerVoice(undefined, "es-ES")).toBe(DEFAULT_PARTNER_VOICES["es-ES"]);
  expect(resolvePartnerVoice("female", "en")).toBe("willow");
  expect(resolvePartnerVoice("female", "es-ES")).toBe(FEMALE_PARTNER_VOICES["es-ES"]);
  expect(resolvePartnerVoice("elena-madrid", "es-ES")).toBe(
    "voice_6b267cbb89148191be1c6856d634b638",
  );
  expect(resolvePartnerVoice("dani-valencia-vivo", "es-ES")).toBe(DEFAULT_PARTNER_VOICES["es-ES"]);
  expect(resolvePartnerVoice("dani-valencia", "es-ES")).toBe(DEFAULT_PARTNER_VOICES["es-ES"]);
  expect(resolvePartnerVoice("dani-madrid", "es-ES")).toBe(
    "voice_6b2495426be88191a1cf6dbaf784c283",
  );
  expect(resolvePartnerVoice("dani-madrid", "es-ES")).not.toBe(DEFAULT_PARTNER_VOICES["es-ES"]);
  expect(resolvePartnerVoice("vesper", "es-ES")).toBe("vesper");
  expect(resolvePartnerVoice("voice_custom_123", "es-ES")).toBe("voice_custom_123");

  const bexPayload = partnerSessionPayload({
    brief: "Eres Bex llamando a Marta.",
    voice: "female",
    language: "es-ES",
    assistantName: "Marta",
  });
  expect(bexPayload.session.audio.output.voice).toEqual({
    id: "voice_6b2495e7072081918a470e776700814c",
  });
  expect(bexPayload.session.instructions).toStartWith("Eres Bex llamando a Marta.\n\n");
  expect(bexPayload.session.instructions).not.toContain("Tu nombre es");
});

test("male and female name the pocket-tts voices configured for them", () => {
  const env = { TTS_VOICE_MALE: "charles", TTS_VOICE_FEMALE: "mary", POCKET_TTS_API_KEY: "key" };
  expect(pocketVoice("male", env)).toBe("charles");
  expect(pocketVoice("female", env)).toBe("mary");
  expect(pocketVoice("pocket:alba", env)).toBe("alba");
  expect(pocketVoice("Samantha", env)).toBeUndefined();
  expect(pocketVoice(undefined, env)).toBeUndefined();
  expect(() => pocketVoice("male", { POCKET_TTS_API_KEY: "key" })).toThrow("TTS_VOICE_MALE");
  expect(() => pocketVoice("female", { TTS_VOICE_FEMALE: "mary" })).toThrow("POCKET_TTS_API_KEY");
});

test("parseVoiceSelftestOptions preserves backward compatibility for --say, --converse, and --partner", () => {
  const scripted = parseVoiceSelftestOptions([
    "--say",
    "Hello",
    "--say",
    "Again",
    "--voice",
    "Samantha",
    "--turn-timeout-s",
    "30",
    "--quiet-ms",
    "2500",
  ]);
  expect(scripted.says).toEqual(["Hello", "Again"]);
  expect(scripted.voice).toBe("Samantha");
  expect(scripted.turnTimeoutMs).toBe(30_000);
  expect(scripted.quietMs).toBe(2_500);
  expect(scripted.conversePort).toBeUndefined();
  expect(scripted.partner).toBeUndefined();
  expect(scripted.sessionChannel).toBeUndefined();
  expect(scripted.callerNumber).toBeUndefined();
  expect(scripted.callDirection).toBeUndefined();
  expect(scripted.ownerPassphrase).toBeUndefined();
  expect(scripted.ownerBypass).toBe(false);
  expect(scripted.outboundBrief).toBeUndefined();
  expect(scripted.fixtureVault).toBeUndefined();
  expect(scripted.fixturePhoneTools).toBeUndefined();
  expect(scripted.build).toBe(true);
  expect(scripted.record).toBe(true);

  const converse = parseVoiceSelftestOptions([
    "--converse",
    "8765",
    "--reply-quiet-ms",
    "900",
    "--no-build",
    "--no-record",
  ]);
  expect(converse.says).toEqual([]);
  expect(converse.conversePort).toBe(8765);
  expect(converse.replyQuietMs).toBe(900);
  expect(converse.partner).toBeUndefined();
  expect(converse.build).toBe(false);
  expect(converse.record).toBe(false);

  const partner = parseVoiceSelftestOptions([
    "--partner",
    "scene.md",
    "--partner-voice",
    "willow",
    "--partner-name",
    "Dani",
    "--partner-s",
    "45",
    "--partner-lang",
    "es-ES",
  ]);
  expect(partner.says).toEqual([]);
  expect(partner.conversePort).toBeUndefined();
  expect(partner.partner).toEqual({
    scene: "scene.md",
    voice: "willow",
    name: "Dani",
    seconds: 45,
    audio: { profile: "clean", noiseLevel: 0, glitchRate: 0, seed: 1337 },
  });
  expect(partner.partnerLang).toBe("es-ES");
});

test("--fork-from accepts one bare provider session ID, never a URL or another flag", () => {
  const scripted = ["--say", "Hello"];
  const parse = (...args: string[]) => parseVoiceSelftestOptions([...scripted, ...args]);
  expect(parse().forkFrom).toBeUndefined();
  const id = "s-A_9".padEnd(256, "z");
  expect(parse("--fork-from", id, "--session-channel", "standard").forkFrom).toBe(id);
  for (const value of [
    "",
    " a",
    "a\n",
    "a/b",
    "a?token=secret",
    "https://example.test",
    id + "x",
    "--no-record",
  ]) {
    expect(() => parse("--fork-from", value)).toThrow(
      "--fork-from requires a single provider session ID, not a URL",
    );
  }
  expect(() => parse("--fork-from")).toThrow("--fork-from");
  expect(() => parse("--fork-from=s1")).toThrow("--fork-from");
  expect(() => parse("--fork-from", "s1", "--fork-from", "s2")).toThrow("--fork-from");
});

test("forking rejects recording opt-out and phone controls even without phone_call", () => {
  for (const args of [
    ["--no-record"],
    ["--session-channel", "phone_call"],
    ["--caller-number", "+34600000101"],
    ["--call-direction", "inbound"],
    ["--owner-passphrase", "demo"],
    ["--owner-number"],
    ["--owner-bypass"],
    ["--outbound-brief", "demo"],
    ["--fixture-phone-tools", "fixture.json"],
    ["--takeover-after-assistant-turns", "2"],
    ["--dtmf-partner-bridge"],
    ["--hold-resume-after-ms", "1500"],
  ]) {
    expect(() =>
      parseVoiceSelftestOptions(["--partner", "scene.md", ...args, "--fork-from", "s1"]),
    ).toThrow("--fork-from");
  }
});

test("only an explicit fork sets the daemon checkpoint", () => {
  const inherited = selftestEnvironment({
    OVERSEER_SELFTEST_FORK_FROM: "ambient",
    OVERSEER_RECORD_CALLS_DIR: "/wrong",
    OVERSEER_SELFTEST_PHONE_TOOLS_FIXTURE: "fixture.json",
    OVERSEER_SELFTEST_SESSION_CHANNEL: "phone_call",
    OVERSEER_VOICE_SELFTEST_ALLOW_PHONE_RECORDING: "1",
    OVERSEER_VOICE_SELFTEST_ALLOW_ANALYSIS_RECORDING: "1",
    OVERSEER_DESKTOP_INSTANCE: "unrelated",
    OVERSEER_OPERATOR_DRIVER: "t3",
    OVERSEER_BACKGROUND_INSTANCE: "codexo",
    OVERSEER_WHATSAPP_UNREAD: "1",
  });
  expect(inherited).toEqual({
    OVERSEER_FIREWORKS_SERVICE_TIER: "priority",
    OVERSEER_WHATSAPP_UNREAD: "0",
    OVERSEER_WEATHER_SUMMARY: "0",
  });
  expect(selftestEnvironment({ OVERSEER_FIREWORKS_SERVICE_TIER: "ultrafast" })).toMatchObject({
    OVERSEER_FIREWORKS_SERVICE_TIER: "ultrafast",
  });
  const env = (...args: string[]): NodeJS.ProcessEnv => ({
    ...inherited,
    ...selftestCallEnv(parseVoiceSelftestOptions(["--converse", "8799", ...args]), "/evidence"),
  });
  expect(env("--no-record")).toEqual(inherited);
  expect(env()).toEqual({
    ...inherited,
    OVERSEER_VOICE_SELFTEST_ALLOW_ANALYSIS_RECORDING: "1",
    OVERSEER_RECORD_CALLS_DIR: "/evidence",
    OVERSEER_DIAGNOSTICS: "1",
  });
  expect(env("--fork-from", "sess_A-1")).toEqual({
    ...inherited,
    OVERSEER_SELFTEST_FORK_FROM: "sess_A-1",
    OVERSEER_VOICE_SELFTEST_ALLOW_ANALYSIS_RECORDING: "1",
    OVERSEER_RECORD_CALLS_DIR: "/evidence",
    OVERSEER_DIAGNOSTICS: "1",
  });
});

test("only finalized owner checkpoints survive mixed Analysis, failed and unfinished legs", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "selftest-checkpoint-"));
  try {
    const dir = join(scratch, "diagnostics");
    await mkdir(dir);
    const log = join(dir, "diagnostics-1.jsonl");
    await writeFile(
      log,
      [
        { type: "call.ready", providerSessionId: "fresh" },
        { type: "call.checkpoint", callMode: "fresh", providerSessionId: "fresh" },
        { type: "call.ready", providerSessionId: "failed" },
        { type: "call.failed" },
        { type: "call.forked", providerSessionId: "unfinished" },
        { type: "call.ready", providerSessionId: "unfinished" },
        { type: "call.ready", providerSessionId: "private", analysisSwap: "enter" },
        { type: "call.ready", providerSessionId: "handoff", analysisSwap: "exit" },
        { type: "call.checkpoint", callMode: "fork", providerSessionId: "parent" },
        {
          type: "call.checkpoint",
          callMode: "fork",
          providerSessionId: "https://example.test?secret",
        },
        { type: "note", text: "call.checkpoint", callMode: "fork", providerSessionId: "other" },
      ]
        .map((event, seq) => JSON.stringify({ ...event, seq }))
        .concat(['{"type":"call.checkpoint"'])
        .join("\n"),
    );
    expect(await readSelftestCheckpoint(scratch)).toEqual({
      callMode: "fresh",
      providerSessionId: "fresh",
    });
    expect(await readSelftestCheckpoint(scratch, "parent")).toBeUndefined();
    await writeFile(
      join(dir, "diagnostics-2.jsonl"),
      JSON.stringify({
        type: "call.checkpoint",
        callMode: "fork",
        providerSessionId: "child",
        seq: 12,
        token: "private",
      }),
    );
    expect((await readSelftestCheckpoint(scratch))?.providerSessionId).toBe("fresh");
    expect(await readSelftestCheckpoint(scratch, "parent")).toEqual({
      callMode: "fork",
      providerSessionId: "child",
    });
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
});

test("parseVoiceSelftestOptions parses and validates --speech-eagerness", () => {
  expect(parseVoiceSelftestOptions(["--say", "Hello"]).speechEagerness).toBeUndefined();
  for (const value of ["low", "medium", "high"] as const)
    expect(
      parseVoiceSelftestOptions(["--say", "Hello", "--speech-eagerness", value]).speechEagerness,
    ).toBe(value);
  expect(() =>
    parseVoiceSelftestOptions(["--say", "Hello", "--speech-eagerness", "extreme"]),
  ).toThrow('Unsupported --speech-eagerness "extreme". Expected one of: low, medium, high');
});

test("parseVoiceSelftestOptions parses and validates --brain-effort", () => {
  expect(parseVoiceSelftestOptions(["--say", "Hello"]).brainEffort).toBeUndefined();
  expect(parseVoiceSelftestOptions(["--say", "Hello", "--brain-effort", "high"]).brainEffort).toBe(
    "high",
  );
  expect(() => parseVoiceSelftestOptions(["--say", "Hello", "--brain-effort", "extreme"])).toThrow(
    'Unsupported --brain-effort "extreme"',
  );
});

const storedEffort = (value: string) => [{ id: "reasoningEffort", value }];

test("modelBrainEffort refuses an effort the model lacks and reports the one it will use", () => {
  const brain = {
    provider: "fireworks",
    provider_label: "Fireworks",
    model: "synthetic",
    model_label: "Synthetic model",
    effort: { id: "reasoningEffort", values: ["low", "high"], default: "high" },
  };
  expect(modelBrainEffort("low", storedEffort("high"), brain)).toBe("low");
  expect(modelBrainEffort(undefined, storedEffort("low"), brain)).toBe("low");
  // The daemon falls back to the model's default, so that is what the run used.
  expect(modelBrainEffort(undefined, storedEffort("medium"), brain)).toBe("high");
  expect(() => modelBrainEffort("medium", storedEffort("low"), brain)).toThrow(
    'Synthetic model does not take --brain-effort "medium". It takes: low, high',
  );
  expect(() => modelBrainEffort("low", storedEffort("low"), undefined)).toThrow("does not take");
});

test("parseVoiceSelftestOptions parses partner audio impairment flags", () => {
  const defaults = parseVoiceSelftestOptions(["--partner", "scene.md"]);
  expect(defaults.partner?.audio).toEqual({
    profile: "clean",
    noiseLevel: 0,
    glitchRate: 0,
    seed: 1337,
  });

  const configured = parseVoiceSelftestOptions([
    "--partner",
    "scene.md",
    "--partner-audio-profile",
    "restaurant",
    "--partner-noise-level",
    "0.7",
    "--partner-glitch-rate",
    "0.25",
    "--partner-audio-seed",
    "4242",
  ]);
  expect(configured.partner?.audio).toEqual({
    profile: "restaurant",
    noiseLevel: 0.7,
    glitchRate: 0.25,
    seed: 4242,
  });

  const profileDefault = parseVoiceSelftestOptions([
    "--partner",
    "scene.md",
    "--partner-audio-profile",
    "street",
  ]);
  expect(profileDefault.partner?.audio.profile).toBe("street");
  expect(profileDefault.partner?.audio.noiseLevel).toBe(
    resolvePartnerAudioConfig({ profile: "street" }).noiseLevel,
  );
  expect(profileDefault.partner?.audio.glitchRate).toBe(
    resolvePartnerAudioConfig({ profile: "street" }).glitchRate,
  );
  expect(profileDefault.partner?.audio.seed).toBe(1337);

  expect(() =>
    parseVoiceSelftestOptions(["--partner", "scene.md", "--partner-audio-profile", "karaoke"]),
  ).toThrow('Unsupported --partner-audio-profile "karaoke"');
  for (const bad of ["-0.1", "1.1", "abc", "NaN", ""]) {
    expect(() =>
      parseVoiceSelftestOptions(["--partner", "scene.md", "--partner-glitch-rate", bad]),
    ).toThrow("--partner-glitch-rate needs a number between 0 and 1");
    expect(() =>
      parseVoiceSelftestOptions(["--partner", "scene.md", "--partner-noise-level", bad]),
    ).toThrow("--partner-noise-level needs a number between 0 and 1");
  }
  for (const bad of ["-1", "1.5", "abc", "NaN", ""]) {
    expect(() =>
      parseVoiceSelftestOptions(["--partner", "scene.md", "--partner-audio-seed", bad]),
    ).toThrow("--partner-audio-seed needs a non-negative integer");
  }
});

test("resolvePartnerAudioConfig returns tuned defaults for every profile and merges overrides", () => {
  expect(PARTNER_AUDIO_PROFILES).toEqual([
    "clean",
    "restaurant",
    "workshop",
    "street",
    "callcenter",
    "kitchen",
    "commute",
  ]);
  expect(resolvePartnerAudioConfig()).toEqual({
    profile: "clean",
    noiseLevel: 0,
    glitchRate: 0,
    seed: 1337,
  });
  expect(resolvePartnerAudioConfig({ profile: "clean" }).noiseLevel).toBe(0);
  expect(resolvePartnerAudioConfig({ profile: "clean" }).glitchRate).toBe(0);
  for (const profile of PARTNER_AUDIO_PROFILES.filter(
    (name): name is Exclude<PartnerAudioProfile, "clean"> => name !== "clean",
  )) {
    const resolved = resolvePartnerAudioConfig({ profile });
    expect(resolved.profile).toBe(profile);
    expect(resolved.noiseLevel).toBeGreaterThanOrEqual(0.7);
    expect(resolved.noiseLevel).toBeLessThanOrEqual(0.95);
    expect(resolved.glitchRate).toBeGreaterThanOrEqual(0.4);
    expect(resolved.glitchRate).toBeLessThanOrEqual(0.7);
    expect(resolved.seed).toBe(1337);
  }
  expect(
    resolvePartnerAudioConfig({
      profile: "kitchen",
      noiseLevel: 0.3,
      glitchRate: 0.8,
      seed: 99,
    }),
  ).toEqual({ profile: "kitchen", noiseLevel: 0.3, glitchRate: 0.8, seed: 99 });
  const kitchen = resolvePartnerAudioConfig({ profile: "kitchen" });
  expect(resolvePartnerAudioConfig({ profile: "kitchen", noiseLevel: 0.3, seed: 99 })).toEqual({
    profile: "kitchen",
    noiseLevel: 0.3,
    glitchRate: kitchen.glitchRate,
    seed: 99,
  });
});

test("buildPartnerOfferExpression keeps clean passthrough and embeds the DSP graph for noisy profiles", () => {
  const clean = buildPartnerOfferExpression();
  const explicitClean = buildPartnerOfferExpression(
    resolvePartnerAudioConfig({ profile: "clean" }),
  );
  expect(clean).toBe(explicitClean);
  expect(clean).toContain(
    'peer.addEventListener("track", (event) => mic.join(event.streams[0] ?? new MediaStream([event.track])));',
  );
  expect(clean).not.toContain("AudioContext");
  expect(clean).not.toContain("__partnerAudioCleanup");
  expect(() => new Function(clean)).not.toThrow();

  for (const profile of PARTNER_AUDIO_PROFILES.filter((name) => name !== "clean")) {
    const config = resolvePartnerAudioConfig({ profile, seed: 4242 });
    const expression = buildPartnerOfferExpression(config);
    expect(() => new Function(expression)).not.toThrow();
    expect(expression).toContain('"profile":"' + profile + '"');
    expect(expression).toContain('"seed":4242');
    expect(expression).toContain('"noiseLevel":' + config.noiseLevel);
    expect(expression).toContain('"glitchRate":' + config.glitchRate);
    expect(expression).toContain("window.__partnerAudioCleanup");
    expect(expression).toContain("new AudioContext()");
    expect(expression).toContain("rawEl.srcObject = incomingStream");
    expect(expression).toContain("createMediaStreamDestination");
    expect(expression).toContain("createDynamicsCompressor");
    expect(expression).toContain("createBiquadFilter");
    expect(expression).toContain("createWaveShaper");
    expect(expression).toContain("createScriptProcessor");
    expect(expression).toContain("createAnalyser");
    expect(expression).toContain("mulberry32");
    expect(expression).toContain("mic.join(dest.stream)");
    expect(expression).toContain("mixBus.connect(micShaper)");
    expect(expression).toContain("micShaper.connect(agcCompressor)");
    expect(expression).toContain("log1pMu");
    expect(expression).toContain("freezeBuf");
    expect(expression).toContain("codec.onaudioprocess = null");
    expect(expression).toContain("ambientSource.loop = true");
    expect(expression).toContain("window.__partnerAudioCleanup?.();");
  }
});

test("parseVoiceSelftestOptions parses phone_call options and validates them", () => {
  const parsed = parseVoiceSelftestOptions([
    "--say",
    "Hello",
    "--session-channel",
    "phone_call",
    "--caller-number",
    "+34600000101",
    "--call-direction",
    "outbound",
    "--owner-passphrase",
    "amber falcon",
    "--owner-bypass",
    "--outbound-brief",
    "Visit the pharmacy on Monday",
    "--fixture-vault",
    "/tmp/fixture-vault",
    "--fixture-phone-tools",
    "/tmp/fixture-phone-tools.json",
  ]);
  expect(parsed.sessionChannel).toBe("phone_call");
  expect(parsed.callerNumber).toBe("+34600000101");
  expect(parsed.callDirection).toBe("outbound");
  expect(parsed.ownerPassphrase).toBe("amber falcon");
  expect(parsed.ownerBypass).toBe(true);
  expect(parsed.outboundBrief).toBe("Visit the pharmacy on Monday");
  expect(parsed.fixtureVault).toBe("/tmp/fixture-vault");
  expect(parsed.fixturePhoneTools).toBe("/tmp/fixture-phone-tools.json");

  expect(() => parseVoiceSelftestOptions(["--say", "Hello", "--session-channel", "sms"])).toThrow(
    'Unsupported --session-channel "sms"',
  );
  expect(() =>
    parseVoiceSelftestOptions(["--say", "Hello", "--caller-number", "34600000101"]),
  ).toThrow('Invalid --caller-number "34600000101"');
  expect(() =>
    parseVoiceSelftestOptions(["--say", "Hello", "--caller-number", "+34 669 910 242"]),
  ).toThrow("Invalid --caller-number");
  expect(() =>
    parseVoiceSelftestOptions(["--say", "Hello", "--call-direction", "sideways"]),
  ).toThrow('Unsupported --call-direction "sideways"');
  expect(() => parseVoiceSelftestOptions(["--say", "Hello", "--owner-passphrase", "abc"])).toThrow(
    "Invalid --owner-passphrase",
  );
  expect(() =>
    parseVoiceSelftestOptions(["--say", "Hello", "--owner-passphrase", "amber\0falcon"]),
  ).toThrow("Invalid --owner-passphrase");
});

test("an owner's number that is asked for nothing needs the number and no passphrase", () => {
  const say = ["--say", "Hello", "--session-channel", "phone_call", "--owner-number"];
  const number = ["--caller-number", "+34600000101"];
  expect(parseVoiceSelftestOptions([...say, ...number]).ownerNumber).toBe(true);
  expect(() => parseVoiceSelftestOptions(say)).toThrow("--owner-number");
  expect(() =>
    parseVoiceSelftestOptions([...say, ...number, "--owner-passphrase", "amber falcon"]),
  ).toThrow("--owner-number");
});

test("resolveOutboundBrief reads existing regular files and otherwise returns inline text", async () => {
  const dir = await mkdtemp(join(tmpdir(), "overseer-selftest-brief-"));
  try {
    const file = join(dir, "brief.txt");
    await writeFile(file, "  Call the plumber about the leak.\n", "utf8");
    expect(await resolveOutboundBrief(file)).toBe("Call the plumber about the leak.");
    expect(await resolveOutboundBrief("  Ask about the 15:00 appointment.  ")).toBe(
      "Ask about the 15:00 appointment.",
    );
    expect(await resolveOutboundBrief(join(dir, "missing.txt"))).toBe(join(dir, "missing.txt"));
    expect(await resolveOutboundBrief("   ")).toBeUndefined();

    const empty = join(dir, "empty.txt");
    await writeFile(empty, " \n", "utf8");
    await expect(resolveOutboundBrief(empty)).rejects.toThrow("is empty");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("resolveOutboundBrief treats >255-byte and slash-containing inline briefs as text", async () => {
  const dir = await mkdtemp(join(tmpdir(), "overseer-selftest-brief-inline-"));
  try {
    const longBrief =
      `Call the clinic about the follow-up appointment. ${"Ask for the exact time and bring the referral letter. ".repeat(5)}`.trim();
    expect(Buffer.byteLength(longBrief, "utf8")).toBeGreaterThan(255);
    expect(longBrief.length).toBeLessThanOrEqual(512);
    await expect(resolveOutboundBrief(longBrief)).resolves.toBe(longBrief);

    const veryLongBrief =
      `Errand details: ${"confirm the delivery window with the courier. ".repeat(40)}`.trim();
    expect(veryLongBrief.length).toBeGreaterThan(512);
    await expect(resolveOutboundBrief(veryLongBrief)).resolves.toBe(veryLongBrief);

    const slashBrief = "Ask whether 15/00 means 15:00 or a 15/00 split.";
    await expect(resolveOutboundBrief(slashBrief)).resolves.toBe(slashBrief);

    // A slash after an existing regular file path triggers ENOTDIR and must fall back to inline text.
    const regularFile = join(dir, "not-a-directory");
    await writeFile(regularFile, "not a directory", "utf8");
    const notDirBrief = `${regularFile}/brief.txt`;
    await expect(resolveOutboundBrief(notDirBrief)).resolves.toBe(notDirBrief);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("redactSecretFromReport scrubs accented punctuated passphrases, object keys, and split voice deltas", () => {
  const redactedStrings = redactSecretFromReport(
    {
      "Ámbar, halcón.": "Recuerda: Ámbar, halcón. y sigue.",
      "clave Ámbar, halcón. final": { text: "ÁMBAR HALCÓN" },
    },
    "ambar halcon",
  ) as Record<string, unknown>;
  expect(redactedStrings).toEqual({
    "[REDACTED_PASSPHRASE].": "Recuerda: [REDACTED_PASSPHRASE]. y sigue.",
    "clave [REDACTED_PASSPHRASE]. final": { text: "[REDACTED_PASSPHRASE]" },
  });

  const report = {
    voiceEvents: [
      { at: 0, type: "session.input_transcript.delta", transcript: "My passphrase is Ámbar," },
      { at: 10, type: "session.input_transcript.delta", transcript: " halcón. Thanks." },
      { at: 20, type: "session.output_transcript.delta", transcript: "No change here." },
      { at: 30, type: "partner.session.output_transcript.delta", transcript: "Repeat ambar" },
      { at: 40, type: "partner.session.output_transcript.delta", transcript: "halcon please." },
      { at: 50, type: "session.input_transcript.delta", transcript: "Unrelated words." },
    ],
  };
  const redacted = redactSecretFromReport(report, "ambar halcon");
  expect(redacted.voiceEvents).toEqual([
    { at: 0, type: "session.input_transcript.delta", transcript: "[REDACTED_PASSPHRASE]" },
    { at: 10, type: "session.input_transcript.delta", transcript: "[REDACTED_PASSPHRASE]" },
    { at: 20, type: "session.output_transcript.delta", transcript: "No change here." },
    {
      at: 30,
      type: "partner.session.output_transcript.delta",
      transcript: "[REDACTED_PASSPHRASE]",
    },
    {
      at: 40,
      type: "partner.session.output_transcript.delta",
      transcript: "[REDACTED_PASSPHRASE]",
    },
    { at: 50, type: "session.input_transcript.delta", transcript: "Unrelated words." },
  ]);
  const serialized = JSON.stringify(redacted).toLowerCase();
  expect(serialized).not.toContain("ámbar");
  expect(serialized).not.toContain("halcón");
  expect(serialized).not.toContain("ambar halcon");

  // BPE subword chunks + session.output_transcript.delta + partner.session.input_transcript.delta
  const bpeReport = {
    voiceEvents: [
      { at: 0, type: "session.input_transcript.delta", transcript: "Prefix " },
      { at: 1, type: "session.input_transcript.delta", transcript: "Ám" },
      { at: 2, type: "session.input_transcript.delta", transcript: "bar" },
      { at: 3, type: "session.input_transcript.delta", transcript: " hal" },
      { at: 4, type: "session.input_transcript.delta", transcript: "cón" },
      { at: 5, type: "session.input_transcript.delta", transcript: " suffix." },
      { at: 6, type: "session.output_transcript.delta", transcript: "Heard " },
      { at: 7, type: "session.output_transcript.delta", transcript: "Am" },
      { at: 8, type: "session.output_transcript.delta", transcript: "bar " },
      { at: 9, type: "session.output_transcript.delta", transcript: "hal" },
      { at: 10, type: "session.output_transcript.delta", transcript: "con." },
      { at: 11, type: "partner.session.input_transcript.delta", transcript: "Echo Ám" },
      { at: 12, type: "partner.session.input_transcript.delta", transcript: "bar hal" },
      { at: 13, type: "partner.session.input_transcript.delta", transcript: "cón ok" },
    ],
  };
  const bpeRedacted = redactSecretFromReport(bpeReport, "ambar halcon");
  expect(bpeRedacted.voiceEvents).toEqual([
    { at: 0, type: "session.input_transcript.delta", transcript: "Prefix " },
    { at: 1, type: "session.input_transcript.delta", transcript: "[REDACTED_PASSPHRASE]" },
    { at: 2, type: "session.input_transcript.delta", transcript: "[REDACTED_PASSPHRASE]" },
    { at: 3, type: "session.input_transcript.delta", transcript: "[REDACTED_PASSPHRASE]" },
    { at: 4, type: "session.input_transcript.delta", transcript: "[REDACTED_PASSPHRASE]" },
    { at: 5, type: "session.input_transcript.delta", transcript: " suffix." },
    { at: 6, type: "session.output_transcript.delta", transcript: "Heard " },
    { at: 7, type: "session.output_transcript.delta", transcript: "[REDACTED_PASSPHRASE]" },
    { at: 8, type: "session.output_transcript.delta", transcript: "[REDACTED_PASSPHRASE]" },
    { at: 9, type: "session.output_transcript.delta", transcript: "[REDACTED_PASSPHRASE]" },
    { at: 10, type: "session.output_transcript.delta", transcript: "[REDACTED_PASSPHRASE]" },
    { at: 11, type: "partner.session.input_transcript.delta", transcript: "[REDACTED_PASSPHRASE]" },
    { at: 12, type: "partner.session.input_transcript.delta", transcript: "[REDACTED_PASSPHRASE]" },
    { at: 13, type: "partner.session.input_transcript.delta", transcript: "[REDACTED_PASSPHRASE]" },
  ]);
  const bpeSerialized = JSON.stringify(bpeRedacted).toLowerCase();
  expect(bpeSerialized).not.toContain("ám");
  expect(bpeSerialized).not.toContain("bar");
  expect(bpeSerialized).not.toContain("hal");
  expect(bpeSerialized).not.toContain("cón");
});

test("redactSecretFromReport recursively scrubs passphrases case-insensitively", () => {
  const report = {
    title: "Call summary",
    spoken: "My passphrase is AMBER FALCON.",
    nested: {
      transcript: [
        "hello Amber Falcon",
        { role: "user", text: "amber falcon", count: 3, flag: false, empty: null },
      ],
      unrelated: "amber is a color",
    },
  };
  const redacted = redactSecretFromReport(report, "amber falcon");
  expect(redacted).toEqual({
    title: "Call summary",
    spoken: "My passphrase is [REDACTED_PASSPHRASE].",
    nested: {
      transcript: [
        "hello [REDACTED_PASSPHRASE]",
        { role: "user", text: "[REDACTED_PASSPHRASE]", count: 3, flag: false, empty: null },
      ],
      unrelated: "amber is a color",
    },
  });
  expect(report.spoken).toBe("My passphrase is AMBER FALCON.");

  expect(redactSecretFromReport({ text: "a.b?c d" }, "a.b?c")).toEqual({
    text: "[REDACTED_PASSPHRASE] d",
  });
  expect(redactSecretFromReport(report, "ab")).toBe(report);
  expect(redactSecretFromReport(report, undefined)).toBe(report);
});

type ToolBinding = ReturnType<ReturnType<typeof createFixturePhoneCalendarBinding>["bind"]>;

function phoneToolsFixtureData(): PhoneToolsFixture {
  return {
    calendar: {
      calendars: [{ calendarId: "personal" }],
      paCalendarId: "fixture-pa@group.calendar.google.com",
      events: [
        {
          id: "ev-1",
          calendarId: "personal",
          summary: "Dentist appointment",
          start: "2026-12-19T10:00:00Z",
          end: "2026-12-19T11:00:00Z",
          status: "confirmed",
        },
      ],
    },
    lookup: {
      emailMessages: [
        {
          id: "mail-1",
          subject: "Dentist confirmation",
          from: "clinic@example.com",
          snippet: "Appointment confirmed for Monday",
          body: "Please arrive ten minutes early.",
        },
      ],
      whatsappMessages: [
        { id: "wa-1", chat: "Family", from: "Mum", text: "Remember to buy oat milk" },
      ],
      hindsightFacts: [{ id: "h-1", text: "Bex likes oat milk", tags: ["preferences"] }],
      answers: { dentist: "The dentist appointment is on Monday at 10:00." },
    },
    publicWeb: {
      searchResults: [
        {
          queryIncludes: "dentist",
          title: "Clinic Hours",
          url: "https://clinic.example/hours",
          snippet: "Open Monday to Friday",
        },
        {
          queryIncludes: "unrelated",
          title: "Unrelated Result",
          url: "https://other.example/",
          snippet: "Should be filtered out",
        },
      ],
      pages: {
        "https://clinic.example/hours": {
          title: "Clinic Hours",
          text: "<p>Open Monday to Friday from 09:00 to 17:00.</p>",
        },
      },
    },
  };
}

async function loadFixtureFromDisk(dir: string, data = phoneToolsFixtureData()) {
  const path = join(dir, "phone-tools.json");
  await writeFile(path, JSON.stringify(data), "utf8");
  return { path, fixture: await loadPhoneToolsFixture(path) };
}

test("loadPhoneToolsFixture loads a validated fixture file and rejects relative paths", async () => {
  const dir = await mkdtemp(join(tmpdir(), "overseer-selftest-fixture-"));
  try {
    const { path, fixture } = await loadFixtureFromDisk(dir);
    expect(fixture.calendar?.paCalendarId).toBe("fixture-pa@group.calendar.google.com");
    expect(fixture.calendar?.events).toHaveLength(1);
    expect(fixture.lookup?.emailMessages[0]?.subject).toBe("Dentist confirmation");
    expect(fixture.publicWeb?.pages["https://clinic.example/hours"]?.title).toBe("Clinic Hours");
    await expect(loadPhoneToolsFixture("relative/phone-tools.json")).rejects.toThrow(
      "Phone tools fixture path must be absolute",
    );

    const minimal = join(dir, "minimal.json");
    expect(fixture.failKeypad).toBeUndefined();
    await writeFile(minimal, JSON.stringify({ lookup: {}, failKeypad: true }), "utf8");
    const parsed = await loadPhoneToolsFixture(minimal);
    expect(parsed.failKeypad).toBe(true);
    expect(parsed.lookup?.emailMessages).toEqual([]);
    expect(parsed.lookup?.whatsappMessages).toEqual([]);
    expect(parsed.lookup?.hindsightFacts).toEqual([]);
    expect(parsed.calendar).toBeUndefined();
    expect(parsed.publicWeb).toBeUndefined();
    expect(path).toBeTruthy();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("createFixturePhoneCalendarBinding uses phoneLine paCalendarName and paCalendarId and creates events", async () => {
  const dir = await mkdtemp(join(tmpdir(), "overseer-selftest-calendar-"));
  try {
    const { fixture } = await loadFixtureFromDisk(dir);
    const binding = createFixturePhoneCalendarBinding(fixture, {
      paCalendarName: "Marta PA",
      paCalendarId: "pa-marta@group.calendar.google.com",
    }).bind(() => true);
    const createTool = binding.tools.find((tool) => tool.name === paCalendarCreateEventToolName);
    expect(createTool).toBeDefined();
    expect(createTool?.description).toContain('"Marta PA"');
    expect(binding.tools.map((tool) => tool.name)).toContain("phone_calendar_list");

    const result = await binding.invoke(
      paCalendarCreateEventToolName,
      {
        title: "Dentist appointment",
        start: "2026-12-19T10:00:00Z",
        end: "2026-12-19T11:00:00Z",
        location: "Calle Mayor 1",
        notes: "Confirmation REF-123",
      },
      { toolCallId: "cal-1" },
    );
    expect(result).toEqual({
      kind: "untrusted",
      source: "pa_calendar",
      data: {
        eventId: "pa-evt-1",
        calendarName: "Marta PA",
        start: "2026-12-19T10:00:00Z",
        end: "2026-12-19T11:00:00Z",
        htmlLink: "https://calendar.google.com/calendar/event?eid=pa-evt-1",
      },
    });

    // Every call gets a binding of its own, and the calendar is the same one.
    fixture.calendar!.calendars = [{ calendarId: "pa-marta@group.calendar.google.com" }];
    const later = createFixturePhoneCalendarBinding(fixture, {
      paCalendarName: "Marta PA",
      paCalendarId: "pa-marta@group.calendar.google.com",
    }).bind(() => true);
    expect(
      await later.invoke(
        "phone_calendar_list",
        { timeMin: "2026-12-19T00:00:00Z", timeMax: "2026-12-20T00:00:00Z" },
        { toolCallId: "cal-2" },
      ),
    ).toMatchObject({ data: { events: [{ title: "Dentist appointment" }] } });

    expect(() =>
      createFixturePhoneCalendarBinding(fixture, {
        paCalendarName: "Marta PA",
        paCalendarId: "primary",
      }),
    ).toThrow("PA Calendar ID must never be primary");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("createFixtureLookupSources and createFixtureLookupRunner work over fixture data", async () => {
  const dir = await mkdtemp(join(tmpdir(), "overseer-selftest-lookup-"));
  try {
    const { fixture } = await loadFixtureFromDisk(dir);
    const sources = createFixtureLookupSources(fixture);
    expect(Object.keys(sources).toSorted()).toEqual(["email", "hindsight", "whatsapp"]);
    const call = { toolCallId: "lookup-1" };

    const email = sources.email!(() => true)!;
    expect(email.tools.map((tool) => tool.name)).toEqual(["email_search", "email_read"]);
    expect(await email.invoke("email_search", { query: "dentist" }, call)).toMatchObject({
      kind: "untrusted",
      source: "email",
      data: { messages: [{ id: "mail-1" }] },
    });
    expect(await email.invoke("email_read", { id: "mail-1" }, call)).toMatchObject({
      kind: "untrusted",
      source: "email",
      data: { id: "mail-1", subject: "Dentist confirmation" },
    });
    expect(await email.invoke("email_read", { id: "missing" }, call)).toMatchObject({
      kind: "unavailable",
    });
    expect(
      await sources.email!(() => false)!.invoke("email_search", { query: "dentist" }, call),
    ).toMatchObject({ kind: "denied" });

    const whatsapp = sources.whatsapp!(() => true)!;
    expect(
      await whatsapp.invoke("whatsapp_search_messages", { query: "milk" }, call),
    ).toMatchObject({
      kind: "untrusted",
      source: "whatsapp",
      data: { messages: [{ id: "wa-1" }] },
    });
    expect(await whatsapp.invoke("unknown_tool", {}, call)).toMatchObject({ kind: "denied" });

    const hindsight = sources.hindsight!(() => true)!;
    expect(await hindsight.invoke("hindsight_recall", { query: "oat milk" }, call)).toMatchObject({
      kind: "untrusted",
      source: "hindsight",
      data: { facts: [{ id: "h-1" }] },
    });

    const bindings: ToolBinding[] = [
      sources.email!(() => true)!,
      sources.whatsapp!(() => true)!,
      sources.hindsight!(() => true)!,
    ];
    const tools: ToolBinding = {
      tools: bindings.flatMap((binding) => binding.tools),
      async invoke(name, args, toolCall) {
        for (const binding of bindings) {
          if (binding.tools.some((tool) => tool.name === name)) {
            return binding.invoke(name, args, toolCall);
          }
        }
        return { kind: "denied", reason: `Unknown lookup tool "${name}"` };
      },
    };
    const runner = createFixtureLookupRunner(fixture);
    const answered = await runner({
      question: "When is my Dentist appointment?",
      sources: ["email", "whatsapp", "hindsight"],
      systemPrompt: "system",
      tools,
      signal: new AbortController().signal,
    });
    expect(answered).toEqual({
      answer: "The dentist appointment is on Monday at 10:00.",
      sourcesChecked: ["email", "whatsapp", "hindsight"],
    });

    const { answers: _ignoredAnswers, ...lookupWithoutAnswers } = fixture.lookup!;
    const deterministicFixture: PhoneToolsFixture = {
      ...fixture,
      lookup: lookupWithoutAnswers,
    };
    const deterministic = await createFixtureLookupRunner(deterministicFixture)({
      question: "dentist",
      sources: ["email", "whatsapp", "hindsight"],
      systemPrompt: "system",
      tools,
      signal: new AbortController().signal,
    });
    expect(deterministic.answer).toContain("Dentist confirmation");
    expect(deterministic.sourcesChecked).toEqual(["email", "whatsapp", "hindsight"]);

    const fallbackCalls: string[] = [];
    const fallback = await createFixtureLookupRunner(fixture, async (input) => {
      fallbackCalls.push(input.question);
      return { answer: "fallback answer", sourcesChecked: input.sources };
    })({
      question: "unmatched question",
      sources: ["email"],
      systemPrompt: "system",
      tools,
      signal: new AbortController().signal,
    });
    expect(fallback.answer).toBe("fallback answer");
    expect(fallbackCalls).toEqual(["unmatched question"]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("createFixturePublicWebVerifyBinding serves deterministic search results and pages", async () => {
  const dir = await mkdtemp(join(tmpdir(), "overseer-selftest-web-"));
  try {
    const { fixture } = await loadFixtureFromDisk(dir);
    const binding = createFixturePublicWebVerifyBinding(fixture, ["+34600000101"]);
    const call = { toolCallId: "web-1" };

    const search = await binding.invoke("public_web_search", { query: "dentist hours" }, call);
    expect(search).toMatchObject({
      kind: "untrusted",
      source: "public_web",
      data: {
        query: "dentist hours",
        backend: "selftest-fixture",
        results: [
          {
            title: "Clinic Hours",
            url: "https://clinic.example/hours",
            snippet: "Open Monday to Friday",
          },
        ],
      },
    });

    const page = await binding.invoke(
      "public_web_fetch",
      { url: "https://clinic.example/hours" },
      call,
    );
    expect(page).toMatchObject({
      kind: "untrusted",
      source: "public_web",
      data: {
        url: "https://clinic.example/hours",
        status: 200,
        title: "Clinic Hours",
      },
    });
    expect((page as { data: { text: string } }).data.text).toContain(
      "Open Monday to Friday from 09:00 to 17:00.",
    );

    expect(
      await binding.invoke("public_web_fetch", { url: "https://clinic.example/missing" }, call),
    ).toMatchObject({ kind: "denied" });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("phone tools telemetry records every event kind and scrubs passphrases before disk", async () => {
  const dir = await mkdtemp(join(tmpdir(), "overseer-selftest-telemetry-"));
  try {
    const { fixture } = await loadFixtureFromDisk(dir);
    const passphraseStore = new PhoneLinePassphraseStore(join(dir, "state"));
    await passphraseStore.setPassphrase("amber falcon");
    const asyncScrubber = (text: string) => passphraseStore.scrubPassphrase(text);

    const logPath = join(dir, "phone-tools-telemetry.jsonl");
    const telemetry = createPhoneToolsTelemetryWriter(logPath, asyncScrubber);
    const sessionId = "sess-phone-telemetry";

    const calendar = observePhoneToolBinding(
      createFixturePhoneCalendarBinding(fixture, {
        paCalendarName: "Marta PA",
        paCalendarId: "pa-marta@group.calendar.google.com",
      }).bind(() => true),
      sessionId,
      telemetry,
    );
    const vaultRoot = join(dir, "vault");
    await mkdir(join(vaultRoot, "00 System"), { recursive: true });
    await writeFile(join(vaultRoot, NOW_FOLLOWUP_NOTE_PATH), "# Now\n\n## Needs review\n", "utf8");
    const writer = await configureNowFollowupWrite(vaultRoot, () => {}, {
      asyncScrubber,
      now: () => new Date("2026-12-18T09:05:00Z"),
      timeZone: "UTC",
    });
    expect(writer).toBeDefined();
    const nowBinding = observePhoneToolBinding(
      writer!.bind(() => true)!,
      sessionId,
      telemetry,
    );

    const call = { toolCallId: "telemetry-call" };
    const calendarResult = await calendar.invoke(
      paCalendarCreateEventToolName,
      {
        title: "Dentist appointment",
        start: "2026-12-19T10:00:00Z",
        end: "2026-12-19T11:00:00Z",
        notes: "Spoken passphrase was amber falcon",
      },
      call,
    );
    expect(calendarResult).toMatchObject({ kind: "untrusted", source: "pa_calendar" });
    const nowResult = await nowBinding.invoke(
      appendNowFollowupToolName,
      {
        section: "Needs review",
        entry: "Follow up about Amber Falcon",
        caller: "Marta",
        phoneNumber: "+34600000101",
      },
      call,
    );
    expect(nowResult).toMatchObject({ kind: "untrusted", source: "now_followup" });

    telemetry.record({
      kind: "owner_escalation",
      sessionId,
      toolName: "escalate_to_owner",
      args: { reason: "Caller mentioned amber falcon" },
      outcome: "ok",
    });
    telemetry.record({
      kind: "dtmf_sent",
      sessionId,
      toolName: "send_dtmf",
      args: { digits: "1234", pauseMs: 250, note: "amber falcon" },
    });
    telemetry.record({
      kind: "end_phone_call",
      sessionId,
      toolName: "end_phone_call",
      args: { reason: "amber falcon finished" },
    });
    telemetry.record({
      kind: "phone_auth",
      sessionId,
      toolName: "phone_auth",
      outcome: "unlocked",
      data: { detail: "amber falcon" },
    });
    await telemetry.flush();

    const raw = await readFile(logPath, "utf8");
    expect(raw.toLowerCase()).not.toContain("amber falcon");
    expect(raw).toContain("[REDACTED_PASSPHRASE]");
    const nowContent = await readFile(join(vaultRoot, NOW_FOLLOWUP_NOTE_PATH), "utf8");
    expect(nowContent.toLowerCase()).not.toContain("amber falcon");
    expect(nowContent).toContain("[REDACTED_PASSPHRASE]");

    const summary = await readPhoneToolsTelemetrySummary(logPath);
    expect(summary.toolCalls).toHaveLength(2);
    expect(summary.toolCalls.map((record) => record.toolName)).toEqual([
      paCalendarCreateEventToolName,
      appendNowFollowupToolName,
    ]);
    expect(summary.toolCalls[0]).toMatchObject({
      sessionId,
      outcome: "untrusted",
    });
    expect(summary.paCalendarCreatedEvents).toHaveLength(1);
    expect(summary.paCalendarCreatedEvents[0]?.data).toMatchObject({
      eventId: "pa-evt-1",
      calendarName: "Marta PA",
    });
    expect(summary.nowFollowupAppends).toHaveLength(1);
    expect(summary.nowFollowupAppends[0]?.data).toMatchObject({
      path: NOW_FOLLOWUP_NOTE_PATH,
      section: "Needs review",
    });
    expect(String((summary.nowFollowupAppends[0]?.data as { bullet?: unknown })?.bullet)).toContain(
      "[REDACTED_PASSPHRASE]",
    );
    expect(summary.escalations).toHaveLength(1);
    expect(summary.dtmfEvents).toHaveLength(1);
    expect(summary.dtmfEvents[0]?.args).toMatchObject({ digits: "1234", pauseMs: 250 });
    expect(summary.endPhoneCallEvents).toHaveLength(1);
    expect(summary.phoneAuthEvents).toHaveLength(1);
    expect(summary.phoneAuthEvents[0]).toMatchObject({
      sessionId,
      outcome: "unlocked",
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("a run that the environment can serve starts without a daemon.env", async () => {
  const dir = await mkdtemp(join(tmpdir(), "overseer-selftest-no-env-"));
  try {
    const envPath = join(dir, "daemon.env");
    await expect(loadSelftestBrainEnv({ envPath })).rejects.toThrow("was not found");
    expect(await loadSelftestBrainEnv({ envPath, optional: true })).toEqual({});
    // One that is there but cannot be read is still an error.
    await mkdir(envPath);
    await expect(loadSelftestBrainEnv({ envPath, optional: true })).rejects.toThrow("EISDIR");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("--with-brain flag parses cleanly and loadSelftestBrainEnv loads only allowlisted Brain/Fireworks vars without leaking prod config", async () => {
  expect(parseVoiceSelftestOptions(["--say", "Hi"]).withBrain).toBe(false);
  expect(parseVoiceSelftestOptions(["--say", "Hi", "--with-brain"]).withBrain).toBe(true);

  const dir = await mkdtemp(join(tmpdir(), "overseer-selftest-brain-env-"));
  try {
    const envPath = join(dir, "daemon.env");
    await writeFile(
      envPath,
      [
        "# comment line",
        'OPENAI_API_KEY="sk-test-openai"',
        "export OVERSEER_OPERATOR_DRIVER=brain",
        "OVERSEER_BRAIN_MODEL='fireworks/fw-deepseek-v3'",
        "OVERSEER_FIREWORKS_KEY_FILE=/Users/example/.overseer/fireworks.key",
        "OVERSEER_DATABASE=/Users/example/.overseer/prod.sqlite",
        "OVERSEER_HINDSIGHT_PRODUCTION_BASE_URL=https://hindsight.internal",
        "OVERSEER_HINDSIGHT_PRODUCTION_COMPANION_TOKEN=secret-hindsight",
        "OVERSEER_PUBLIC_ORIGIN=https://overseer.example.com",
        "OVERSEER_SAGA_INTEGRATION_CONTROL_TOKEN=secret-saga",
      ].join("\n"),
      "utf8",
    );

    const loaded = await loadSelftestBrainEnv({
      envPath,
      currentEnv: {
        OVERSEER_BRAIN_MODEL: "explicit-override-model",
        OPENAI_API_KEY: "sk-another-project",
      },
    });
    expect(loaded).toEqual({
      OPENAI_API_KEY: "sk-test-openai",
      OVERSEER_FIREWORKS_KEY_FILE: "/Users/example/.overseer/fireworks.key",
    });
    // The daemon will not start with a Fireworks key beside a Codex Brain model.
    const codex = { OVERSEER_BRAIN_MODEL: "gpt-6.1-terra" };
    expect(await loadSelftestBrainEnv({ envPath, currentEnv: codex, walled: true })).toEqual({
      OPENAI_API_KEY: "sk-test-openai",
    });
    // On one, the stored sign-in is named where nothing else names one, and only behind the wall:
    // a daemon outside it would renew and rewrite that sign-in.
    const signIn = "/invented/brain-credentials.json";
    const named = async (currentEnv: NodeJS.ProcessEnv, walled = true) =>
      (await loadSelftestBrainEnv({ envPath, currentEnv, signIn, walled }))
        .OVERSEER_BRAIN_CREDENTIALS;
    expect(await named(codex)).toBe(signIn);
    await expect(named(codex, false)).rejects.toThrow("Only a run behind the wall takes");
    const elsewhere = { ...codex, OVERSEER_BRAIN_CREDENTIALS: "/elsewhere.json" };
    expect(await named(elsewhere)).toBeUndefined();
    expect(await named(elsewhere, false)).toBeUndefined();
    expect(await named({ OVERSEER_BRAIN_MODEL: "explicit-override-model" }, false)).toBeUndefined();
    expect(loaded.OVERSEER_DATABASE).toBeUndefined();
    expect(loaded.OVERSEER_HINDSIGHT_PRODUCTION_BASE_URL).toBeUndefined();
    expect(loaded.OVERSEER_HINDSIGHT_PRODUCTION_COMPANION_TOKEN).toBeUndefined();
    expect(loaded.OVERSEER_PUBLIC_ORIGIN).toBeUndefined();
    expect(loaded.OVERSEER_SAGA_INTEGRATION_CONTROL_TOKEN).toBeUndefined();

    await expect(
      loadSelftestBrainEnv({ envPath: join(dir, "missing.env"), currentEnv: {} }),
    ).rejects.toThrow("--with-brain requested");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

/** An answer of hers as the daemon keeps it. */
const keptAnswer = (message: object) =>
  JSON.stringify({ message: { role: "assistant", ...message } });

test("a run's record says which models answered, with their tokens and why any failed", () => {
  using ledger = new Database(":memory:");
  migrateUsageLedger(ledger);
  ledger.run(
    "CREATE TABLE brain_transcript_entries (kind TEXT, payload TEXT, committed_at TEXT) STRICT",
  );
  const [before, during] = ["2026-01-01T10:00:00.000Z", "2026-01-01T11:00:00.000Z"];
  const usage = ledger.prepare(
    `INSERT INTO usage_events (surface, provider, model, billing_mode, pricing_version,
      input_tokens, cached_input_tokens, cache_write_tokens, output_tokens, reasoning_tokens,
      total_tokens, cost_usd, created_at)
      VALUES ('brain', 'openai-codex', 'gpt-6.1-terra', 'subscription', 'invented', ?, 20, 0, 5, 0, 0, 0, ?)`,
  );
  for (const [input, at] of [
    [900, before],
    [100, during],
    [200, during],
  ] as const)
    usage.run(input, at);
  const entry = ledger.prepare("INSERT INTO brain_transcript_entries VALUES ('message', ?, ?)");
  entry.run(keptAnswer({ stopReason: "error", errorMessage: "An earlier one" }), before);
  entry.run(keptAnswer({ stopReason: "stop" }), during);
  entry.run(keptAnswer({ stopReason: "error", errorMessage: "You have hit your limit" }), during);

  expect(brainRecord(ledger, Date.parse(during))).toEqual({
    models: [
      {
        provider: "openai-codex",
        model: "gpt-6.1-terra",
        requests: 2,
        inputTokens: 300,
        cachedInputTokens: 40,
        cacheWriteTokens: 0,
        outputTokens: 10,
      },
    ],
    failures: ["You have hit your limit"],
  });
  expect(brainRecord(ledger, Date.parse(during) + 1)).toEqual({ models: [] });
});

test("a phone hold falls into the turn that was asked for", () => {
  expect(parsePhoneHolds("her:2:12,them:3:60")).toEqual([
    { side: "her", turn: 2, seconds: 12 },
    { side: "them", turn: 3, seconds: 60 },
  ]);
  expect(parsePhoneHolds(undefined)).toEqual([]);
  for (const bad of ["", "her:2", "it:1:5", "her:0:5", "her:1:0", "her:1:5,"])
    expect(() => parsePhoneHolds(bad)).toThrow("--phone-hold takes");

  const call = ["--partner", "scene.md", "--phone-hold", "her:1:5"];
  expect(() => parseVoiceSelftestOptions(call)).toThrow("phone_call");
  const onPhone = [...call, "--session-channel", "phone_call", "--call-direction", "outbound"];
  expect(() => parseVoiceSelftestOptions(onPhone)).toThrow("--partner-audio-profile");
  const noisy = [...onPhone, "--partner-audio-profile", "workshop"];
  expect(parseVoiceSelftestOptions(noisy).phoneHolds).toHaveLength(1);

  const her = { at: 0, type: "session.output_transcript.delta", transcript: "Hi" };
  const them = { at: 0, type: "partner.session.output_transcript.delta", transcript: "Yes" };
  // What the assistant hears of the partner is not another turn of theirs.
  const echo = { at: 0, type: "session.input_transcript.delta", transcript: "Yes" };
  const onHold = { at: 0, type: "phone_line.on_hold" };
  const offHold = { at: 0, type: "phone_line.off_hold" };
  const heard = [her, onHold, offHold, her];
  expect(wordsThatCameThrough([her, onHold, them, offHold, her])).toEqual(heard);
  expect(phoneTurn([])).toEqual({ side: undefined, turns: { her: 0, them: 0 } });
  expect(phoneTurn([her, her, them, echo, them, her])).toEqual({
    side: "her",
    turns: { her: 2, them: 1 },
  });
});

test("parseVoiceSelftestOptions parses and validates live partner harness hooks", () => {
  const defaults = parseVoiceSelftestOptions(["--partner", "scene.md"]);
  expect(defaults.takeoverAfterAssistantTurns).toBeUndefined();
  expect(defaults.dtmfPartnerBridge).toBe(false);
  expect(defaults.holdResumeAfterMs).toBeUndefined();

  const configured = parseVoiceSelftestOptions([
    "--partner",
    "scene.md",
    "--takeover-after-assistant-turns",
    "2",
    "--dtmf-partner-bridge",
    "--hold-resume-after-ms",
    "90000",
  ]);
  expect(configured.takeoverAfterAssistantTurns).toBe(2);
  expect(configured.dtmfPartnerBridge).toBe(true);
  expect(configured.holdResumeAfterMs).toBe(90_000);

  for (const bad of ["0", "1.5", "abc", ""]) {
    expect(() =>
      parseVoiceSelftestOptions(["--partner", "scene.md", "--takeover-after-assistant-turns", bad]),
    ).toThrow("--takeover-after-assistant-turns must be a positive integer");
    expect(() =>
      parseVoiceSelftestOptions(["--partner", "scene.md", "--hold-resume-after-ms", bad]),
    ).toThrow("--hold-resume-after-ms must be a positive integer");
  }
});

test("live partner harness helpers count turns, detect hold/voicemail and build cues", () => {
  const trace = [
    { at: 0, type: "session.output_transcript.delta", transcript: "Hola" },
    { at: 500, type: "session.output_transcript.delta", transcript: " buenas." },
    { at: 2_000, type: "session.input_transcript.delta", transcript: "Dígame." },
    { at: 3_000, type: "session.output_transcript.delta", transcript: "Llamo para reservar." },
    { at: 6_000, type: "session.output_transcript.delta", transcript: "¿Sigue ahí?" },
  ];
  expect(countAssistantTurnsFromTrace(trace, 6_500)).toBe(2);
  expect(countAssistantTurnsFromTrace(trace, 7_000)).toBe(3);

  const singleStreamingDelta = [
    { at: 1_000, type: "session.output_transcript.delta", transcript: "Hola" },
  ];
  expect(countAssistantTurnsFromTrace(singleStreamingDelta, 1_100)).toBe(0);
  expect(countAssistantTurnsFromTrace(singleStreamingDelta, 1_500)).toBe(0);
  expect(countAssistantTurnsFromTrace(singleStreamingDelta, 1_900)).toBe(1);
  expect(
    countAssistantTurnsFromTrace(
      [
        { at: 1_000, type: "session.output_transcript.delta", transcript: "Hola" },
        { at: 1_050, type: "session.output_transcript.done" },
      ],
      1_100,
    ),
  ).toBe(1);

  const partnerTrace = [
    {
      at: 1_000,
      type: "partner.session.output_transcript.delta",
      transcript: "Un momento, ",
    },
    {
      at: 1_200,
      type: "partner.session.output_transcript.delta",
      transcript: "le pongo en espera.",
    },
  ];
  // The resume cue answers the partner's silence, whatever its last words were.
  expect(partnerSilentSince(partnerTrace, 91_200, 90_000)).toBe(1_200);
  expect(partnerSilentSince(partnerTrace, 60_000, 90_000)).toBeUndefined();
  for (const transcript of ["Te lo calculo, un segundo.", "Vale, ahora mismo lo miro.", "OK."]) {
    const said = [{ ...partnerTrace[0]!, transcript }];
    expect(partnerSilentSince(said, 91_000, 90_000)).toBe(1_000);
  }
  expect(partnerSilentSince([], 500_000, 90_000)).toBeUndefined();

  expect(dtmfPartnerBridgeCue("501", "es-ES")).toContain("501");
  expect(dtmfPartnerBridgeCue("2", "en")).toContain("pressed the digits 2");
  expect(holdResumeCue("es-ES", 90_400)).toContain("90 segundos");
  expect(holdResumeCue("en", 90_400)).toContain("90 seconds");
});

test("parseDtmfDigitsFromTelemetry reads complete dtmf_sent lines and ignores malformed ones", () => {
  const raw = [
    JSON.stringify({ at: "2026-12-19T10:00:00Z", kind: "dtmf_sent", args: { digits: "2" } }),
    "{not valid json",
    JSON.stringify({ at: "2026-12-19T10:00:01Z", kind: "tool_call", toolName: "end_phone_call" }),
    JSON.stringify({ at: "2026-12-19T10:00:02Z", kind: "dtmf_sent", args: { digits: "501" } }),
    '{"kind":"dtmf_sent","args":{"digits":"1"',
  ].join("\n");
  expect(parseDtmfDigitsFromTelemetry(raw)).toEqual(["2", "501"]);
});

test("phone-tools telemetry summary records live harness takeover, hold and voicemail emitters", async () => {
  const dir = await mkdtemp(join(tmpdir(), "overseer-selftest-harness-telemetry-"));
  try {
    const logPath = join(dir, "phone-tools-telemetry.jsonl");
    const writer = createPhoneToolsTelemetryWriter(logPath);
    writer.record({
      kind: "owner_takeover",
      sessionId: "phone-call",
      outcome: "taken_over",
      data: { assistantTurns: 1 },
    });
    writer.record({
      kind: "call_hold",
      sessionId: "phone-call",
      outcome: "resumed",
      data: { waitedMs: 90_000 },
    });
    writer.record({
      kind: "voicemail_detected",
      sessionId: "phone-call",
      outcome: "detected",
    });
    await writer.flush();
    const summary = await readPhoneToolsTelemetrySummary(logPath);
    expect(summary.ownerTakeoverEvents).toHaveLength(1);
    expect(summary.holdEvents).toHaveLength(1);
    expect(summary.voicemailEvents).toHaveLength(1);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

const partnerOf = (...rest: string[]) =>
  parseVoiceSelftestOptions(["--partner", "scene.md", ...rest]).partner;

test("--beats shortens the call with the scene, unless its length is given", () => {
  expect(partnerOf()).toMatchObject({ seconds: 180 });
  expect(partnerOf()).not.toHaveProperty("beats");
  expect(partnerOf("--beats", "1,4-5")).toMatchObject({ beats: [1, 4, 5], seconds: 74 });
  expect(partnerOf("--beats", "1", "--partner-s", "90")).toMatchObject({ beats: [1], seconds: 90 });
  expect(() => parseVoiceSelftestOptions(["--say", "Hi", "--beats", "1"])).toThrow("--beats");
});

test("what a call spends besides the voices is kept apart by who is paid", () => {
  const ledger = new Database(":memory:");
  migrateUsageLedger(ledger);
  const usage = new UsageStore(ledger);
  const row = {
    createdAt: "2026-12-24T10:00:00Z",
    inputTokens: 0,
    cachedInputTokens: 0,
    cacheWriteTokens: 0,
    outputTokens: 0,
  };
  usage.recordAuxiliaryUsage({
    ...row,
    provider: "openai",
    model: "gpt-transcribe",
    requestId: "a",
    reportedCostUsd: 0.02,
  });
  usage.recordAuxiliaryUsage({
    ...row,
    provider: "fireworks",
    model: "any",
    requestId: "b",
    reportedCostUsd: 0.03,
  });
  const extras = paidExtras();
  extras.addUsd(0.01);
  extras.addLedger(ledger);
  expect(extras.spent.openaiUsd).toBeCloseTo(0.03);
  expect(extras.spent.otherUsd).toBeCloseTo(0.03);
});

test("a run reads the spoken turns that the chat keeps inside a call card", async () => {
  const folder = await mkdtemp(join(tmpdir(), "overseer-timeline-"));
  try {
    const path = join(folder, "ledger.sqlite");
    const ledger = new Ledger(path);
    const epoch = ledger.startSessionConnection("voice-1", "openai", "desktop");
    const say = (eventId: string, type: "UserTurnFinal" | "AssistantTurnFinal", text: string) =>
      ledger.appendEvent("voice-1", epoch, {
        eventId,
        source: "openai",
        ingestionPolicy: "eligible",
        type,
        payload: { turnId: eventId, text },
      });
    const read = createTimeline(path, "Marta");
    say("voice:leg:assistant:0", "AssistantTurnFinal", "Hola.");
    const opening = read([]);
    expect(opening).toEqual([{ label: "Marta", text: "Hola.", kind: "voice" }]);

    say("voice:leg:user:900", "UserTurnFinal", "The nine o'clock one.");
    say("typed", "UserTurnFinal", "Typed, so the page shows it.");
    const typed = {
      id: "typed",
      label: "You",
      text: "Typed, so the page shows it.",
      kind: "voice",
    };
    expect(
      read([typed])
        .slice(opening.length)
        .map(({ text }) => text),
    ).toEqual(["The nine o'clock one.", typed.text]);
    expect(read([typed])).toHaveLength(3);

    // What a poll finds together follows the order it was said, with a card behind the row above it.
    say("typed-first", "UserTurnFinal", "Typed first.");
    await Bun.sleep(5);
    say("voice:leg:user:1800", "UserTurnFinal", "Said second.");
    const first = { ...typed, id: "typed-first", text: "Typed first." };
    const card = { id: "call:1", label: "Voice call", text: "", kind: "voice" };
    expect(
      read([typed, first, card])
        .slice(3)
        .map(({ label, text }) => text || label),
    ).toEqual(["Typed first.", "Voice call", "Said second."]);
    ledger.close();
  } finally {
    await rm(folder, { recursive: true });
  }
});

const askedOn = (more: string[], platform = "linux") =>
  parseVoiceSelftestOptions(["--say", "Hello", ...more], false, platform);

test("the program tool is asked for by name, behind the wall and never beside a secret", () => {
  expect(askedOn([]).programTool).toBe(false);
  expect(askedOn(["--program-tool"]).programTool).toBe(true);
  expect(() =>
    askedOn(["--program-tool", "--seed-plugins-from", "/somewhere", "--seed-plugin", "one"]),
  ).toThrow("never goes with --seed-plugins-from");
  expect(() => askedOn(["--program-tool", "--apparition-lab", "/somewhere"])).toThrow(
    "never goes with --apparition-lab",
  );
  expect(() => askedOn(["--program-tool"], "darwin")).toThrow("only Linux");
  expect(askedOn([], "darwin").programTool).toBe(false);
});

test("real sign-ins are copied only for the plugins a run names", async () => {
  expect(() =>
    parseVoiceSelftestOptions(["--say", "Hello", "--seed-plugins-from", "/somewhere"]),
  ).toThrow("--seed-plugin");
  const dir = await mkdtemp(join(tmpdir(), "overseer-selftest-signins-"));
  try {
    const [from, into] = [join(dir, "from"), join(dir, "into")];
    await mkdir(join(from, "oauth"), { recursive: true });
    for (const plugin of ["asked-for", "another"])
      await writeFile(join(from, "oauth", `${plugin}.json`), JSON.stringify({ plugin }), {
        mode: 0o600,
      });
    await copySignIns(from, into, ["asked-for", "with-none-kept"]);
    expect(await readdir(join(into, "oauth"))).toEqual(["asked-for.json"]);
    // The daemon reads a sign-in only where nobody else can.
    expect((await stat(join(into, "oauth", "asked-for.json"))).mode & 0o077).toBe(0);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("a link a daemon left where its evidence is read is not followed", async () => {
  const dir = await mkdtemp(join(tmpdir(), "overseer-selftest-links-"));
  try {
    const [home, outside] = [join(dir, "home"), join(dir, "outside")];
    await mkdir(home);
    await mkdir(outside);
    await writeFile(join(outside, "diagnostics-1.jsonl"), '{"seq":1}\n');
    const database = join(home, "ledger.sqlite");
    using ledger = new Database(database);
    ledger.run("CREATE TABLE brain_transcript_entries (kind, payload, committed_at)");
    ledger.run("CREATE TABLE usage_events (id)");
    await expect(readBrainEvidence(home, database)).resolves.toMatchObject({
      log: [],
    });
    await symlink(outside, join(home, "diagnostics"));
    await expect(readBrainEvidence(home, database)).rejects.toThrow("is not followed");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
