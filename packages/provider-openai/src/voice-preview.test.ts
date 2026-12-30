import { afterEach, expect, test } from "bun:test";
import { stoppedClock } from "@overseer/test-support/clock";
import type { CallLanguage } from "@overseer/protocol";
import { GIVE_UP_MS, until } from "@overseer/test-support";
import { LiveCreditsExhausted, LiveSessionRateLimit } from "./live-session-rate-limit.ts";
import { generateOpenAiVoicePreview } from "./voice-preview.ts";

const LINES: Record<CallLanguage, string> = {
  en: "The coffee’s ready, the sun’s out, and we’ve got the whole day to ourselves.",
  "it-IT": "Il caffè è pronto, c'è il sole e abbiamo tutta la giornata per noi.",
  "es-ES": "El café está listo, hace sol y tenemos todo el día para nosotras.",
};
const API_KEY = "sk-test-secret";
const BYTES_PER_MS = 48;

type Message = Record<string, any>;
type Send = (event: Message | string) => void;

const pcm = (ms: number, level = 0) =>
  Buffer.from(new Int16Array((ms * BYTES_PER_MS) / 2).fill(level).buffer);
const audio = (ms: number, level = 0) => ({
  type: "session.output_audio.delta",
  delta: pcm(ms, level).toString("base64"),
});
const caption = (delta: string) => ({ type: "session.output_transcript.delta", delta });

const servers: Array<{ stop(force?: boolean): unknown }> = [];
afterEach(() => {
  for (const server of servers.splice(0)) server.stop(true);
});

function provider(
  script: (send: Send, drop: () => void) => unknown,
  options: { started?: (session: Message) => Message; confirmClose?: boolean } = {},
) {
  const received: Message[] = [];
  const headers: Array<string | null> = [];
  const closed = Promise.withResolvers<void>();
  const listening = Promise.withResolvers<void>();
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request, self) {
      headers.push(request.headers.get("authorization"));
      return self.upgrade(request) ? undefined : new Response(null, { status: 400 });
    },
    websocket: {
      message(socket, raw) {
        const event = JSON.parse(String(raw)) as Message;
        received.push(event);
        const send: Send = (value) =>
          void socket.send(typeof value === "string" ? value : JSON.stringify(value));
        if (event.type === "session.start") {
          send({
            type: "session.started",
            session: options.started?.(event.session) ?? event.session,
          });
          script(send, () => socket.close());
        } else if (event.type === "session.input_audio.append") listening.resolve();
        else if (event.type === "session.close" && options.confirmClose !== false)
          send({ type: "session.closed", usage: { seconds: 6 } });
      },
      close: () => closed.resolve(),
    },
  });
  servers.push(server);
  return {
    url: `ws://127.0.0.1:${server.port}`,
    received,
    headers,
    closed: closed.promise,
    listening: listening.promise,
  };
}

const preview = (
  url: string,
  input: Partial<Parameters<typeof generateOpenAiVoicePreview>[0]> = {},
  timing: { timeoutMs?: number; closeGraceMs?: number } = {},
) =>
  generateOpenAiVoicePreview(
    { apiKey: API_KEY, voice: "marin", language: "en", style: "Keep the same accent.", ...input },
    { url, timeoutMs: GIVE_UP_MS, closeGraceMs: 50, ...timing },
  );

const speakLine =
  (line = LINES.en) =>
  (send: Send) => {
    send(audio(500));
    send(caption(line));
    send(audio(400, 3_000));
    send(audio(1_000));
  };

const failure = async (work: Promise<unknown>) => {
  const error = await work.then(
    () => undefined,
    (reason: unknown) => reason,
  );
  expect(error).toBeInstanceOf(Error);
  return error as Error;
};

test.each([
  ["en", "marin", "marin"],
  ["it-IT", "voice_italian", { id: "voice_italian" }],
  ["es-ES", "voice_custom_123", { id: "voice_custom_123" }],
] as const)("speaks the fixed %s line as %s on the call model", async (language, voice, sent) => {
  const live = provider(speakLine(LINES[language]));
  await preview(live.url, { voice, language });
  await live.closed;

  const [start, ...rest] = live.received;
  expect(live.headers).toEqual([`Bearer ${API_KEY}`]);
  expect(start).toMatchObject({
    type: "session.start",
    session: {
      model: "gpt-live-1.2",
      audio: { format: { type: "audio/pcm", rate: 24_000 }, output: { voice: sent } },
      store: false,
      delegation: { type: "client" },
    },
  });
  expect(start!.session.input).toHaveLength(1);
  expect(start!.session.instructions).toContain("Keep the same accent.");
  expect(start!.session.input[0].content[0].text).toContain(`"${LINES[language]}"`);
  expect(JSON.stringify(live.received)).not.toContain(API_KEY);
  expect(rest.at(-1)).toEqual({ type: "session.close" });
});

test("returns the whole line without the silence around it", async () => {
  const live = provider(speakLine());
  const sample = await preview(live.url);

  expect(sample).toBeInstanceOf(Uint8Array);
  expect(Buffer.from(sample)).toEqual(Buffer.concat([pcm(120), pcm(400, 3_000), pcm(300)]));
});

test("advances the session with silent 20 ms frames only", async () => {
  const frames = () => live.received.filter(({ type }) => type === "session.input_audio.append");
  const live = provider(async (send) => {
    await until(() => frames().length > 2, "the first frames");
    speakLine()(send);
  });
  await preview(live.url);

  for (const frame of frames()) expect(Buffer.from(frame.audio, "base64")).toEqual(pcm(20));
});

test("a pause between clauses does not end the sample", async () => {
  const live = provider((send) => {
    send(caption(LINES.en));
    send(audio(300, 3_000));
    send(audio(800));
    send(audio(300, -3_000));
    send(audio(1_000));
  });
  expect((await preview(live.url)).byteLength).toBe((300 + 800 + 300 + 300) * BYTES_PER_MS);
});

test("waits for a transcript that arrives after the audio", async () => {
  const live = provider((send) => {
    send(audio(400, 3_000));
    send(audio(1_500));
    send(caption("The coffee's ready, the sun's out, and we have got "));
    send(caption("the whole day to our"));
    send(caption("selves."));
  });
  expect((await preview(live.url)).byteLength).toBe(700 * BYTES_PER_MS);
});

test.each<[string, (send: Send, drop: () => void) => unknown, string]>([
  [
    "a line cut off mid-sentence",
    (send) => {
      send(caption("The coffee’s ready, the sun’s out,"));
      send(audio(400, 3_000));
      send(audio(2_000));
    },
    "timed out",
  ],
  [
    "a transcript with no audible speech",
    (send) => {
      send(caption(LINES.en));
      send(audio(2_000));
    },
    "timed out",
  ],
  [
    "speech that never stops",
    (send) => (send(caption(LINES.en)), send(audio(400, 3_000))),
    "timed out",
  ],
  ["extra words", (send) => send(caption(`Sure, here it is. ${LINES.en}`)), "something else"],
  [
    "the right ending on a different line",
    speakLine(LINES.en.replace("coffee", "tea")),
    "something else",
  ],
  ["too much audio", (send) => send(audio(15_001, 3_000)), "too long"],
  ["half a sample", (send) => send({ ...audio(20), delta: "AAAA" }), "invalid audio"],
  ["audio that is not base64", (send) => send({ ...audio(20), delta: "nope!" }), "invalid audio"],
  ["an unreadable event", (send) => send("{"), "invalid event"],
  [
    "a dropped connection",
    (send, drop) => {
      send(caption(LINES.en));
      send(audio(400, 3_000));
      drop();
    },
    "closed early",
  ],
  [
    "a session the provider ends",
    (send) => {
      send(audio(400, 3_000));
      send({ type: "session.closed" });
    },
    "ended early",
  ],
])("rejects %s", async (_name, script, message) => {
  using timers = stoppedClock();
  const live = provider(script);
  const failing = failure(preview(live.url, {}, { timeoutMs: 250 }));
  if (message === "timed out") {
    await until(() => live.received.length, "the session to start");
    await timers.pass(250);
  }
  expect((await failing).message).toContain(message);
  await live.closed;
});

test("rejects a session that starts with another voice", async () => {
  const live = provider(speakLine(), {
    started: () => ({ audio: { output: { voice: "marin" } } }),
  });
  const error = await failure(preview(live.url, { voice: "voice_custom_123" }));
  expect(error.message).toContain("different voice");
});

test("never stores audio if the provider did not confirm the requested voice", async () => {
  const live = provider(speakLine(), { started: () => ({}) });
  expect((await failure(preview(live.url))).message).toContain("different voice");
});

test("provider errors keep the code and drop the message", async () => {
  const live = provider((send) =>
    send({ type: "error", error: { code: "invalid_api_key", message: `Bad key ${API_KEY}` } }),
  );
  const error = await failure(preview(live.url));
  expect(error.message).toBe("Voice preview failed: invalid_api_key");
  expect(Bun.inspect(error)).not.toContain(API_KEY);
});

test("reports a provider rate limit as the shared error", async () => {
  const live = provider((send) => send({ type: "error", error: { code: "rate_limit_exceeded" } }));
  expect(await failure(preview(live.url))).toBeInstanceOf(LiveSessionRateLimit);
});

test("reports an account without credits as such", async () => {
  const error = { type: "insufficient_quota", code: "credit_balance_exhausted" };
  const live = provider((send) => send({ type: "error", error }));
  expect(await failure(preview(live.url))).toBeInstanceOf(LiveCreditsExhausted);
});

test("a refused connection does not leak the key", async () => {
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () => new Response(`Bad key ${API_KEY}`, { status: 401 }),
  });
  servers.push(server);
  const error = await failure(preview(`ws://127.0.0.1:${server.port}`));
  expect(error.message).toContain("connection");
  expect(Bun.inspect(error)).not.toContain(API_KEY);
});

test("aborting ends the session with the caller's reason", async () => {
  const live = provider(() => {});
  const abort = new AbortController();
  const work = failure(preview(live.url, { signal: abort.signal }));
  await live.listening;
  const reason = new Error("stopped");
  abort.abort(reason);

  expect(await work).toBe(reason);
  await live.closed;
  expect(live.received.at(-1)).toEqual({ type: "session.close" });
});

test("aborting while connecting opens no session", async () => {
  const live = provider(() => {});
  const abort = new AbortController();
  const work = failure(preview(live.url, { signal: abort.signal }));
  const reason = new Error("stopped");
  abort.abort(reason);

  expect(await work).toBe(reason);
  await Bun.sleep(50);
  expect(live.received).toEqual([]);
});

test("an aborted request never connects", async () => {
  const live = provider(() => {});
  const reason = new Error("stopped");
  expect(await failure(preview(live.url, { signal: AbortSignal.abort(reason) }))).toBe(reason);
  await Bun.sleep(20);
  expect(live.headers).toEqual([]);
});

test("closes the socket when the provider never confirms the close", async () => {
  const live = provider(speakLine(), { confirmClose: false });
  await preview(live.url);
  await live.closed;
  expect(live.received.filter(({ type }) => type === "session.close")).toHaveLength(1);
});
