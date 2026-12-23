import { expect, test } from "bun:test";
import type { EventEnvelope, OwningClientSession, Provider } from "@overseer/protocol";
import { AndroidThreadConnection } from "./thread-connection.ts";
import { AndroidVoiceLifecycle } from "./voice-lifecycle.ts";

function owner(
  sessionId: string,
  connectionEpoch: number,
  provider: Provider = "openai",
): OwningClientSession {
  return {
    type: "session",
    owner: "android",
    recipientId: "android:test",
    sessionId,
    connectionEpoch,
    provider,
    threadGeneration: 1,
    contextEpoch: 1,
    persona: { id: "sky", displayName: "Sky", revision: 1 },
    livePersona:
      provider === "openai"
        ? { provider, voice: "alloy" }
        : { provider, voice: "Kore", systemInstruction: "Test", promptHash: "a".repeat(64) },
  };
}
function readyEvent(session: OwningClientSession, sequence: number): EventEnvelope {
  return {
    type: "SessionReady",
    protocolVersion: 1,
    sessionId: session.sessionId,
    connectionEpoch: session.connectionEpoch,
    provider: session.provider,
    sequence,
    eventId: crypto.randomUUID(),
    createdAt: new Date().toISOString(),
    source: "system",
    ingestionPolicy: "eligible",
    payload: { owner: "android", resumed: true },
  };
}

const noop = async () => {};
test("reopening a ready conversation preserves its control connection", async () => {
  const thread = new AndroidThreadConnection();
  const session = owner("one", 1);
  const opened = thread.connect({ ...session, mode: "resume", afterSequence: 0 }, noop);
  thread.acceptSession(session);
  thread.acceptEvent(readyEvent(session, 1), false);
  await opened;

  const resumed: string[] = [];
  const connect = async (mode: "resume", target: { sessionId: string }) =>
    resumed.push(`${mode} ${target.sessionId}`);
  await thread.resumeIfNeeded(session, connect);
  expect(resumed).toEqual([]);
  await thread.resumeIfNeeded(owner("two", 1), connect);
  thread.disconnect();
  await thread.resumeIfNeeded(session, connect);
  expect(resumed).toEqual(["resume two", "resume one"]);
});

test("a silent thread waits for replay and resumes without projecting the same item twice", async () => {
  const thread = new AndroidThreadConnection();
  const original = owner("one", 1);
  const next = owner("one", 2);
  const opened = thread.connect({ ...original, mode: "resume", afterSequence: 0 }, noop);
  expect(thread.confirmedSessionId).toBeUndefined();
  expect(thread.acceptSession(owner("wrong", 1))).toBeFalse();
  expect(thread.acceptSession(original)).toBeTrue();
  expect(thread.acceptEvent(readyEvent(original, 1), true)).toBeTrue();
  expect(thread.ready).toBeFalse();
  expect(thread.acceptEvent(readyEvent(original, 2), false)).toBeTrue();
  await expect(opened).resolves.toEqual(original);
  thread.disconnect();
  expect(thread.confirmedSessionId).toBe("one");
  const resumed = thread.connect({ ...next, mode: "resume", afterSequence: thread.sequence }, noop);
  expect(thread.confirmedSessionId).toBe("one");
  thread.acceptSession(next);
  expect(thread.acceptEvent(readyEvent(original, 2), true)).toBeFalse();
  thread.acceptEvent(readyEvent(next, 3), false);
  await expect(resumed).resolves.toEqual(next);
  expect(thread.sequence).toBe(3);
});

test("only a fresh Gemini voice epoch waits for its matching context", async () => {
  const thread = new AndroidThreadConnection();
  const text = owner("two", 1, "gemini");
  const voice = owner("two", 2, "gemini");
  const silent = thread.connect({ ...text, mode: "start", afterSequence: 0 }, noop);
  thread.acceptSession(text);
  thread.acceptEvent(readyEvent(text, 1), false);
  await expect(silent).resolves.toEqual(text);
  const media = thread.connect({ ...voice, mode: "resume", afterSequence: 1 }, noop, true);
  thread.acceptSession(voice);
  thread.acceptEvent(readyEvent(voice, 2), false);
  thread.acceptGeminiContext(text);
  expect(thread.ready).toBeFalse();
  thread.acceptGeminiContext(voice);
  await expect(media).resolves.toEqual(voice);
});

test("switching threads rejects a pending handshake and ignores its late events", async () => {
  const thread = new AndroidThreadConnection();
  const first = owner("old", 2);
  const second = owner("new", 1);
  const opening = thread.connect({ ...first, mode: "resume", afterSequence: 10 }, noop);
  const replacement = thread.connect({ ...second, mode: "start", afterSequence: 0 }, noop);
  expect(thread.acceptSession(first)).toBeFalse();
  thread.acceptSession(second);
  expect(thread.acceptEvent(readyEvent(first, 11), false)).toBeFalse();
  thread.acceptEvent(readyEvent(second, 1), false);
  await expect(opening).rejects.toThrow("replaced");
  await expect(replacement).resolves.toEqual(second);
});

test("a denied microphone opens no media and leaves the call idle", async () => {
  const voice = new AndroidVoiceLifecycle(() => {});
  let started = false;
  await expect(
    voice.start(
      async () => {
        throw new Error("denied");
      },
      async () => {
        started = true;
      },
      noop,
    ),
  ).rejects.toThrow("denied");
  expect(started).toBeFalse();
  expect(voice.phase).toBe("idle");
});

test("two hangups during startup release once and fence the late media callback", async () => {
  const voice = new AndroidVoiceLifecycle(() => {});
  const media = Promise.withResolvers<void>();
  const attached = Promise.withResolvers<void>();
  let released = 0;
  const release = async () => {
    released++;
  };
  const started = voice.start(
    noop,
    async () => {
      attached.resolve();
      await media.promise;
    },
    release,
  );
  await attached.promise;
  await Promise.all([voice.end(release), voice.end(release)]);
  media.resolve();
  await expect(started).rejects.toThrow("cancelled");
  expect(voice.phase).toBe("idle");
  expect(released).toBe(1);
});
