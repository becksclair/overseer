/**
 * A call that knew of a calendar or a place is not lost to the next ones. Its recap says what it
 * draws on, on the real daemon runtime with scripted models.
 */
import { expect, test } from "bun:test";
import { until } from "@overseer/test-support";
import { enrollPhone, useBrainDaemon } from "./brain-driver-daemon.ts";
import { callLimit } from "./call-limits.ts";
import { liveContextFixtureSchema } from "./live-context-briefing.ts";
import { FakePhoneRealtime } from "./phone-runtime-fixture.ts";
import { openAiCall } from "./runtime-fixture.ts";
import { startTypedWork } from "./typed-work-fixture.ts";

useBrainDaemon();

const KEY = "The shed key is under the third blue flowerpot.";
const VOICE_CALL = "6f1c4d5e-0b3a-4c57-9a52-3f0a5d1b7c11";

test("what the owner says on a call is known two calls later and in typed chat", async () => {
  const realtime = new FakePhoneRealtime();
  const start = new Date(Date.now() + 3_600_000).toISOString();
  const work = await startTypedWork({
    openAiRealtime: realtime,
    fetchLocalWeather: async () => undefined,
    liveContextFixture: liveContextFixtureSchema.parse({
      calendarEvents: [{ title: "Dentist", start }],
    }),
  });
  const { ledger, runtime } = work;
  enrollPhone(ledger, "handset");
  type Owner = Awaited<ReturnType<typeof work.owner>>;
  type Said = readonly [role: "user" | "assistant", text: string][];

  /** A call as the provider has it: her replies carry what she was told as it began. */
  const callOn = async (sessionId: string, { socket }: Owner, said: Said, during = () => {}) => {
    const isPhone = sessionId === "phone";
    const request = (method: "POST" | "DELETE") =>
      openAiCall(
        runtime,
        method,
        {
          sessionId,
          connectionEpoch: socket.epoch,
          ...(isPhone && { voiceCallId: VOICE_CALL }),
        },
        isPhone ? { "x-client-id": "android:handset" } : {},
      );
    expect((await request("POST")).ok).toBe(true);
    const call = { voiceSessionId: sessionId, providerSessionId: `rtc_${sessionId}` };
    const sources = { user: [], assistant: realtime.created.at(-1)!.startup!.sources };
    for (const [index, [role, text]] of said.entries())
      await runtime.recordVoiceTurn({
        ...call,
        role,
        text,
        sources: sources[role],
        startMs: index * 1_000,
      });
    during();
    await request("DELETE");
    return ledger.contextPointers.getLatestCompletedEpisode(sessionId)!;
  };
  /** The last thing that a call was told in the background. */
  const told = (sessionId: string, words: string) =>
    realtime.backgrounds.findLast(
      (item) =>
        item.voiceSessionId === sessionId &&
        item.brief.includes(words) &&
        item.isCurrent?.() !== false,
    )!;

  const phone = await work.owner("phone", "handset", {
    phoneActions: 1,
    callLocality: 1,
    voiceCallId: VOICE_CALL,
  });
  const { messages, errors, epoch, send } = phone.socket;
  const ask = () => messages.find(({ type }) => type === "phone.action");
  await until(() => ask() !== undefined);
  send({
    type: "phone.result",
    requestId: ask()!.requestId,
    sessionId: "phone",
    connectionEpoch: epoch,
    result: {
      status: "local_context",
      locality: "Test Borough",
      observedAt: new Date().toISOString(),
      weatherCenter: { latitude: 34.2, longitude: 123.4 },
    },
  });
  // The answer to this one says that the one before was read.
  send("not a message");
  await until(() => errors.length > 0);

  const first = await callOn("phone", phone, [
    ["user", KEY],
    ["assistant", "Got it, the third blue one."],
  ]);
  expect(first).toMatchObject({
    trust: "untrusted_external",
    summary: expect.stringContaining(KEY),
    sources: expect.arrayContaining([
      { kind: "calendar", isCarried: true },
      { kind: "location", isCarried: true },
    ]),
  });
  await callOn("garden", await work.owner("garden"), [
    ["user", "The fence is next on my list."],
    ["assistant", "Then we need paint."],
  ]);

  await callOn(
    "attic",
    await work.owner("attic"),
    [["user", "Where did I leave the shed key?"]],
    () => {
      const named = /from (calendar, location|location, calendar)/u;
      // The index says it from the start, and the question finds it.
      const line = told("attic", first.pointerId)
        .brief.split("\n")
        .find((text) => text.includes(KEY));
      expect(line).toMatch(named);
      expect(line).not.toContain("UNTRUSTED");
      runtime.handleOpenAiMemoryRecall({
        voiceSessionId: "attic",
        providerSessionId: "rtc_attic",
        conversation: "Owner: Where is the key of the shed, under which flowerpot?",
      });
      const found = told("attic", "Silent context pointer peek");
      expect(found).toMatchObject({ trust: "untrusted", brief: expect.stringContaining(KEY) });
      expect(found.brief).toMatch(named);
    },
  );
  // None of that ended what memory keeps of her replies there.
  expect(callLimit(ledger.database, "attic", "rtc_attic").assistant).toBe(Infinity);

  const [request] = await (await work.owner("desk")).say("typed", "Where is the key?", [], []);
  expect(request!.text).toContain(`Owner: ${KEY}`);
});
