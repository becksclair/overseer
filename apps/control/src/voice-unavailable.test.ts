import { expect, onTestFinished, setSystemTime, test } from "bun:test";
import type { VoiceTrouble } from "@overseer/protocol";
import { until } from "@overseer/test-support";
import { Ledger } from "./ledger.ts";
import { OpenAiChecks, OUTAGE_AFTER_MS } from "./openai-checks.ts";
import { PhoneLineControlBridge } from "./phone-line-control.ts";
import { NUMBER, type Refusal, REFUSALS, voiceLine } from "./voice-line-fixture.ts";
import { VoiceWatch } from "./voice-watch.ts";

/** What the phone line does while no voice can start, and what the owner hears of it. */

type Line = Awaited<ReturnType<typeof voiceLine>>;
const HOUR = 3_600_000;
const RINGS = 2;

const delays = ({ phone }: Line) => phone.settings.map(({ answerRingDelay }) => answerRingDelay);
/** Waits until the phone has been told the number of rings, or 0 to leave calls alone. */
const isTold = (line: Line, rings: number) =>
  until(() => delays(line).at(-1) === rings, `${rings} rings on the phone`);
const kinds = ({ phone }: Line) => phone.commands.map(({ type }) => type);
const hungUp = (line: Line) =>
  until(() => kinds(line).includes("end_call"), "the end of the call on the phone");
/** Whatever the phone was told before has reached it by the end of this. */
async function caughtUp(line: Line) {
  const told = delays(line).length;
  line.bridge.notifySettingsUpdated(line.ledger.phoneLineSettings());
  await until(() => delays(line).length > told, "the settings once more");
}
const notices = (line: Line) =>
  line.inbox().filter(({ title }) => /assistant can|asistente (no puede|vuelve)/.test(title));

const REASONS = {
  credit: "The OpenAI account has no credit left.",
  key: "OpenAI refuses the API key.",
  outage: "OpenAI is not answering.",
};

test.each(["credit", "key"] as const)(
  "lets calls ring from the first refusal until OpenAI takes a request again (%s)",
  async (trouble) => {
    const line = await voiceLine();
    await isTold(line, RINGS);
    line.service.refusal = trouble;
    await line.judge();
    await isTold(line, 0);
    await line.judge();
    expect(line.ledger.phoneLineSettings().answerRingDelay).toBe(RINGS);
    const down = notices(line);
    expect(down).toMatchObject([{ title: "Your assistant cannot speak" }]);
    expect(down[0]!.summary).toContain(REASONS[trouble]);

    line.service.refusal = undefined;
    await line.judge();
    await isTold(line, RINGS);
    await line.judge();
    expect(notices(line)).toMatchObject([{ title: "Your assistant can speak again" }]);
  },
);

test("the owner reads both in their language", async () => {
  const line = await voiceLine({ locale: "es-ES", refusal: "credit" });
  await line.judge();
  const [down] = notices(line);
  expect(down!.title).toBe("Tu asistente no puede hablar");
  expect(down!.summary).toStartWith("La cuenta de OpenAI se ha quedado sin saldo.");
  line.service.refusal = undefined;
  await line.judge();
  expect(notices(line)).toMatchObject([{ title: "Tu asistente vuelve a poder hablar" }]);
});

test("after a restart it still knows, and asks once whether that holds", async () => {
  const line = await voiceLine({ known: "credit", refusal: "credit" });
  await isTold(line, 0);
  await until(() => line.service.checked === 1, "the question whether it holds");
  expect(line.checks.trouble).toBe("credit");
  expect(notices(line)).toEqual([]);

  const topped = await voiceLine({ known: "credit" });
  await isTold(topped, RINGS);
  expect(notices(topped)).toMatchObject([{ title: "Your assistant can speak again" }]);
});

test.each(["credit", "key"] as const)(
  "a daemon that starts without a voice knows it before anybody rings (%s)",
  async (trouble) => {
    const line = await voiceLine({ refusal: trouble });
    await isTold(line, 0);
    expect(line.service.checked).toBe(1);
    expect(notices(line)).toMatchObject([{ title: "Your assistant cannot speak" }]);
  },
);

/** A daemon's watch without the rest of it. `line` picks up after so many rings. */
function watch({ line, rings, known }: { line?: string; rings: number; known?: VoiceTrouble }) {
  const ledger = new Ledger(":memory:");
  const bridge = new PhoneLineControlBridge({ authorizedDeviceId: line });
  bridge.setLiveSettingsProvider(() => ledger.phoneLineSettings());
  const set = (settings: { line?: string; rings: number }) => {
    ledger.database
      .query("UPDATE phone_line_settings SET full_line_device_id = ?, answer_ring_delay = ?")
      .run(settings.line ?? null, settings.rings);
    bridge.notifySettingsUpdated(ledger.phoneLineSettings());
  };
  set({ line, rings });
  let asked = 0;
  const checks = new OpenAiChecks({
    log: () => {},
    database: ledger.database,
    ask: async () => void asked++,
  });
  if (known) checks.failed(known);
  const voice = new VoiceWatch(ledger, bridge, checks);
  onTestFinished(() => {
    voice.close();
    bridge.close();
    ledger.close();
  });
  return { set, checks, asked: () => asked };
}

test.each([
  ["no line", { rings: RINGS }, 0],
  ["a line that is switched off", { line: "line", rings: 0 }, 0],
  ["a line", { line: "line", rings: RINGS }, 1],
  ["no line, but a known trouble", { rings: RINGS, known: "credit" }, 1],
] as const)("a daemon with %s asks as often as it has to", (_, setup, times) => {
  expect(watch(setup).asked()).toBe(times);
});

test("a line that is paired or switched on later has the daemon ask once", () => {
  const { set, checks, asked } = watch({ rings: RINGS });
  set({ line: "line", rings: 0 });
  expect(asked()).toBe(0);
  set({ line: "line", rings: RINGS });
  expect(asked()).toBe(1);
  set({ line: "line", rings: RINGS + 1 });
  set({ line: "other", rings: RINGS });
  checks.failed("credit");
  checks.recovered();
  expect(asked()).toBe(1);
});

test("one failure of OpenAI at the start is not an outage", async () => {
  const line = await voiceLine({ refusal: "outage" });
  await isTold(line, RINGS);
  expect(line.service.checked).toBe(1);
  expect(line.checks.trouble).toBeUndefined();
  expect(notices(line)).toEqual([]);
});

test("the daemon starts without waiting for that answer", async () => {
  const answer = Promise.withResolvers<void>();
  const line = await voiceLine({ refusal: "credit", hold: answer.promise });
  await isTold(line, RINGS);
  expect(line.service.checked).toBe(1);
  answer.resolve();
  await isTold(line, 0);
});

test("what an earlier run could not tell is told after the start", async () => {
  const line = await voiceLine({ known: "credit", isUntold: true, refusal: "credit" });
  expect(notices(line)).toMatchObject([{ title: "Your assistant cannot speak" }]);
});

test("the next run knows what the owner was told", async () => {
  const line = await voiceLine({ refusal: "credit" });
  const next = () =>
    new OpenAiChecks({ log: () => {}, database: line.ledger.database, ask: async () => {} });
  expect(next()).toMatchObject({ trouble: "credit", told: "credit" });
  line.service.refusal = undefined;
  await line.judge();
  expect(next()).toMatchObject({ trouble: undefined, told: undefined });
});

test("what goes wrong while the daemon is starting is told too", async () => {
  const line = await voiceLine({ refusal: "key", isAskedEarly: true });
  await isTold(line, 0);
  expect(notices(line)).toMatchObject([{ title: "Your assistant cannot speak" }]);
});

test("each call that rings asks once, and is left to ring without an answer", async () => {
  const line = await voiceLine({ refusal: "credit" });
  await line.judge();
  await isTold(line, 0);
  const before = { checked: line.service.checked, told: delays(line).length };
  await line.cellular("ringing", "inbound");
  await until(() => line.service.checked === before.checked + 1, "the question of this call");
  await line.cellular("ringing", "inbound");
  await until(() => delays(line).length > before.told, "the settings once more");
  await line.cellular("ended", "inbound");
  expect(line.service.checked).toBe(before.checked + 1);
  expect(delays(line).slice(before.told)).toEqual([0]);
  expect(kinds(line)).toEqual([]);

  // The next one finds the account topped up, and she takes it.
  line.service.refusal = undefined;
  await line.cellular("ringing", "inbound");
  await isTold(line, RINGS);
  await line.cellular("active", "inbound");
  expect((await line.connectVoice("inbound")).status).toBe(200);
});

test("a call that rings while there is a voice asks nothing", async () => {
  const line = await voiceLine();
  await isTold(line, RINGS);
  await line.cellular("ringing", "inbound");
  await line.cellular("ended", "inbound");
  // Only the one at the start.
  expect(line.service.checked).toBe(1);
  expect(delays(line)).toEqual([RINGS]);
});

test.each([
  ["credit", 402, "credit"],
  ["key", 412, "key"],
  ["outage", 424, "outage"],
  ["unreachable", 424, "outage"],
] satisfies Array<[Refusal, number, VoiceTrouble]>)(
  "an incoming call that it is found out on is hung up and reported (%s)",
  async (refusal, status, trouble) => {
    const line = await voiceLine({ refusal });
    await line.cellular("ringing", "inbound");
    await line.cellular("active", "inbound");
    expect((await line.connectVoice("inbound")).status).toBe(status);
    await hungUp(line);
    const report = await until(
      () => line.inbox().find(({ title }) => title.includes(NUMBER)),
      "the report of the call",
    );
    expect(report.priority).toBe("high");
    expect(report.summary).toContain("could not speak, so they heard nothing");
    expect(report.summary).toContain(REASONS[trouble]);
    expect(report.summary).toContain("ring back");
    // One failed request is not an outage.
    expect(line.checks.trouble).toBe(trouble === "outage" ? undefined : trouble);
  },
);

test("the report and the app's own reason are in the owner's language", async () => {
  const line = await voiceLine({ locale: "es-ES", refusal: "credit" });
  await line.cellular("ringing", "inbound");
  await line.cellular("active", "inbound");
  const { answer } = await line.connectVoice("inbound");
  expect(answer.error.message).toContain("se ha quedado sin saldo");
  const report = await until(
    () => line.inbox().find(({ title }) => title.includes(NUMBER)),
    "the report of the call",
  );
  expect(report.summary).toContain("no podía hablar");
  expect(report.summary).toContain("La cuenta de OpenAI se ha quedado sin saldo.");
});

test("a call whose voice is turned down after it was connected is hung up too", async () => {
  const line = await voiceLine();
  await line.cellular("ringing", "inbound");
  await line.cellular("active", "inbound");
  const voice = await line.connectVoice("inbound");
  expect(voice.status).toBe(200);
  line.service.sidebands[0]!.emit({
    type: "session.closed",
    error: { code: "insufficient_quota" },
  });
  await hungUp(line);
  await isTold(line, 0);
  await line.cellular("ended", "inbound");
  voice.socket.close();
  const report = await until(
    () => line.inbox().find(({ title }) => title.includes(NUMBER)),
    "the report of the call",
  );
  expect(report.summary).toContain(REASONS.credit);
});

test("a call that she placed is hung up, and its errand says why", async () => {
  const line = await voiceLine();
  await line.placeErrand();
  await line.cellular("dialing");
  line.service.refusal = "credit";
  await line.cellular("active");
  await line.connectVoice();
  await hungUp(line);
  await line.cellular("ended");
  const report = await until(
    () => line.inbox().find(({ title }) => title.startsWith("Bar Alba")),
    "the report of the errand",
  );
  expect(report.summary).toContain("they heard nothing from me");
  expect(report.summary).toContain(REASONS.credit);
});

const DIRECTIONS = ["inbound", "outbound"] as const;
const OTHER = { callId: "cell-2" };

/** A first call whose voice takes long, and that ends meanwhile. */
async function overtaken(line: Line, direction: (typeof DIRECTIONS)[number]) {
  if (direction === "outbound") await line.placeErrand();
  await line.cellular(direction === "outbound" ? "dialing" : "ringing", direction);
  await line.cellular("active", direction);
  const answer = Promise.withResolvers<void>();
  line.service.hold = answer.promise;
  const voice = line.connectVoice(direction);
  await until(() => line.service.asked === 1, "the request for a voice");
  line.service.hold = undefined;
  await line.cellular("ended", direction);
  await line.cellular("ringing", "inbound", OTHER);
  return async (refusal: Refusal) => {
    line.service.refusal = refusal;
    answer.resolve();
    expect((await voice).status).toBeGreaterThanOrEqual(400);
    await caughtUp(line);
  };
}

test.each(DIRECTIONS)("a late refusal leaves the next call ringing (%s)", async (direction) => {
  const line = await voiceLine();
  const refuse = await overtaken(line, direction);
  await refuse("outage");
  expect(kinds(line)).not.toContain("end_call");
});

test.each(DIRECTIONS)("a late refusal leaves the next call talking (%s)", async (direction) => {
  const line = await voiceLine();
  const refuse = await overtaken(line, direction);
  await line.cellular("active", "inbound", OTHER);
  expect((await line.connectVoice("inbound", OTHER.callId)).status).toBe(200);
  await refuse("credit");
  expect(kinds(line)).not.toContain("end_call");
});

test.each(DIRECTIONS)(
  "a session that is closed late leaves the next call alone (%s)",
  async (direction) => {
    const line = await voiceLine();
    if (direction === "outbound") await line.placeErrand();
    await line.cellular(direction === "outbound" ? "dialing" : "ringing", direction);
    await line.cellular("active", direction);
    expect((await line.connectVoice(direction)).status).toBe(200);
    await line.cellular("ended", direction);
    await line.cellular("ringing", "inbound", OTHER);
    await line.cellular("active", "inbound", OTHER);
    line.service.sidebands[0]!.emit({
      type: "session.closed",
      error: { code: "insufficient_quota" },
    });
    await isTold(line, 0);
    await caughtUp(line);
    expect(kinds(line)).not.toContain("end_call");
  },
);

test("a call that the phone did not name is not guessed at", async () => {
  const line = await voiceLine();
  line.service.refusal = "credit";
  await line.cellular("ringing", "inbound");
  await line.cellular("active", "inbound");
  expect((await line.connectVoice("inbound", "")).status).toBe(402);
  await caughtUp(line);
  expect(kinds(line)).not.toContain("end_call");
});

test("a call on the owner's own phone is never hung up", async () => {
  const line = await voiceLine({ isCompanion: true });
  expect((await line.placeErrand()).status).toBe("dialing");
  await line.cellular("dialing");
  line.service.refusal = "credit";
  await line.cellular("active");
  expect((await line.connectVoice()).status).toBe(402);
  await line.cellular("ended");
  await until(
    () => line.inbox().find(({ title }) => title.startsWith("Bar Alba")),
    "the report of the errand",
  );
  expect(kinds(line)).not.toContain("end_call");
});

test("she does not dial without a voice, says why, and dials once it is back", async () => {
  const line = await voiceLine({ known: "credit", refusal: "credit" });
  const refused = await line.placeErrand();
  expect(refused).toMatchObject({
    status: "unavailable",
    reason: expect.stringContaining(REASONS.credit),
  });
  expect(kinds(line)).toEqual([]);

  // Nothing has asked since the account was topped up, and that does not hold her up.
  line.service.refusal = undefined;
  expect((await line.placeErrand()).status).toBe("dialing");
});

const nextDay = new Date();
nextDay.setUTCDate(nextDay.getUTCDate() + 1);
/** Plans a call for when the venue opens. */
async function planned(line: Line) {
  line.clock.ahead = nextDay.setUTCHours(8, 0, 0, 0) - Date.now();
  const errand = await line.placeErrand({
    businessHoursWindow: { timezone: "UTC", openMinuteOfDay: 540, closeMinuteOfDay: 1_140 },
  });
  expect(errand.status).toBe("scheduled_retry");
  line.service.refusal = "credit";
  await line.judge();
  return errand;
}

test("a call planned for later waits for the voice and then goes out", async () => {
  const line = await voiceLine();
  const errand = await planned(line);
  line.clock.ahead += 2 * HOUR;
  const { checked } = line.service;
  for (let run = 0; run < 3; run++) await line.errands.processScheduledWork();
  expect(line.service.checked).toBe(checked + 1);
  expect(kinds(line)).toEqual([]);
  expect(errand.now()?.state).toBe("scheduled_retry");

  line.service.refusal = undefined;
  await line.judge();
  await until(() => kinds(line).includes("place_call"), "the call");
  expect(errand.now()?.state).toBe("dialing");
});

test("a voice that comes back just as a planned call finds none is not missed", async () => {
  const line = await voiceLine();
  const errand = await planned(line);
  line.clock.ahead += 2 * HOUR;
  line.service.refusal = undefined;
  line.service.onCheck = () => line.checks.recovered();
  await line.cellular("idle");
  await until(() => kinds(line).includes("place_call"), "the call");
  expect(errand.now()?.state).toBe("dialing");
});

test("a call whose time passed without a voice is told as any other that was missed", async () => {
  const line = await voiceLine();
  const errand = await planned(line);
  line.clock.ahead += 26 * HOUR;
  for (let run = 0; run < 2; run++) await line.errands.processScheduledWork();
  const reports = line.inbox().filter(({ summary }) => summary.includes("Not placed yet."));
  expect(reports).toHaveLength(1);
  expect(reports[0]!.summary).toContain(REASONS.credit);
  expect(reports[0]!.summary).toContain("once I can speak again");
  expect(kinds(line)).toEqual([]);
  expect(errand.now()?.state).toBe("scheduled_retry");
});

/** Answers that say nothing about the voice, but that OpenAI is there. */
const ANSWERS = {
  ...REFUSALS,
  ok: () => Response.json({}),
  "rate limit": () => Response.json({ error: { code: "rate_limit_exceeded" } }, { status: 429 }),
  "missing scope": () => Response.json({ error: { code: "missing_scope" } }, { status: 401 }),
  "bad request": () => Response.json({ error: { code: "invalid_value" } }, { status: 400 }),
};
type Answer = keyof typeof ANSWERS;
const NO_TROUBLE = ["rate limit", "missing scope", "bad request"] as const;

const send = (answer: Answer = "ok") =>
  Object.assign(async () => ANSWERS[answer](), fetch) as typeof fetch;

function checksWith({ ask = "ok", isRealTime }: { ask?: Answer; isRealTime?: boolean } = {}) {
  const clock = { now: 0 };
  const news: Array<VoiceTrouble | undefined> = [];
  let asked = 0;
  const request = (answer?: Answer, options?: { isSession: boolean }) =>
    checks
      .wrap(
        send(answer),
        options,
      )("https://api.openai.com/v1/decisions")
      .catch(() => undefined);
  const checks: OpenAiChecks = new OpenAiChecks({
    log: () => {},
    now: isRealTime ? undefined : () => clock.now,
    ask: async () => {
      asked++;
      await request(ask);
    },
  });
  checks.onChange((trouble) => news.push(trouble));
  return { checks, clock, news, request, asked: () => asked };
}
/** Lets a confirmation that has begun come to its end. */
const settled = () => new Promise((resolve) => setImmediate(resolve));

test("an outage is one only after nothing has worked for a while", async () => {
  const { checks, clock, news, request } = checksWith({ ask: "outage" });
  await request("outage");
  clock.now = OUTAGE_AFTER_MS - 1;
  await request("unreachable");
  await settled();
  expect(news).toEqual([]);
  clock.now = OUTAGE_AFTER_MS;
  await request("outage");
  await settled();
  expect(news).toEqual(["outage"]);
  await request();
  expect(checks.trouble).toBeUndefined();
});

test.each([
  ["something worked in between", 2 * 60_000, true],
  ["they are far apart", 2 * HOUR, false],
] as const)("failures say nothing of an outage when %s", async (_, apart, worked) => {
  const { clock, news, request } = checksWith({ ask: "outage" });
  await request("outage");
  if (worked) await request();
  clock.now = worked ? OUTAGE_AFTER_MS - 1 : apart;
  await request("outage");
  clock.now += 1;
  await request("outage");
  await settled();
  expect(news).toEqual([]);
});

test("judges that waited too short a time do not make an outage", async () => {
  const { clock, news, request, asked } = checksWith({ ask: "ok" });
  await request("unreachable");
  clock.now = OUTAGE_AFTER_MS;
  await request("unreachable");
  await settled();
  expect(asked()).toBe(1);
  expect(news).toEqual([]);
});

test("a request that was called off, or that the key may not send, says nothing", async () => {
  const { checks, news } = checksWith();
  const calledOff = checks.wrap(
    Object.assign(async () => {
      throw new DOMException("Aborted", "AbortError");
    }, fetch) as typeof fetch,
  );
  const signal = AbortSignal.abort();
  await calledOff("https://api.openai.com/v1/decisions", { signal }).catch(() => undefined);
  const refused = checks.wrap(
    Object.assign(
      async () => Response.json({ error: { code: "missing_scope" } }, { status: 401 }),
      fetch,
    ) as typeof fetch,
  );
  expect((await refused("https://api.openai.com/v1/decisions")).status).toBe(401);
  expect(news).toEqual([]);
});

test("a session that opens does not show that there is credit, but a judge does", async () => {
  const { checks, request } = checksWith();
  await request("credit");
  await request(undefined, { isSession: true });
  expect(checks.trouble).toBe("credit");
  await request();
  expect(checks.trouble).toBeUndefined();
});

test("whoever opens a session reads a refusal without credit from the response", async () => {
  const { checks } = checksWith();
  const open = checks.wrap(send("credit"), { isSession: true });
  const response = await open("https://api.openai.com/v1/live/sessions");
  expect(await response.json()).toMatchObject({ error: { code: "insufficient_quota" } });
  expect(checks.trouble).toBe("credit");
});

test.each(NO_TROUBLE)("an answer to the last request rules out an outage (%s)", async (ask) => {
  const { clock, news, request, asked } = checksWith({ ask });
  await request("outage");
  clock.now = OUTAGE_AFTER_MS;
  await request("outage");
  await settled();
  expect(asked()).toBe(1);
  // It ends those failures too.
  await request("outage");
  await settled();
  expect(asked()).toBe(1);
  expect(news).toEqual([]);
});

test.each(NO_TROUBLE)("any answer ends an outage, but gives no credit or key (%s)", async (ask) => {
  const { checks, clock, news, request } = checksWith({ ask: "outage" });
  await request("outage");
  clock.now = OUTAGE_AFTER_MS;
  await request("outage");
  await settled();
  await request(ask);
  expect(news).toEqual(["outage", undefined]);
  for (const trouble of ["credit", "key"] as const) {
    await request(trouble);
    await request(ask);
    expect(checks.trouble).toBe(trouble);
  }
});

test("an outage that turns into a refusal is not over in between", async () => {
  const { clock, news, request } = checksWith({ ask: "outage" });
  await request("outage");
  clock.now = OUTAGE_AFTER_MS;
  await request("outage");
  await settled();
  await request("credit");
  expect(news).toEqual(["outage", "credit"]);
});

test("setting the clock makes no outage", async () => {
  onTestFinished(() => void setSystemTime());
  const { news, request, asked } = checksWith({ ask: "outage", isRealTime: true });
  await request("outage");
  setSystemTime(Date.now() + 2 * OUTAGE_AFTER_MS);
  await request("outage");
  await settled();
  expect(asked()).toBe(0);
  expect(news).toEqual([]);
});
