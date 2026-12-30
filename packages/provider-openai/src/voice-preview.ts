import {
  formatOpenAiLiveVoice,
  type CallLanguage,
  type CallLanguageCatalog,
} from "@overseer/protocol";
import { OPENAI_LIVE_MODEL } from "./live-http.ts";
import {
  isOutOfCredits,
  LiveCreditsExhausted,
  LiveSessionRateLimit,
} from "./live-session-rate-limit.ts";

export const LIVE_SOCKET_URL = "wss://api.openai.com/v1/live/sessions";
export const SAMPLE_RATE_HZ = 24_000;
const BYTES_PER_MS = (SAMPLE_RATE_HZ * 2) / 1_000;

const FRAME_MS = 20;
const SILENT_FRAME = JSON.stringify({
  type: "session.input_audio.append",
  audio: Buffer.alloc(FRAME_MS * BYTES_PER_MS).toString("base64"),
});

// Leave time for compression and delivery inside the clients' 20-second request window.
const TIMEOUT_MS = 17_000;
const CLOSE_GRACE_MS = 2_000;
const MAX_PCM_BYTES = 15_000 * BYTES_PER_MS;

const SILENCE_PEAK = 200;
/** Longer than a pause between clauses, because the transcript can run ahead of the audio. */
const END_SILENCE_BYTES = 1_000 * BYTES_PER_MS;
const LEAD_IN_BYTES = 120 * BYTES_PER_MS;
const TAIL_BYTES = 300 * BYTES_PER_MS;

export const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;

const SAMPLES: CallLanguageCatalog<{ language: string; line: string }> = {
  en: {
    language: "English",
    line: "The coffee’s ready, the sun’s out, and we’ve got the whole day to ourselves.",
  },
  "es-ES": {
    language: "Spanish from Spain",
    line: "El café está listo, hace sol y tenemos todo el día para nosotras.",
  },
  "it-IT": {
    language: "Italian",
    line: "Il caffè è pronto, c'è il sole e abbiamo tutta la giornata per noi.",
  },
};

export type OpenAiVoicePreviewInput = {
  apiKey: string;
  /** A built-in voice name or a custom `voice_...` id, already checked against the catalog. */
  voice: string;
  language: CallLanguage;
  style: string;
  signal?: AbortSignal;
};

type PreviewTransport = { url?: string; timeoutMs?: number; closeGraceMs?: number };

function sessionConfig(
  voice: string,
  style: string,
  { language, line }: (typeof SAMPLES)[CallLanguage],
) {
  return {
    model: OPENAI_LIVE_MODEL,
    instructions: `${style ? `${style}\n\n` : ""}Give a single short voice sample in ${language}. Sound warm, playful and relaxed, like talking to a close friend. Speak exactly the requested line once. No other words. Then stay silent.`,
    audio: {
      format: { type: "audio/pcm", rate: SAMPLE_RATE_HZ },
      output: { voice: formatOpenAiLiveVoice(voice) },
    },
    input: [
      {
        type: "message",
        role: "developer",
        content: [
          {
            type: "input_text",
            text: `Say this now, verbatim, omitting quotation marks: "${line}"`,
          },
        ],
      },
    ],
    store: false,
    delegation: { type: "client" },
  };
}

// The same fixed recording can be captioned with contractions expanded.
const sampleText = (text: string) =>
  text
    .normalize("NFD")
    .replace(/[\p{M}'’]/gu, "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim()
    .replace(/\bweve\b/g, "we have")
    .replace(/\b(coffee|sun)s\b/g, "$1 is");

class PreviewAudio {
  private readonly chunks: Buffer[] = [];
  private bytes = 0;
  private speechStart?: number;
  private speechEnd = 0;

  append(delta: unknown): void {
    if (
      typeof delta !== "string" ||
      delta.length > MAX_PCM_BYTES * 2 ||
      delta.length % 4 ||
      !BASE64.test(delta)
    )
      throw new Error("Voice preview received invalid audio");
    const pcm = Buffer.from(delta, "base64");
    if (pcm.length % 2) throw new Error("Voice preview received invalid audio");
    if (this.bytes + pcm.length > MAX_PCM_BYTES) throw new Error("Voice preview audio is too long");

    for (let offset = 0; offset < pcm.length; offset += 2) {
      if (Math.abs(pcm.readInt16LE(offset)) <= SILENCE_PEAK) continue;
      this.speechStart ??= this.bytes + offset;
      this.speechEnd = this.bytes + offset + 2;
    }
    this.chunks.push(pcm);
    this.bytes += pcm.length;
  }

  get ended(): boolean {
    return this.speechStart !== undefined && this.bytes - this.speechEnd >= END_SILENCE_BYTES;
  }

  trimmed(): Uint8Array {
    const start = Math.max(0, (this.speechStart ?? 0) - LEAD_IN_BYTES);
    return new Uint8Array(Buffer.concat(this.chunks).subarray(start, this.speechEnd + TAIL_BYTES));
  }
}

/** Provider messages can quote the key, so only a plain error code is kept. */
export function providerError(event: Record<string, any>, what = "Voice preview"): Error {
  if (isOutOfCredits(event.error)) return new LiveCreditsExhausted();
  const code = event.error?.code;
  if (code === "rate_limit_exceeded") return new LiveSessionRateLimit(null);
  return new Error(
    `${what} failed${typeof code === "string" && /^[a-z_]{1,64}$/.test(code) ? `: ${code}` : ""}`,
  );
}

/**
 * Has GPT-Live speak one fixed line in a voice and returns it as mono PCM16LE at 24 kHz, without
 * the silence around it. It uses the call model, so the sample sounds like a call in that voice.
 *
 * Resolves only once the whole line has been spoken. Anything else rejects, so a partial or
 * failed sample never reaches the caller. Nothing from the user or their history is sent, and
 * the session is not stored.
 */
export async function generateOpenAiVoicePreview(
  { apiKey, voice, language, style, signal }: OpenAiVoicePreviewInput,
  {
    url = LIVE_SOCKET_URL,
    timeoutMs = TIMEOUT_MS,
    closeGraceMs = CLOSE_GRACE_MS,
  }: PreviewTransport = {},
): Promise<Uint8Array> {
  signal?.throwIfAborted();
  if (!apiKey || !voice) throw new Error("Voice preview needs an API key and a voice");
  const sample = SAMPLES[language];
  const expected = sampleText(sample.line);
  const audio = new PreviewAudio();
  let transcript = "";
  let complete = false;
  let started = false;
  let settled = false;
  let microphone: ReturnType<typeof setInterval> | undefined;

  const { promise, resolve, reject } = Promise.withResolvers<Uint8Array>();
  // The DOM type hides Bun's headers option.
  const socket = new WebSocket(url, {
    headers: { Authorization: `Bearer ${apiKey}` },
  } as never);

  const settle = (outcome: () => void) => {
    if (settled) return;
    settled = true;
    clearTimeout(deadline);
    clearInterval(microphone);
    signal?.removeEventListener("abort", aborted);
    outcome();

    if (socket.readyState !== WebSocket.OPEN) return socket.close();
    socket.send(JSON.stringify({ type: "session.close" }));
    const drain = setTimeout(() => socket.close(), closeGraceMs);
    socket.addEventListener("close", () => clearTimeout(drain), { once: true });
  };
  const fail = (error: unknown) => settle(() => reject(error));
  const aborted = () => fail(signal?.reason);
  const deadline = setTimeout(() => fail(new Error("Voice preview timed out")), timeoutMs);
  signal?.addEventListener("abort", aborted, { once: true });

  // The session's clock advances with its input audio, so silence stands in for a microphone.
  const startMicrophone = () => {
    const startedAt = performance.now();
    let sent = 0;
    microphone = setInterval(() => {
      for (; sent * FRAME_MS <= performance.now() - startedAt; sent += 1) socket.send(SILENT_FRAME);
    }, FRAME_MS);
  };

  const receive = (event: Record<string, any>) => {
    if (event.type === "error") throw providerError(event);
    if (event.type === "session.closed") throw new Error("Voice preview session ended early");
    if (event.type === "session.started") {
      if (started) return;
      started = true;
      const echoed = event.session?.audio?.output?.voice;
      if ((echoed?.id ?? echoed) !== voice)
        throw new Error("Voice preview started with a different voice");
      return startMicrophone();
    }

    if (event.type === "session.output_audio.delta") audio.append(event.delta ?? event.audio);
    else if (event.type === "session.output_transcript.delta") {
      if (typeof event.delta === "string") transcript += event.delta;
      const spoken = sampleText(transcript);
      // Deltas may split a contraction, so check the prefix through the last complete word.
      const prefix = spoken.slice(0, spoken.lastIndexOf(" ") + 1);
      if (
        transcript.length > sample.line.length * 2 ||
        spoken.length > expected.length ||
        !expected.startsWith(prefix)
      )
        throw new Error("Voice preview said something else");
      complete = spoken === expected;
    } else return;

    if (started && complete && audio.ended) settle(() => resolve(audio.trimmed()));
  };

  socket.addEventListener("open", () => {
    if (settled) return socket.close();
    socket.send(
      JSON.stringify({ type: "session.start", session: sessionConfig(voice, style, sample) }),
    );
  });
  socket.addEventListener("message", ({ data }) => {
    let event: Record<string, any> | null;
    try {
      event = JSON.parse(String(data));
    } catch {
      return fail(new Error("Voice preview received an invalid event"));
    }
    if (settled) {
      if (event?.type === "session.closed") socket.close();
      return;
    }
    try {
      if (event) receive(event);
    } catch (error) {
      fail(error);
    }
  });
  socket.addEventListener("error", () => fail(new Error("Voice preview connection failed")));
  socket.addEventListener("close", () => fail(new Error("Voice preview connection closed early")));

  return promise;
}
