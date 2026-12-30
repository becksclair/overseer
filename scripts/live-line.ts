/**
 * One GPT-Live session driven from a script, with no app and no second session. The other side is a
 * set of clips, so it costs half of a call between two voices. Nothing on it can react to her: use
 * it to hear how she says something, never to judge a conversation.
 */
import { formatOpenAiLiveVoice } from "../packages/protocol/src/index.ts";
import { EAR_SAMPLE_RATE_HZ as RATE, wav } from "../packages/provider-openai/src/code-ear.ts";

const BYTES_PER_MS = (RATE * 2) / 1_000;
const FRAME_MS = 20;
/** Quieter than this is not speech. */
const AUDIBLE = 400;

export type LiveSession = {
  instructions: string;
  /** A built-in voice, or the ID of a custom one. */
  voice: string;
  opening?: string;
  /** How quickly she takes her turn. */
  eagerness?: "low" | "medium" | "high";
  /** Gets everything the session sends but audio, with the clock of the session at that moment. */
  onEvent?: (event: Record<string, unknown>, atMs: number) => void;
};

/** Grows as audio is written to it, and is silent wherever nothing was. */
class Track {
  private pcm = Buffer.alloc(60_000 * BYTES_PER_MS);
  endMs = 0;

  write(atMs: number, clip: Uint8Array) {
    const at = Math.round(atMs) * BYTES_PER_MS;
    const end = at + clip.byteLength;
    if (end > this.pcm.length)
      this.pcm = Buffer.concat([this.pcm, Buffer.alloc(Math.max(this.pcm.length, end))]);
    this.pcm.set(clip, at);
    this.endMs = Math.max(this.endMs, end / BYTES_PER_MS);
  }

  slice(fromMs: number, toMs: number) {
    const [from, to] = [fromMs, toMs].map((ms) => Math.max(0, Math.round(ms)) * BYTES_PER_MS);
    const clip = Buffer.alloc(Math.max(0, to! - from!));
    this.pcm.copy(clip, 0, from!, to!);
    return clip;
  }
}

/** Where the last sound in a chunk is, in milliseconds from its start. */
function lastSoundMs(chunk: Buffer): number | undefined {
  for (let at = chunk.length - 2; at >= 0; at -= 2)
    if (Math.abs(chunk.readInt16LE(at)) > AUDIBLE) return at / BYTES_PER_MS;
}

export class LiveLine {
  private readonly caller = new Track();
  private readonly assistant = new Track();
  private readonly words: { at: number; text: string }[] = [];
  private queue: Uint8Array = new Uint8Array();
  private frames = 0;
  private microphone: ReturnType<typeof setInterval> | undefined;
  private failure: Error | undefined;
  /** When she was last heard, on the session's clock. */
  lastSpokeMs = 0;

  private constructor(private readonly socket: WebSocket) {}

  static async open(
    { instructions, voice, opening, eagerness = "low", onEvent }: LiveSession,
    apiKey: string,
  ) {
    const socket = new WebSocket("wss://api.openai.com/v1/live/sessions", {
      headers: { authorization: `Bearer ${apiKey}` },
    } as never);
    const line = new LiveLine(socket);
    const started = Promise.withResolvers<void>();
    const fail = (message: string) => {
      line.failure ??= new Error(message);
      started.reject(line.failure);
    };
    const timer = setTimeout(() => fail("The live session did not start within 20 s"), 20_000);
    socket.addEventListener("error", () => fail("The live session's connection failed"));
    socket.addEventListener("close", ({ code, reason }) =>
      fail(`The live session closed: ${code} ${reason}`),
    );
    socket.addEventListener("open", () =>
      socket.send(
        JSON.stringify({
          type: "session.start",
          session: {
            model: "gpt-live-1.2",
            instructions,
            speech_eagerness: eagerness,
            store: false,
            delegation: { type: "client" },
            audio: {
              format: { type: "audio/pcm", rate: RATE },
              output: { voice: formatOpenAiLiveVoice(voice) },
            },
            ...(opening && {
              input: [
                {
                  type: "message",
                  role: "developer",
                  content: [{ type: "input_text", text: opening }],
                },
              ],
            }),
          },
        }),
      ),
    );
    socket.addEventListener("message", ({ data }) => {
      const event = JSON.parse(String(data)) as Record<string, unknown>;
      if (event.type !== "session.output_audio.delta") onEvent?.(event, line.clockMs);
      if (event.type === "error") fail(`The live session: ${JSON.stringify(event.error)}`);
      else if (event.type === "session.started") started.resolve();
      else if (event.type === "session.output_audio.delta") line.hear(event);
      else if (event.type === "session.output_transcript.delta")
        line.words.push({
          at: typeof event.start_ms === "number" ? event.start_ms : line.clockMs,
          text: String(event.delta ?? ""),
        });
    });
    try {
      await started.promise;
    } catch (error) {
      socket.close();
      throw error;
    } finally {
      clearTimeout(timer);
    }
    line.listen();
    return line;
  }

  private hear(event: Record<string, unknown>) {
    const chunk = Buffer.from(String(event.delta ?? ""), "base64");
    const at = typeof event.start_ms === "number" ? event.start_ms : this.assistant.endMs;
    this.assistant.write(at, chunk);
    const sound = lastSoundMs(chunk);
    if (sound !== undefined) this.lastSpokeMs = Math.max(this.lastSpokeMs, at + sound);
  }

  /** The session's clock runs on the audio it is sent, so silence is sent too. */
  private listen() {
    const startedAt = performance.now();
    this.microphone = setInterval(() => {
      for (; this.clockMs <= performance.now() - startedAt; this.frames += 1) {
        const frame = Buffer.alloc(FRAME_MS * BYTES_PER_MS);
        frame.set(this.queue.subarray(0, frame.length));
        this.queue = this.queue.subarray(frame.length);
        this.caller.write(this.clockMs, frame);
        this.send({ type: "session.input_audio.append", audio: frame.toString("base64") });
      }
    }, FRAME_MS);
  }

  /** Milliseconds of the session so far, which is what it is billed by. */
  get clockMs() {
    return this.frames * FRAME_MS;
  }

  send(event: Record<string, unknown>) {
    if (this.failure) throw this.failure;
    this.socket.send(JSON.stringify(event));
  }

  /** Plays a clip of 24 kHz mono PCM16 into the call and waits for its end. */
  async play(clip: Uint8Array) {
    this.queue = clip;
    await this.until(() => !this.queue.length);
  }

  /** Waits until `done`, and gives up quietly after `timeoutMs`. */
  async until(done: () => boolean, timeoutMs = Infinity) {
    const from = this.clockMs;
    while (!done()) {
      if (this.failure) throw this.failure;
      if (this.clockMs - from >= timeoutMs) return false;
      await Bun.sleep(FRAME_MS);
    }
    return true;
  }

  said(fromMs: number, toMs = Infinity) {
    return this.words
      .filter(({ at }) => at >= fromMs && at < toMs)
      .map(({ text }) => text)
      .join("")
      .trim();
  }

  voice(fromMs: number, toMs: number) {
    return this.assistant.slice(fromMs, toMs);
  }

  /** Both sides, the clips on the left and her on the right. */
  recording(): Blob {
    const endMs = Math.max(this.clockMs, this.assistant.endMs);
    const [left, right] = [this.caller.slice(0, endMs), this.assistant.slice(0, endMs)];
    const both = Buffer.alloc(left.length * 2);
    for (let at = 0; at < left.length; at += 2) {
      left.copy(both, at * 2, at, at + 2);
      right.copy(both, at * 2 + 2, at, at + 2);
    }
    return wav(both, 2);
  }

  close() {
    clearInterval(this.microphone);
    // Whatever its end says is no failure of the call.
    this.failure ??= new Error("The live session was closed");
    if (this.socket.readyState === WebSocket.OPEN)
      this.socket.send(JSON.stringify({ type: "session.close" }));
    this.socket.close();
  }
}
