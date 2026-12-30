import { expect, test } from "bun:test";
import type { ErrandReview } from "@overseer/provider-openai";
import type { BookingCall } from "./booking-reader.ts";
import { callClock } from "./call-clock.ts";
import { Ledger } from "./ledger.ts";
import { FakeRealtime, OWNER_SYNTHETIC_NUMBER, phoneLine } from "./outbound-errand-fixture.ts";
import {
  paCalendarCreateEvent,
  paCalendarCreateEventToolName as saveEvent,
} from "./phone-calendar-tools.ts";
import { escalateToOwnerToolName } from "./phone-escalation-tool.ts";
import type { PhoneLinePassphraseStore } from "./phone-line-passphrase.ts";
import { ControlSocket, openCall, RecordingOperatorManager } from "./phone-runtime-fixture.ts";
import { createOperatorRuntime } from "./runtime.ts";
import { REDACTED_PASSPHRASE_MARKER } from "@overseer/protocol";
import { until } from "@overseer/test-support";

const venueNumber = "+34900111222";
const call = "phone-booking";
const day = new Date(Date.now() + 86_400_000).toISOString().slice(0, 10);
const slot = { title: "Mesa para dos", start: `${day}T20:00:00Z`, end: `${day}T21:30:00Z` };

/** An errand on the line in the real runtime, with the tools its operator was given. */
async function bookingOnTheLine(
  google?: Promise<void>,
  lastWords?: string[],
  review: ErrandReview = { verdict: "agreed", commitment: "made", evidence: 0 },
) {
  const sent: { start: { dateTime: string } }[] = [];
  const read: BookingCall[] = [];
  const calendar = paCalendarCreateEvent(
    { paCalendarId: "bookings@group.calendar.google.com" },
    {
      accessToken: async () => "token",
      fetch: async (_url, { method, body }) => {
        if (method !== "POST")
          return Response.json({ id: "bookings@group.calendar.google.com", accessRole: "owner" });
        const event = JSON.parse(String(body));
        sent.push(event);
        await google;
        return Response.json(event);
      },
    },
  );
  const ledger = new Ledger(":memory:");
  ledger.operatorDriver = "brain";
  // The outcome is then posted as it is.
  ledger.setOwnWriting(1, false);
  const settings = ledger.phoneLineSettings();
  ledger.setPhoneLineSettings(settings.revision, {
    ...settings,
    ownerPhoneNumbers: [OWNER_SYNTHETIC_NUMBER],
  });
  const operators = new RecordingOperatorManager();
  const realtime = Object.assign(new FakeRealtime(), { finishPhoneSpeech: async () => lastWords });
  const passphrase: Partial<PhoneLinePassphraseStore> = {
    hasPassphrase: async () => true,
    verifySpokenUtterance: async () => false,
    scrubPassphrase: async (text) => text.replaceAll("abracadabra", REDACTED_PASSPHRASE_MARKER),
  };
  const runtime = await createOperatorRuntime({
    ledger,
    operators,
    openAiRealtime: realtime,
    authenticate: () => ({ kind: "admin", ownedDesktop: true }),
    phoneLineControl: Object.assign(Object.create(phoneLine), {
      sessionDeviceId: () => "line",
      currentCallState: () => null,
      takeOverCall: async () => ({ ok: true }),
    }),
    phoneTimeZone: "Europe/Madrid",
    phoneCalendar: (_session, _settings, isAuthorized) => calendar.bind(isAuthorized),
    phoneCallControl: { endCall: async () => realtime.closeCall(call), async sendDtmf() {} },
    outboundResearchSources: {},
    // The request that it was saved with is never answered here.
    callWorkWaitMs: 1,
    phoneLinePassphrase: passphrase as PhoneLinePassphraseStore,
    judgeErrand: async () => review,
    readBooking: async (finished) => {
      read.push(finished);
      return { appointment: "settled", event: slot };
    },
  });
  const owner = await ControlSocket.open(`ws://127.0.0.1:${runtime.port!}/v1/control`);
  await owner.start("owner");
  const errand = await runtime.outboundErrands.executeOutboundErrand("owner", {
    goal: "Reserva una mesa para dos mañana a las ocho.",
    venueName: "Taberna del Mar",
    phoneNumber: venueNumber,
    mandate: { action: "transaction" },
    targetLanguage: "es-ES",
  });
  if (errand.status !== "dialing") throw new Error(JSON.stringify(errand));

  const phone = await ControlSocket.open(`ws://127.0.0.1:${runtime.port!}/v1/control`);
  const onPhone = {
    sessionChannel: "phone_call",
    callerNumber: venueNumber,
    callDirection: "outbound",
  } as const;
  await openCall(runtime, call, await phone.start(call, onPhone), onPhone);
  const said = (role: "user" | "assistant", text: string, startMs: number) =>
    runtime.recordVoiceTurn({
      voiceSessionId: call,
      providerSessionId: `rtc_${call}`,
      role,
      text,
      startMs,
    });
  said("user", "Perfecto, queda reservada para dos mañana a las ocho.", 1_000);
  await runtime.handleOpenAiFunctionCall({
    voiceSessionId: call,
    providerSessionId: `rtc_${call}`,
    providerCallId: "save",
    name: "delegate_to_operator",
    instruction: "Guarda la reserva en el calendario.",
  });
  await until(() => !!operators.operators[0]?.contexts[0]?.tools, "operator tools");
  const { contexts } = operators.operators[0]!;
  const reports = () =>
    ledger
      .replay("owner", 0)
      .events.flatMap((event) => (event.type === "AssistantTurnFinal" ? [event.payload.text] : []));
  return {
    sent,
    read,
    operatorGuidance: runtime.externalPhoneOperatorContext(call)!,
    voiceInstructions: realtime.created[0]!.persona.effectiveLiveInstructions,
    tools: contexts[0]!.tools!,
    reports,
    errands: ledger.phoneErrands,
    errandId: errand.errandId,
    takeOver: () =>
      fetch(`http://127.0.0.1:${runtime.port!}/v1/phone-line/active-call/take-over`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sessionId: call }),
      }),
    async hangUp() {
      said("assistant", "Muchas gracias, hasta mañana.", 2_000);
      const ended = await runtime.invokePhoneCallTool({
        sessionId: call,
        name: "end_phone_call",
        arguments: { reason: "Booked" },
      });
      expect(ended).toMatchObject({ ok: true, ended: true });
    },
    async report() {
      await until(() => reports().length > 0, "report");
      expect(reports()).toHaveLength(1);
      return reports()[0]!;
    },
    async [Symbol.asyncDispose]() {
      owner.close();
      phone.close();
      await runtime.close();
      ledger.close();
    },
  };
}

test("hanging up first still saves the booking once, and leaves the operator nothing of the line", async () => {
  await using booking = await bookingOnTheLine();
  await booking.hangUp();
  expect(await booking.report()).toContain("- Calendar: Event saved");
  expect(booking.sent.map(({ start }) => Date.parse(start.dateTime))).toEqual([
    Date.parse(slot.start),
  ]);
  expect(booking.read[0]!.turns.map(({ speaker }) => speaker)).toEqual(["venue", "assistant"]);

  const invoke = (name: string, args: unknown) =>
    booking.tools.invoke(name, args, { toolCallId: name });
  expect(await invoke(saveEvent, slot)).toMatchObject({
    kind: "denied",
    reason: expect.stringContaining("this saved nothing"),
  });
  for (const name of ["end_phone_call", "send_dtmf", escalateToOwnerToolName]) {
    expect(booking.tools.tools.map((tool) => tool.name)).toContain(name);
    expect(await invoke(name, {})).toMatchObject({ kind: "denied" });
  }
  // What the request still looks up for the owner is not of the line.
  expect(await invoke("list_reminders", {})).toMatchObject({ kind: "untrusted" });
  expect(booking.sent).toHaveLength(1);
});

test("both the voice and the operator know what day it is where the line is", async () => {
  await using booking = await bookingOnTheLine();
  const [today] = callClock(new Date(), "Europe/Madrid").split(" at ");
  for (const prompt of [booking.operatorGuidance, booking.voiceInstructions])
    expect(prompt).toMatch(
      new RegExp(`(?:It is now|Ahora es): ${today} at \\d\\d:\\d\\d, Europe/Madrid`, "u"),
    );
});

test("a save under way when she hangs up is reported by the call it belongs to", async () => {
  const google = Promise.withResolvers<void>();
  await using booking = await bookingOnTheLine(google.promise);
  const saving = booking.tools.invoke(saveEvent, slot, { toolCallId: "save" });
  await until(() => booking.sent.length > 0, "calendar request");
  await booking.hangUp();
  google.resolve();
  expect(await saving).toMatchObject({ kind: "untrusted", data: { start: slot.start } });
  expect(await booking.report()).toContain("- Calendar: Event saved");
  expect(booking.sent).toHaveLength(1);
});

test("the operator is told when a save under way at the hang-up got no answer", async () => {
  const google = Promise.withResolvers<void>();
  await using booking = await bookingOnTheLine(google.promise);
  const saving = booking.tools.invoke(saveEvent, slot, { toolCallId: "save" });
  await until(() => booking.sent.length > 0, "calendar request");
  await booking.hangUp();
  google.reject(new Error("connection lost"));
  expect(await saving).toMatchObject({ kind: "unavailable", unconfirmed: true });
});

test("the call and its errand go on while the venue waits, and no passphrase is passed on", async () => {
  await using booking = await bookingOnTheLine(undefined, ["Caller: Espero. abracadabra"]);
  const end = (args: object) =>
    booking.tools.invoke("end_phone_call", { reason: "Booked", ...args }, { toolCallId: "end" });
  expect(await end({})).toMatchObject({
    data: { ended: false, lastWords: [`Caller: Espero. ${REDACTED_PASSPHRASE_MARKER}`] },
  });
  expect(booking.reports()).toEqual([]);
  expect(await booking.tools.invoke(saveEvent, slot, { toolCallId: "save" })).toMatchObject({
    data: { start: slot.start },
  });

  expect(await end({ evenIfWaiting: true })).toMatchObject({ ok: true, ended: true });
  expect(await booking.report()).toContain("- Calendar: Event saved");
  expect(booking.sent).toHaveLength(1);
});

test("what the owner settles after they take a call over may have changed what was to change", async () => {
  const review: ErrandReview = { verdict: "changed", commitment: "none", evidence: 0 };
  await using booking = await bookingOnTheLine(undefined, undefined, review);
  const { errands, errandId } = booking;
  const { brief } = errands.getErrand(errandId)!;
  const toPutRight = "Mañana a las ocho no puede ser.";
  errands.updateErrand(errandId, {
    commitmentLocked: true,
    brief: { ...brief!, earlierCommitment: "made", toPutRight },
    updatedAt: new Date().toISOString(),
  });
  expect(await (await booking.takeOver()).json()).toMatchObject({ takenOver: true });
  await booking.report();
  expect(errands.getErrand(errandId)!.brief).toMatchObject({ toPutRight, checkStatusFirst: true });
});
