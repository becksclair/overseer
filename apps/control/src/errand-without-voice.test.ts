import { expect, test } from "bun:test";
import { until } from "@overseer/test-support";
import { type Refusal, REFUSALS, voiceLine } from "./voice-line-fixture.ts";

/** An errand says what became of its call, also when the voice never came onto the line. */

const MUTE = "They picked up, but I could not speak, so they heard nothing from me.";
const HOUR = 3_600_000;

async function dialed(line: Awaited<ReturnType<typeof voiceLine>>) {
  const errand = await line.placeErrand();
  expect(errand.status).toBe("dialing");
  await line.cellular("dialing");
  return errand;
}

const reported = (line: Awaited<ReturnType<typeof voiceLine>>) =>
  until(() => line.inbox()[0], "the report of the errand");

test.each(Object.keys(REFUSALS) as Refusal[])(
  "says that the venue heard nothing when the voice is turned down (%s)",
  async (refusal) => {
    const line = await voiceLine();
    line.service.refusal = refusal;
    const errand = await dialed(line);
    await line.cellular("active");
    expect((await line.connectVoice()).status).toBeGreaterThanOrEqual(400);
    await line.cellular("ended");

    const report = await reported(line);
    expect(report).toMatchObject({ title: "Bar Alba — failed", priority: "high" });
    expect(report.summary).toStartWith(MUTE);
    expect(errand.now()).toMatchObject({
      state: "failed",
      activePhoneSessionId: null,
      commitmentLocked: false,
    });
  },
);

test("says so in the owner's language", async () => {
  const line = await voiceLine({ locale: "es-ES" });
  line.service.refusal = "credit";
  await dialed(line);
  await line.cellular("active");
  await line.connectVoice();
  await line.cellular("ended");
  expect((await reported(line)).summary).toStartWith(
    "Contestaron, pero no pude hablar, así que no oyeron nada de mí.",
  );
});

test("a voice that is turned down after it was connected ends with the call", async () => {
  const line = await voiceLine();
  const errand = await dialed(line);
  await line.cellular("active");
  const voice = await line.connectVoice();
  expect(voice.status).toBe(200);
  line.service.sidebands[0]!.emit({
    type: "session.closed",
    error: { code: "insufficient_quota" },
  });
  await voice.settled();
  expect(errand.now()?.state).toBe("active");

  await line.cellular("ended");
  expect((await reported(line)).summary).toStartWith(MUTE);
  expect(errand.now()?.state).toBe("failed");
});

test("a call that ends before the phone asked for a voice is over", async () => {
  const line = await voiceLine();
  const errand = await dialed(line);
  await line.cellular("active");
  await line.cellular("ended");
  expect((await reported(line)).summary).toStartWith(MUTE);
  expect(errand.now()?.state).toBe("failed");
});

test("a call that ends while its voice is still being connected is over", async () => {
  const line = await voiceLine();
  const answer = Promise.withResolvers<void>();
  line.service.hold = answer.promise;
  line.service.refusal = "outage";
  const errand = await dialed(line);
  await line.cellular("active");
  const voice = line.connectVoice();
  await until(() => line.service.asked === 1, "the request for a voice");
  await line.cellular("ended");
  expect(errand.now()?.state).toBe("active");

  answer.resolve();
  await voice;
  expect((await reported(line)).summary).toStartWith(MUTE);
  expect(errand.now()?.state).toBe("failed");
});

test("the end of a call that names no number ends its errand too", async () => {
  const line = await voiceLine();
  const nameless = { callerNumber: null };
  const answer = Promise.withResolvers<void>();
  line.service.hold = answer.promise;
  line.service.refusal = "outage";
  const errand = await dialed(line);
  await line.cellular("active", "outbound", nameless);
  const voice = line.connectVoice();
  await until(() => line.service.asked === 1, "the request for a voice");
  await line.cellular("ended", "outbound", nameless);
  answer.resolve();
  await voice;
  expect((await reported(line)).summary).toStartWith(MUTE);
  expect(errand.now()?.state).toBe("failed");
});

test("the phone can try again for as long as the venue is on the line", async () => {
  const line = await voiceLine();
  line.service.refusal = "outage";
  const errand = await dialed(line);
  await line.cellular("active");
  await line.connectVoice();
  line.clock.ahead = HOUR;
  await line.errands.processScheduledWork();
  expect(errand.now()?.state).toBe("dialing");

  line.service.refusal = undefined;
  expect((await line.connectVoice()).status).toBe(200);
  expect(errand.now()?.state).toBe("active");
  expect(line.inbox()).toEqual([]);
});

test("a call that nobody answers stays unanswered", async () => {
  const line = await voiceLine();
  const errand = await dialed(line);
  await line.cellular("ended");
  await until(() => errand.now()?.state === "unanswered", "the end of the errand");
});

test("a dial of which the phone never said anything more does not stay open", async () => {
  const line = await voiceLine();
  const errand = await line.placeErrand();
  line.clock.ahead = HOUR;
  await line.errands.processScheduledWork();
  const report = await reported(line);
  expect(report.title).toBe("Bar Alba — Call not confirmed");
  expect(report.summary).toContain("may have been placed");
  expect(errand.now()?.state).toBe("uncertain");
});
