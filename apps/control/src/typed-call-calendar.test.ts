/**
 * What the owner types during a call can be answered from the calendar that their phone shares with
 * it. On the real daemon runtime with scripted models.
 */
import { expect, setSystemTime, test } from "bun:test";
import { voiceTurnId } from "@overseer/protocol";
import { until } from "@overseer/test-support";
import { stoppedClock } from "@overseer/test-support/clock";
import { enrollPhone, outcomes, useBrainDaemon } from "./brain-driver-daemon.ts";
import { task } from "./brain-driver-fixture.ts";
import { callCalendarTool } from "./call-calendars.ts";
import { googleCalendarRead } from "./google-calendar-read.ts";
import type { Realtime } from "./outbound-errand-fixture.ts";
import { FakePhoneRealtime } from "./phone-runtime-fixture.ts";
import { openAiCall } from "./runtime-fixture.ts";
import type { OperatorRuntimeOptions } from "./runtime.ts";
import { recordedSources } from "./source-labels.ts";
import { CARDS, type Step, startTypedWork } from "./typed-work-fixture.ts";

useBrainDaemon();

const PHONE = "pocket";
const COMPUTER = "mac";
const ASKED = "When does my pottery class start tomorrow?";
const READ: Step = [callCalendarTool.name];
const tomorrow = new Date(Date.now() + 86_400_000).toISOString().slice(0, 10);
const LISTED = `${tomorrow} 19:00 – ${tomorrow} 20:30 · Pottery class`;
const at = (time: string) => `${tomorrow}T${time}:00Z`;
const pottery = (start = "19:00", endExclusive = "20:30") => ({
  title: "Pottery class",
  allDay: false,
  start: at(start),
  endExclusive: at(endExclusive),
});

/** The owner on a call on their phone, with one thread for the chat and one for calls. */
async function onCall(options: Partial<OperatorRuntimeOptions> = {}) {
  const notes: Parameters<NonNullable<Realtime["noteWatch"]>>[0][] = [];
  const told: string[] = [];
  const realtime = Object.assign(new FakePhoneRealtime(), {
    noteWatch: (given: (typeof notes)[number]) => notes.push(given) > 0,
    addBackground({ brief, onSent }: Parameters<NonNullable<Realtime["addBackground"]>>[0]) {
      told.push(brief);
      onSent?.();
    },
  });
  const work = await startTypedWork(
    (ledger) => ({
      ...options,
      openAiRealtime: realtime,
      revokeAndroidDevice: (deviceId) => ledger.revokeAndroidDevice(deviceId),
    }),
    { isOn: true },
  );
  enrollPhone(work.ledger, "device");
  const voiceCallId = crypto.randomUUID();
  const phone = await work.owner(PHONE, "device", {
    ...CARDS,
    callCalendar: 1,
    voiceCallId,
    callDevice: { kind: "phone", name: "Fixture", timeZone: "UTC" },
  });
  const { epoch } = phone.socket;
  const callOf = async (method: "POST" | "DELETE") => {
    const call = { sessionId: PHONE, connectionEpoch: epoch, voiceCallId };
    const from = { "x-client-id": "android:device" };
    expect((await openAiCall(work.runtime, method, call, from)).status).toBe(200);
  };
  await callOf("POST");
  const send = (sent: object) =>
    phone.socket.send({
      type: "call.calendar",
      sessionId: PHONE,
      connectionEpoch: epoch,
      timeZone: "UTC",
      ...sent,
    });
  /** Returns once the daemon has it, as it takes what a connection sends in turn. */
  const share = async (sent: object) => {
    send(sent);
    await phone.say(crypto.randomUUID(), "Hello", [], []);
  };
  const type = async (steps: Step[], from = PHONE) => {
    const { say } = from === PHONE ? phone : await work.owner(from);
    const id = crypto.randomUUID();
    const requests = await say(id, ASKED, [], steps);
    return { id, requests, first: requests[0]!, last: requests.at(-1)!.text };
  };
  return {
    ...work,
    work,
    notes,
    /** What the voice was told of the owner's day, all in one. */
    told: () => told.join("\n"),
    phone,
    send,
    share,
    type,
    hangUp: () => callOf("DELETE"),
  };
}

test("a question typed on a call is answered from the calendar that the call has", async () => {
  const { share, type, work, notes } = await onCall();
  await share({ events: [pottery()] });
  const { id, first, last } = await type([READ, { says: "It starts at 19:00." }]);
  expect(first.tools).toContain(callCalendarTool.name);
  expect(first.text).toContain("own tools (calendar shared with the call");
  expect(first.text).not.toMatch(/(Out of|cannot) reach[^.]*calendar/u);
  // It is there to be looked up, and not in every request.
  expect(first.text).not.toContain("Pottery class");
  expect(last).toContain(LISTED);
  expect(recordedSources(work.ledger.database, PHONE, `task-${id}`)).toEqual([
    { kind: "calendar" },
  ]);
  expect(notes.findLast(({ key }) => key === `typed:${id}`)).toMatchObject({
    brief: expect.stringContaining("What it wrote: It starts at 19:00."),
    sources: [{ kind: "calendar" }],
  });
});

test("so is one that they type on their computer meanwhile", async () => {
  const { share, type } = await onCall();
  await share({ events: [pottery()] });
  const { last } = await type([READ, { says: "At 19:00." }], COMPUTER);
  expect(last).toContain(LISTED);
});

test("it reads what the phone shares by then", async () => {
  using timers = stoppedClock();
  const { share, type, work, phone, send, told } = await onCall();
  await share({ events: [pottery()] });
  send({ events: [pottery("18:15")] });
  // The daemon spaces out the changes that it takes from a phone.
  await timers.until(() => told().includes("18:15"));
  const moved = await type([READ, { says: "At 18:15." }]);
  expect(moved.last).toContain(LISTED.replace("19:00", "18:15"));

  // It stops sharing while the question waits for its thread.
  const release = work.holdRequests();
  work.followInChat([READ, { says: "I cannot see it any more." }]);
  const before = work.requests.length;
  phone.socket.send({ ...task(PHONE, phone.socket.epoch, "asked", ASKED), source: "android" });
  await until(() => work.state("asked"));
  send({ shared: false, events: [] });
  await until(() => told().includes("No longer available"));
  release();
  await until(() => work.state("asked") === "completed");
  const [asked, answered] = work.requests.slice(before);
  expect(asked!.tools).toContain(callCalendarTool.name);
  expect(answered!.text).toContain("The device has stopped sharing its calendar");
  const { first } = await type([{ says: "I cannot see it." }]);
  expect(first.tools).not.toContain(callCalendarTool.name);
});

test("it says which of them another calendar has moved since", async () => {
  const google = {
    summary: "Pottery class",
    status: "confirmed",
    start: { dateTime: at("19:00") },
    end: { dateTime: at("20:30") },
  };
  // The call looks a day and a half ahead in that calendar, so the class is on the same day.
  setSystemTime(Date.parse(at("08:00")));
  try {
    const { share, type, work, told } = await onCall({
      googleCalendarRead: googleCalendarRead("workshop@example.invalid", async () => ({
        structuredContent: { summary: "Workshop", events: [google] },
      })),
    });
    await share({ events: [pottery()] });
    google.start.dateTime = at("18:15");
    // The call asks that calendar again after two minutes, once the owner speaks.
    setSystemTime(Date.parse(at("08:03")));
    work.runtime.sceneSpeechStarted({
      voiceSessionId: PHONE,
      providerSessionId: `rtc_${PHONE}`,
      basis: "voice",
    });
    await until(() => told().includes("Pottery class (was: "));
    const { last } = await type([READ, { says: "At 18:15." }]);
    expect(last).toContain(`${LISTED} (since moved or cancelled in another calendar`);
  } finally {
    setSystemTime();
  }
});

test("they can hang up before it is answered", async () => {
  const { share, work, phone, hangUp } = await onCall();
  await share({ events: [pottery()] });
  const release = work.holdRequests();
  work.followInChat([READ, { says: "At 19:00." }]);
  phone.socket.send({ ...task(PHONE, phone.socket.epoch, "asked", ASKED), source: "android" });
  await until(() => work.state("asked"));
  await hangUp();
  release();
  await until(() => outcomes(work.ledger, PHONE).some(({ taskId }) => taskId === "task-asked"));
  expect(work.requests.at(-1)!.text).toContain(LISTED);
});

test("a later question does not get it, nor does what they asked for aloud", async () => {
  const { share, type, work, hangUp } = await onCall();
  await share({ events: [pottery()] });
  const { epoch } = (await work.owner(COMPUTER)).socket;
  const called = await openAiCall(work.runtime, "POST", {
    sessionId: COMPUTER,
    connectionEpoch: epoch,
  });
  expect(called.status).toBe(200);
  for (const sessionId of [PHONE, COMPUTER]) {
    const before = work.requests.length;
    const done = outcomes(work.ledger, sessionId).length;
    const leg = `rtc_${sessionId}`;
    const turnId = voiceTurnId(leg, "user", 1_000);
    const { connectionEpoch } = work.ledger.currentSessionConnection(sessionId)!;
    work.ledger.appendEvent(sessionId, connectionEpoch, {
      eventId: turnId,
      source: "openai",
      ingestionPolicy: "eligible",
      type: "UserTurnFinal",
      payload: { turnId, text: ASKED },
    });
    await work.runtime.handleOpenAiFunctionCall({
      voiceSessionId: sessionId,
      providerSessionId: leg,
      providerCallId: crypto.randomUUID(),
      name: "delegate_to_operator",
      instruction: ASKED,
    });
    // The next one is only taken once this one is through.
    await until(() => outcomes(work.ledger, sessionId).length > done);
    expect(work.requests[before]!.tools).not.toContain(callCalendarTool.name);
  }

  await hangUp();
  const { first } = await type([{ says: "I cannot see it." }]);
  expect(first.tools).not.toContain(callCalendarTool.name);
});

test("a phone that was removed takes its calendar along", async () => {
  const { share, work } = await onCall();
  await share({ events: [pottery()] });
  const { socket } = await work.owner(COMPUTER);
  const release = work.holdRequests();
  work.followInChat([READ, { says: "I cannot see it any more." }]);
  socket.send({ ...task(COMPUTER, socket.epoch, "asked", ASKED), source: "desktop" });
  await until(() => work.state("asked"));
  const url = `http://127.0.0.1:${work.runtime.port}/v1/android/devices/device`;
  expect((await fetch(url, { method: "DELETE" })).status).toBe(200);
  release();
  await until(() => outcomes(work.ledger, COMPUTER).length > 0);
  const { text, tools } = work.requests.at(-1)!;
  expect(tools).toContain(callCalendarTool.name);
  expect(text).toContain("The device has stopped sharing its calendar");
  expect(text).not.toContain("Pottery class");
});
