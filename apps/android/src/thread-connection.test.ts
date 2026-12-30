import { expect, test } from "bun:test";
import { ownClock } from "@overseer/test-support/clock";
import type { EventEnvelope, OwningClientSession, VoiceProvider } from "@overseer/protocol";
import { deviceSceneActivity, deviceScenes } from "./device-scenes.ts";
import { AndroidThreadConnection } from "./thread-connection.ts";
import { AndroidVoiceLifecycle } from "./voice-lifecycle.ts";

ownClock();

function owner(
  sessionId: string,
  connectionEpoch: number,
  provider: VoiceProvider = "openai",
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
    livePersona: { provider, voice: "alloy" },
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
test("scene taps use the active connection once, even when the message came from elsewhere", async () => {
  const thread = new AndroidThreadConnection();
  const source = { sessionId: "desk", eventId: "reply" };
  const id = crypto.randomUUID();
  const select = { type: "select" as const, id, revision: 2, itemId: "two" };
  const requests: unknown[] = [];
  const reply = Promise.withResolvers<unknown>();
  const request = deviceScenes(
    thread,
    async (body) => {
      requests.push(body);
      return reply.promise;
    },
    () => false,
  );
  await expect(request({ id }, undefined, source)).rejects.toThrow("unavailable");
  const session = owner("phone", 7);
  const opened = thread.connect({ ...session, mode: "start", afterSequence: 0 }, noop);
  thread.acceptSession(session);
  thread.acceptEvent(readyEvent(session, 1), false);
  await opened;
  await expect(request({ id })).rejects.toThrow("unavailable");
  await request({ type: "layout", id, revision: 2, items: [] }, undefined, source);
  const sent = request(select, undefined, source);
  thread.disconnect();
  reply.resolve({ ok: true });
  await expect(sent).rejects.toThrow("changed");
  expect(requests).toEqual([{ sessionId: "phone", connectionEpoch: 7, source, input: select }]);
});

test("who waits for the thread gets it after any number of tries, and hears when it is given up", async () => {
  const thread = new AndroidThreadConnection();
  const waiting = thread.whenReady();
  const connect = (epoch: number) => {
    const session = owner("phone", epoch);
    const opened = thread.connect({ ...session, mode: "resume", afterSequence: 0 }, noop);
    return { session, opened };
  };

  const lost = connect(1);
  thread.disconnect();
  await expect(lost.opened).rejects.toThrow();

  const { session, opened } = connect(2);
  thread.acceptSession(session);
  thread.acceptEvent(readyEvent(session, 1), false);
  await opened;
  expect((await waiting).connectionEpoch).toBe(2);
  expect((await thread.whenReady()).connectionEpoch).toBe(2);

  thread.disconnect();
  const givenUp = thread.whenReady();
  thread.forget();
  await expect(givenUp).rejects.toThrow("closed");
});

test("the chat hears when the connection is ready and each time it is gone", async () => {
  const heard: string[] = [];
  const thread = new AndroidThreadConnection({
    onReady: ({ sessionId, connectionEpoch }) => heard.push(`${sessionId} ${connectionEpoch}`),
    onLost: () => heard.push("lost"),
  });
  const session = owner("one", 1);
  const opened = thread.connect({ ...session, mode: "start", afterSequence: 0 }, noop);
  thread.acceptSession(session);
  thread.acceptEvent(readyEvent(session, 1), true);
  expect(heard).toEqual(["lost"]);
  thread.acceptEvent(readyEvent(session, 2), false);
  await opened;
  expect(heard).toEqual(["lost", "one 1"]);
  // A native reconnect begins here, too, and what other devices add until it is ready is missed.
  const again = owner("one", 2);
  const reopened = thread.connect({ ...again, mode: "resume", afterSequence: 2 }, noop);
  expect(heard).toEqual(["lost", "one 1", "lost"]);
  thread.acceptSession(again);
  thread.acceptEvent(readyEvent(again, 3), false);
  await reopened;
  thread.forget();
  expect(heard).toEqual(["lost", "one 1", "lost", "one 2", "lost"]);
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

test("mobile scenes observe coverage, call activity and a fresh connection after refusal", () => {
  const state = { connection: owner("phone", 7), onCall: false, covered: false };
  const activity = deviceSceneActivity(() => ({ ...state }));
  const initial = activity.read();
  const updates: unknown[] = [];
  const stop = activity.subscribe(() => updates.push(activity.read()));
  activity.update();
  expect(activity.read()).toBe(initial);
  let wakes = 0;
  const unsubscribe = activity.onConversationChange(() => wakes++);
  activity.received("TaskProgress");
  activity.received("SessionReady");
  expect(wakes).toBe(0);
  for (const type of [
    "UserTurnFinal",
    "AssistantTurnFinal",
    "TaskDisplay",
    "TaskAccepted",
    "TaskCompleted",
    "TaskFailed",
    "TaskCancelled",
  ] as const) {
    activity.received(type);
  }
  unsubscribe();
  activity.received("TaskDisplay");
  expect(wakes).toBe(7);
  expect(activity.read()).toBe(initial);
  for (const change of [
    { covered: true },
    { covered: false },
    { onCall: true },
    { connection: owner("phone", 8) },
  ]) {
    Object.assign(state, change);
    activity.update();
    expect(updates.at(-1)).toEqual(state);
  }
  stop();
  state.onCall = false;
  activity.update();
  expect(updates).toHaveLength(4);
  for (const code of ["HTTP_401", "HTTP_403"]) expect(activity.refused({ code })).toBe(true);
  for (const code of ["HTTP_502", "HTTP_503", "TRANSPORT_ERROR"])
    expect(activity.refused({ code })).toBe(false);
});
