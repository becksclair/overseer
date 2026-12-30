import { expect, test } from "bun:test";
import type { ErrandJudge } from "@overseer/provider-openai";
import { until } from "@overseer/test-support";
import { phonesForCallsToolName } from "./outbound-errand.ts";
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
function reviewer(verdict: "menu" | "unheard") {
  const read: Array<Parameters<ErrandJudge>[0]> = [];
  const judge: ErrandJudge = async (call) => {
    read.push(call);
    return { verdict, evidence: call.turns.length - 1 };
  };
  return { judge, read };
}

async function pickedUp(line: Line) {
  const errand = await line.placeErrand();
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
  expect(read[0]).toMatchObject({ keysPressed: 2 });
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
  line.service.sidebands.at(-1)!.emit({ type: "session.closed" });
  await voice.settled();
  await line.cellular("ended");

  expect((await reported(line)).summary).toContain("My voice connection closed first.");
  expect(ending(line, errand.errandId)).toMatchObject({ by: "unknown", voiceClosedBy: "provider" });
});

test("a phone that has no sound on the call says so, whoever hangs up in the end", async () => {
  const line = await voiceLine();
  const { errand, voice } = await pickedUp(line);
  voice.said("she", "Hello, I would like to book a table.");
  line.phones.alerted("line", {
    eventType: "companion_native_audio_attach_failed",
    deviceId: "line",
    role: "outbound_companion",
    callId: "cell-1",
    failureReasons: ["native_audio_attach_failed"],
    actionableAlerts: [],
    timestamp: new Date().toISOString(),
  });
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
