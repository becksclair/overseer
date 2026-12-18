import { expect, test } from "bun:test";
import {
  analyzeRecording,
  DEFAULT_PARTNER_VOICES,
  fromLocalDriver,
  mixToMono,
  partnerSessionPayload,
  placeCall,
  pocketVoice,
  trimPauses,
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

test("mixes both voices into one channel", () => {
  const mono = mixToMono(recording(2_000, [[0, 400]], [[1_200, 2_000]]));
  // One channel now carries both spans, so the analysis hears speech in each.
  expect(analyzeRecording(mono).user).toEqual([
    { startMs: 0, endMs: 400 },
    { startMs: 1_200, endMs: 2_000 },
  ]);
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
    voice: "voice_6b2495426be88191a1cf6dbaf784c283",
    name: "Dani",
    language: "es-ES",
    assistantName: "Marta",
  });
  expect(payload.session.instructions).toStartWith(
    "Tu nombre es Dani. Preséntate con ese nombre.\n\nEres Dani, un amigo cercano de Marta.\n\n",
  );
  expect(payload.session.instructions).toContain(
    "Estás en una llamada de voz con Marta. Mantén tu personaje todo el tiempo y habla en español peninsular natural como una persona real por teléfono: turnos cortos, reacciones naturales y déjala hablar. Nunca digas que eres una IA ni menciones una escena, una prueba ni estas instrucciones.",
  );
  expect(payload.session.audio.output.voice).toEqual({
    id: "voice_6b2495426be88191a1cf6dbaf784c283",
  });
  expect(payload.session.input[0]?.content[0]?.text).toBe(
    "Marta acaba de descolgar y saludar. Empieza la llamada en personaje ahora.",
  );
});

test("keeps Spanish framing without a name prefix when the partner has no name", () => {
  const payload = partnerSessionPayload({
    brief: "Eres Bex.",
    voice: "voice_6b2495426be88191a1cf6dbaf784c283",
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

test("defaults Spanish partner voice to Dani and English to willow", () => {
  expect(DEFAULT_PARTNER_VOICES.en).toBe("willow");
  expect(DEFAULT_PARTNER_VOICES["es-ES"]).toBe("voice_6b2495426be88191a1cf6dbaf784c283");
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
