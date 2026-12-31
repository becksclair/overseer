import { expect, test } from "bun:test";
import { createErrandJudge, type ErrandJudge } from "@overseer/provider-openai";
import { until } from "@overseer/test-support";
import { phonesForCallsToolName } from "./outbound-errand.ts";
import { enrollPhone } from "./main-conversation-fixture.ts";
import { NUMBER, voiceLine } from "./voice-line-fixture.ts";

/** What the owner reads of a call depends on how far it got and on who ended it. */

type Line = Awaited<ReturnType<typeof voiceLine>>;
const RETRIES = { maxRetryAttempts: 2 } as const;

const reported = (line: Line) => until(() => line.inbox()[0], "the report of the errand");
const attempt = (line: Line, errandId: string) =>
  line.ledger.phoneErrands.listAttempts(errandId).at(-1)!;
const ending = (line: Line, errandId: string) =>
  line.ledger.phoneErrands.callEnding(attempt(line, errandId).phoneSessionId!);

/** A reviewer with this verdict, which keeps what it was given to read. */
function reviewer(verdict: "menu" | "unheard" | "voicemail", commitment?: "made") {
  const read: Array<Parameters<ErrandJudge>[0]> = [];
  const judge: ErrandJudge = async (call) => {
    read.push(call);
    return { verdict, commitment, evidence: call.turns.length - 1 };
  };
  return { judge, read };
}

type Voice = Awaited<ReturnType<Line["connectVoice"]>>;

/** The voice service closes the voice. */
async function dropVoice(line: Line, voice: Voice) {
  line.service.sidebands.at(-1)!.emit({ type: "session.closed" });
  await voice.settled();
}

async function pickedUp(line: Line, policy?: typeof RETRIES) {
  const errand = await line.placeErrand(policy);
  expect(errand.status).toBe("dialing");
  await line.cellular("dialing");
  await line.cellular("active");
  const voice = await line.connectVoice();
  expect(voice.status).toBe(200);
  return { errand, voice };
}

test("a call that only met a phone menu was picked up, and the owner reads how far it got", async () => {
  const { judge, read } = reviewer("menu");
  const line = await voiceLine({ judge });
  const { errand, voice } = await pickedUp(line);
  voice.said("they", "For bookings press one.");
  await voice.press("1");
  await voice.press("4");
  voice.said("they", "All our lines are busy. Please hold.");
  await voice.leave();
  await line.cellular("ended", "outbound", { callEnd: { rang: true, cause: "remote" } });

  const report = await reported(line);
  expect(report.title).toBe("Bar Alba — only a phone menu");
  expect(report.summary).toContain("nobody came on the line. I pressed 2 keys.");
  expect(report.summary).toContain("Please hold.");
  expect(report.summary).toContain("They hung up.");
  expect(read[0]).toMatchObject({
    keysPressed: 2,
    actions: {
      endedBy: "other_side",
      keypad: Array.from({ length: 2 }, () => ({ count: 1, result: "sent", sentAs: "unknown" })),
    },
  });
  expect(attempt(line, errand.errandId)).toMatchObject({
    connected: true,
    outcomeClassification: "unanswered",
  });
  expect(ending(line, errand.errandId)).toMatchObject({
    by: "other_side",
    voiceClosedBy: "phone",
    spokenTurns: 0,
    keysPressed: 2,
  });
});

for (const outcome of ["menu", "voicemail"])
  test(`an unsuccessful transfer to ${outcome} keeps the authorized retry`, async () => {
    const choices: Record<string, string> = {
      outcome,
      evidence: "turn_0",
      phone_task: "navigate",
      performed: "yes",
      navigation: "no",
    };
    const judge = createErrandJudge({
      apiKey: "fixture",
      fetch: (async (_, opts) => {
        const { questions } = JSON.parse(String(opts?.body));
        return Response.json({
          answers: questions.map(({ name }: { name: string }) => ({
            choice: choices[name] ?? "none",
            confidence: 1,
          })),
        });
      }) as typeof fetch,
    });
    const line = await voiceLine({ judge });
    const errand = await line.runtime.outboundErrands.executeOutboundErrand("owner", {
      policy: RETRIES,
      goal: "Get through to the night desk.",
      venueName: "Bar Alba",
      phoneNumber: NUMBER,
    });
    await line.cellular("dialing");
    await line.cellular("active");
    const voice = await line.connectVoice();
    await voice.press("1");
    voice.said(
      "they",
      outcome === "menu"
        ? "The night desk is closed. Press one to try again."
        : "Please leave a message.",
    );
    await voice.leave();
    await line.cellular("ended", "outbound", { callEnd: { cause: "remote" } });
    await reported(line);
    expect(attempt(line, errand.errandId).outcomeClassification).toBe("unanswered");
    expect(line.ledger.phoneErrands.getErrand(errand.errandId)).toMatchObject({
      state: "scheduled_retry",
      nextRetryAt: expect.any(String),
    });
  });

test("a completed hangup request does not override the phone when the other side got there first", async () => {
  const { judge, read } = reviewer("menu");
  const line = await voiceLine({ judge });
  const { errand, voice } = await pickedUp(line);
  voice.said("they", "Please stay on the line.");
  const answer = await line.runtime.invokePhoneCallTool({
    sessionId: voice.sessionId,
    name: "end_phone_call",
    arguments: { reason: "Stop waiting." },
  });
  expect(answer).toMatchObject({ ok: true });
  await line.cellular("ended", "outbound", { callEnd: { cause: "remote", hungUpBy: "service" } });
  await reported(line);
  expect(read[0]?.actions).toMatchObject({ endedBy: "other_side", hangup: "completed" });
  expect(read[0]?.assistantHangupReason).toBeUndefined();
  expect(ending(line, errand.errandId)?.by).toBe("other_side");
});

test("the reviewer gets her account of a cut-off greeting separately from what was said", async () => {
  const reason = "Reached voicemail. The owner asked me to hang up.";
  const greeting = "You've reached Bar Alba. We're away from the phone";
  let evidence: unknown;
  const judge = createErrandJudge({
    apiKey: "fixture",
    fetch: (async (_, opts) => {
      const { input, questions } = JSON.parse(String(opts?.body));
      evidence = JSON.parse(input.at(-1).content[0].text);
      return Response.json({
        answers: questions.map(({ name }: { name: string }) => ({
          choice: name === "outcome" ? "voicemail" : "none",
          confidence: 1,
        })),
      });
    }) as typeof fetch,
  });
  const line = await voiceLine({ judge });
  const { errand, voice } = await pickedUp(line);
  voice.said("they", greeting);
  await line.runtime.invokePhoneCallTool({
    sessionId: voice.sessionId,
    name: "end_phone_call",
    arguments: { reason },
  });
  await line.cellular("ended", "outbound", { callEnd: { cause: "local", hungUpBy: "service" } });
  const report = await reported(line);
  expect(evidence).toMatchObject({
    assistantHangupReason: reason,
    actions: { endedBy: "assistant", hangup: "completed" },
    assistantOnTheCall: { turnsSpoken: 0 },
    turns: [{ index: 0, speaker: "venue", text: greeting }],
  });
  expect(report.summary).toContain("Reached voicemail");
  expect(report.summary).not.toContain(reason);
  expect(JSON.stringify(ending(line, errand.errandId))).not.toContain(reason);
});

test("a person who came on after the menu and heard nothing is not reported as a menu", async () => {
  const { judge } = reviewer("unheard");
  const line = await voiceLine({ judge });
  const { errand, voice } = await pickedUp(line);
  voice.said("they", "For bookings press one.");
  await voice.press("1");
  voice.said("they", "Good morning, Bar Alba. Hello? Is anybody there?");
  await voice.leave();
  await line.cellular("ended");

  const report = await reported(line);
  expect(report.title).toBe("Bar Alba — failed");
  expect(report.summary).toContain("Somebody came on the line, but I said nothing to them");
  expect(report.summary).toContain("Is anybody there?");
  expect(report.summary).toContain("The phone did not say who ended the call.");
  expect(attempt(line, errand.errandId)).toMatchObject({
    connected: true,
    outcomeClassification: "failed",
  });
});

test("a voice service that drops the call is not taken for the other side", async () => {
  const { judge } = reviewer("menu");
  const line = await voiceLine({ judge });
  const { errand, voice } = await pickedUp(line);
  voice.said("they", "For bookings press one.");
  await voice.press("1");
  await dropVoice(line, voice);
  // They hear nothing more and hang up.
  await line.cellular("ended", "outbound", { callEnd: { rang: true, cause: "remote" } });

  const { summary } = await reported(line);
  expect(summary).toContain("My voice connection failed during the call.");
  expect(summary).not.toContain("They hung up.");
  expect(ending(line, errand.errandId)).toMatchObject({ by: "voice", voiceClosedBy: "provider" });
});

test("a voice that closes because the call is over did not end it", async () => {
  // An older app says that the call is over, but not why.
  const { judge } = reviewer("menu");
  const old = await voiceLine({ judge });
  const first = await pickedUp(old);
  first.voice.said("they", "For bookings press one.");
  await old.cellular("ended");
  await dropVoice(old, first.voice);
  await first.voice.leave();
  expect((await reported(old)).summary).toContain("The phone did not say who ended the call.");
  expect(ending(old, first.errand.errandId)).toMatchObject({ by: "unknown" });

  // The phone lets go of the voice before it says that the call is over.
  const line = await voiceLine({ judge });
  const { errand, voice } = await pickedUp(line);
  voice.said("they", "For bookings press one.");
  voice.socket.close();
  await until(() => !line.runtime.appConnected(voice.sessionId), "the phone to leave");
  line.service.sidebands.at(-1)!.emit({ type: "session.closed" });
  await line.cellular("ended", "outbound", { callEnd: { rang: true, cause: "remote" } });
  expect((await reported(line)).summary).toContain("They hung up.");
  expect(ending(line, errand.errandId)).toMatchObject({ by: "other_side" });
});

test("a booking by recording is not taken for a voicemail and made again", async () => {
  const { judge } = reviewer("voicemail", "made");
  const line = await voiceLine({ judge });
  const { errand, voice } = await pickedUp(line, RETRIES);
  voice.said("they", "Your table for two is booked. Goodbye.");
  await voice.leave();
  await line.cellular("ended", "outbound", { callEnd: { rang: true, cause: "remote" } });

  expect((await reported(line)).summary).toContain("Your table for two is booked.");
  expect(errand.now()).toMatchObject({ state: "uncertain", commitmentLocked: true });
});

test("a voicemail says what it was and from which phone she called", async () => {
  const { judge } = reviewer("voicemail");
  const line = await voiceLine({ judge });
  const { voice } = await pickedUp(line);
  voice.said("they", "Bar Alba. We open at six. Leave a message.");
  await voice.leave();
  // This phone cannot name the number, and still says who hung up.
  await line.cellular("ended", "outbound", {
    callerNumber: null,
    callEnd: { rang: true, cause: "remote" },
  });

  const { summary } = await reported(line);
  expect(summary).toContain("We open at six.");
  expect(summary).toContain("They hung up.");
  expect(summary).toContain("Called from:");
});

const noSound = (line: Line, callId: string) =>
  line.phones.alerted("line", {
    eventType: "companion_native_audio_attach_failed",
    deviceId: "line",
    role: "outbound_companion",
    callId,
    failureReasons: ["native_audio_attach_failed"],
    actionableAlerts: [],
    timestamp: new Date().toISOString(),
  });

test("late news of an earlier call says nothing of this one", async () => {
  const { judge } = reviewer("menu");
  const line = await voiceLine({ judge });
  await line.placeErrand();
  noSound(line, "cell-0");
  await line.cellular("dialing");
  await line.cellular("active");
  const voice = await line.connectVoice();
  noSound(line, "cell-0");
  voice.said("they", "For bookings press one.");
  await voice.leave();
  await line.cellular("ended");
  const report = await until(
    () => line.inbox().find(({ title }) => title.startsWith("Bar Alba")),
    "the report of the errand",
  );
  expect(report.title).toBe("Bar Alba — only a phone menu");
});

test("a phone that has no sound on the call says so, whoever hangs up in the end", async () => {
  const line = await voiceLine();
  const { errand, voice } = await pickedUp(line);
  voice.said("she", "Hello, I would like to book a table.");
  noSound(line, "cell-1");
  await voice.leave();
  await line.cellular("ended", "outbound", { callEnd: { cause: "remote" } });

  const report = await until(
    () => line.inbox().find(({ title }) => title.startsWith("Bar Alba")),
    "the report of the errand",
  );
  expect(report.summary).toStartWith("They picked up, but I could not speak");
  expect(attempt(line, errand.errandId).connected).toBe(true);
  expect(ending(line, errand.errandId)).toMatchObject({ by: "voice" });
});

test("a call that the network ended before it rang never got through, and is not tried again", async () => {
  const line = await voiceLine();
  const errand = await line.placeErrand(RETRIES);
  await line.cellular("dialing");
  await line.cellular("ended", "outbound", {
    callEnd: { rang: false, disconnectCause: 65, networkCause: 31 },
  });

  const report = await reported(line);
  expect(report.title).toBe("Bar Alba — never got through");
  expect(report.summary).toContain("out of credit");
  expect(report.summary).toContain("not certain");
  expect(report.summary).toContain("Called from:");
  expect(errand.now()).toMatchObject({ state: "unanswered" });
  expect(attempt(line, errand.errandId).connected).toBe(false);
});

test("a call that the owner ended while it rang is not tried again unasked", async () => {
  const line = await voiceLine();
  const errand = await line.placeErrand(RETRIES);
  await line.cellular("dialing");
  await line.cellular("ended", "outbound", {
    callEnd: { rang: true, cause: "local", hungUpBy: "owner" },
  });
  const report = await reported(line);
  expect(report.title).toBe("Bar Alba — you ended the call");
  expect(report.summary).toContain("I will not ring again unless you ask me to.");
  expect(errand.now()).toMatchObject({ state: "unanswered" });
});

test("nor is one that they ended in a phone menu", async () => {
  const { judge } = reviewer("menu");
  const line = await voiceLine({ judge, locale: "es-ES" });
  const errand = await line.placeErrand(RETRIES);
  await line.cellular("dialing");
  await line.cellular("active");
  const voice = await line.connectVoice();
  voice.said("they", "For bookings press one.");
  await voice.press("1");
  await voice.leave();
  await line.cellular("ended", "outbound", { callEnd: { cause: "local", hungUpBy: "owner" } });

  expect((await reported(line)).summary).toContain("Terminaste tú la llamada.");
  expect(ending(line, errand.errandId)).toMatchObject({ by: "owner", voiceClosedBy: "phone" });
  expect(errand.now()).toMatchObject({ state: "unanswered" });
});

test("nor one that was hung up on this side by nobody that the phone can name", async () => {
  const line = await voiceLine();
  const errand = await line.placeErrand(RETRIES);
  await line.cellular("dialing");
  await line.cellular("ended", "outbound", { callEnd: { rang: true, cause: "canceled" } });
  expect((await reported(line)).summary).toContain("hung up on this side");
  expect(errand.now()).toMatchObject({ state: "unanswered" });
});

test("a voice that fails before she spoke still passes on what they said", async () => {
  const line = await voiceLine();
  const { voice } = await pickedUp(line);
  voice.said("they", "Bar Alba. We are closed until Monday.");
  await dropVoice(line, voice);
  await line.cellular("ended", "outbound", { callEnd: { rang: true, cause: "remote" } });
  const { summary } = await reported(line);
  expect(summary).toStartWith("They picked up, but I could not speak");
  expect(summary).toContain("The last I heard: “Bar Alba. We are closed until Monday.”");
});

test("news of the sound counts also before the phone has said that it is dialling", async () => {
  const line = await voiceLine({ dialedAs: "cell-1" });
  await line.placeErrand();
  noSound(line, "cell-1");
  await line.cellular("dialing");
  await line.cellular("active");
  const voice = await line.connectVoice();
  await voice.leave();
  await line.cellular("ended", "outbound", { callEnd: { cause: "remote" } });
  const report = await until(
    () => line.inbox().find(({ title }) => title.startsWith("Bar Alba")),
    "the report of the errand",
  );
  expect(report.summary).toStartWith("They picked up, but I could not speak");
});

test("a call that they ended from Overseer is theirs too", async () => {
  const { judge } = reviewer("menu");
  const line = await voiceLine({ judge });
  const { errand, voice } = await pickedUp(line, RETRIES);
  voice.said("they", "For bookings press one.");
  line.errands.ownerEndsCall(voice.sessionId);
  await voice.leave();
  // The phone only knows of the command.
  await line.cellular("ended", "outbound", { callEnd: { cause: "local", hungUpBy: "service" } });

  expect((await reported(line)).summary).toContain("You ended the call.");
  expect(ending(line, errand.errandId)).toMatchObject({ by: "owner" });
  expect(errand.now()).toMatchObject({ state: "unanswered" });
});

test("a phone that hung up for want of sound says so, before and after somebody picked up", async () => {
  const ringing = await voiceLine();
  const errand = await ringing.placeErrand(RETRIES);
  await ringing.cellular("dialing");
  await ringing.cellular("ended", "outbound", { callEnd: { rang: true, hungUpBy: "app" } });
  expect((await reported(ringing)).summary).toContain("may have picked up at that moment");
  expect(errand.now()).toMatchObject({ state: "unanswered" });

  const line = await voiceLine();
  const call = await pickedUp(line);
  await call.voice.leave();
  await line.cellular("ended", "outbound", { callEnd: { cause: "local", hungUpBy: "app" } });
  expect((await reported(line)).summary).toStartWith("They picked up, but I could not speak");
  expect(ending(line, call.errand.errandId)).toMatchObject({ by: "voice" });
});

test("a number that rang out is tried again", async () => {
  const line = await voiceLine();
  const errand = await line.placeErrand(RETRIES);
  await line.cellular("dialing");
  await line.cellular("ended", "outbound", { callEnd: { rang: true } });
  expect((await reported(line)).summary).toStartWith("It rang, and nobody picked up.");
  expect(errand.now()).toMatchObject({ state: "scheduled_retry" });
});

test("an app that says nothing of the end leaves it open whether it rang", async () => {
  const line = await voiceLine({ locale: "es-ES" });
  await line.placeErrand();
  await line.cellular("dialing");
  await line.cellular("ended");
  expect((await reported(line)).summary).toContain("no se sabe si llegó a sonar");
});

/** The line at home, and next to it the owner's own phone, which is off. */
async function twoPhones() {
  const line = await voiceLine({ wakeWaitMs: 1 });
  enrollPhone(line.ledger, "own");
  line.ledger.database.run(
    "UPDATE phone_line_settings SET default_outbound_device_role = 'outbound_companion'",
  );
  line.bridge.configureDevices({
    fullLineDeviceId: "line",
    outboundCompanionDeviceId: "own",
    defaultOutboundDeviceRole: "outbound_companion",
  });
  const call = (targetDeviceRole?: "full_line" | "outbound_companion") =>
    line.errands.executeOutboundErrand("owner", {
      goal: "Book a table for two",
      venueName: "Bar Alba",
      phoneNumber: NUMBER,
      policy: RETRIES,
      targetDeviceRole,
    });
  const dials = () => line.phone.commands.filter(({ type }) => type === "place_call").length;
  return { line, call, dials };
}

test("a phone that is off is named, and the other one does not call in its place", async () => {
  const { line, call, dials } = await twoPhones();
  const tools = (trustTier: "owner" | "external_phone") =>
    line.errands
      .bindOwnerTool({
        sessionId: "owner",
        isCurrent: () => true,
        getPolicyContext: () => ({ trustTier }),
      })
      .invoke(phonesForCallsToolName, {}, { toolCallId: "look" });
  expect(await tools("owner")).toEqual({ kind: "result", phones: line.phones.list() });
  expect(await tools("external_phone")).toMatchObject({ kind: "denied" });

  expect(await call("outbound_companion")).toMatchObject({
    status: "unavailable",
    reason: expect.stringContaining("no other phone was used"),
    phones: [
      { targetDeviceRole: "full_line", readiness: expect.any(String) },
      { targetDeviceRole: "outbound_companion", readiness: "not_ready" },
    ],
  });
  // Nor if she left the choice to what the owner set up.
  expect(await call()).toMatchObject({ status: "unavailable" });
  expect(dials()).toBe(0);
});

test("a later try goes out from the phone that the first one did", async () => {
  const { line, call, dials } = await twoPhones();
  const errand = await call("full_line");
  expect(errand).toMatchObject({ status: "dialing", phone: { targetDeviceRole: "full_line" } });
  await line.cellular("dialing");
  await line.cellular("ended", "outbound", { callEnd: { rang: true } });
  await reported(line);
  await line.cellular("idle");

  line.clock.ahead += 24 * 60 * 60_000;
  await line.errands.processScheduledWork();
  expect(dials()).toBe(2);
  expect(line.errands.getErrand(errand.errandId)).toMatchObject({ state: "dialing" });
});

test("a call that waited for opening hours keeps the phone that it went out from", async () => {
  const line = await voiceLine();
  const day = 24 * 60 * 60_000;
  const errand = await line.placeErrand({
    ...RETRIES,
    businessHoursWindow: {
      timezone: "UTC",
      openMinuteOfDay: 0,
      closeMinuteOfDay: 24 * 60,
      daysOfWeek: [new Date(Date.now() + 2 * day).getUTCDay()],
    },
  });
  expect(errand.now()).toMatchObject({ state: "scheduled_retry" });
  const phone = () => line.ledger.phoneErrands.phoneOf(errand.errandId);
  expect(phone()).toBeUndefined();

  line.clock.ahead = Date.parse(errand.now()!.nextRetryAt!) + 60_000 - Date.now();
  await line.errands.processScheduledWork();
  expect(errand.now()).toMatchObject({ state: "dialing" });
  expect(phone()).toBe("full_line");
});

test("the owner reads that a menu did not take her keys, unless it went on after that", async () => {
  for (const { locale, outcomes, has, lacks } of [
    { outcomes: ["refused"], has: "The menu did not accept what I pressed.", lacks: "again" },
    {
      outcomes: ["refused", "refused"],
      has: "The menu did not accept what I pressed, and trying again did not help.",
    },
    {
      locale: "es-ES",
      outcomes: ["refused", "refused"],
      has: "El menú no aceptó lo que pulsé, y volver a intentarlo no sirvió.",
    },
    { outcomes: ["refused", "another"], has: "I pressed one key.", lacks: "did not accept" },
  ] as const satisfies Array<{
    locale?: "es-ES";
    outcomes: string[];
    has: string;
    lacks?: string;
  }>) {
    let next: string | undefined;
    let asked = 0;
    let answered = 0;
    /** The last words are read only once the voice has left. */
    const left = Promise.withResolvers<void>();
    const line = await voiceLine({
      judge: reviewer("menu").judge,
      ...(locale && { locale }),
      judgePhoneMenu: async () => {
        const verdict = { next, key: "none", confidence: 0.9, lineConfidence: 0.9 };
        asked += 1;
        if (asked > outcomes.length) await left.promise;
        // Counts once the call has heard of it too.
        setImmediate(() => (answered += 1));
        return { ...verdict, line: "machine" };
      },
    });
    const { voice } = await pickedUp(line);
    voice.said("they", "For bookings press one.");
    await until(() => answered === 1, "the first reading of the menu");
    for (const [index, outcome] of outcomes.entries()) {
      // A menu can go on by itself after it has turned a key down.
      if (outcome === "refused") await voice.press("1");
      next = outcome;
      voice.said("they", " For bookings press one.");
      await until(() => asked === index + 2, "the next reading");
      if (index + 1 < outcomes.length) await until(() => answered === asked, "its answer");
    }
    await voice.leave();
    left.resolve();
    await until(() => answered === asked, "the reading of the last words");
    await line.cellular("ended", "outbound", { callEnd: { rang: true, cause: "remote" } });

    const { summary } = await reported(line);
    expect(summary).toContain(has);
    if (lacks) expect(summary).not.toContain(lacks);
  }
});
