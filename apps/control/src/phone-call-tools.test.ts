import { expect, test } from "bun:test";
import { sanitize } from "./diagnostic-sanitize.ts";
import {
  bindPhoneCallTools,
  type BindPhoneCallToolsOptions,
  endPhoneCallToolName,
  sendDtmfToolName,
  type PhoneCallControlAdapter,
  type PhoneCallToolEvent,
  type PhoneHold,
} from "./phone-call-tools.ts";

function fixture(
  options: {
    isPhoneCallSession?: boolean;
    isCallActive?: boolean;
    fail?: "endCall" | "sendDtmf";
    finishSpeech?: () => Promise<readonly string[] | undefined>;
    hold?: () => PhoneHold | undefined;
    afterCall?: string;
    keypad?: BindPhoneCallToolsOptions["keypad"];
    /** Until the phone has confirmed the keys. */
    keysOut?: Promise<void>;
  } = {},
) {
  const calls: Array<
    | { kind: "endCall"; sessionId: string; reason: string }
    | { kind: "sendDtmf"; sessionId: string; digits: string; pauseMs: number }
  > = [];
  const events: PhoneCallToolEvent[] = [];
  let failedHangUps = 0;
  let phoneCall = options.isPhoneCallSession ?? true;
  let active = options.isCallActive ?? true;
  const adapter: PhoneCallControlAdapter = {
    async endCall(input) {
      if (options.fail === "endCall") throw new Error("device unavailable");
      calls.push({ kind: "endCall", ...input });
      active = false;
    },
    async sendDtmf(input) {
      await options.keysOut;
      if (options.fail === "sendDtmf") throw new Error("device unavailable");
      calls.push({ kind: "sendDtmf", ...input });
    },
  };
  const binding = bindPhoneCallTools({
    sessionId: "call-1",
    isPhoneCallSession: () => phoneCall,
    isCallActive: () => active,
    adapter,
    finishSpeech: options.finishSpeech,
    hold: options.hold,
    onHangUpFailed: () => (failedHangUps += 1),
    keypad: options.keypad,
    // Only an open line can tell it.
    afterCall: () => (active ? options.afterCall : undefined),
    onEvent: (event) => events.push(event),
    now: () => new Date("2026-12-18T10:00:00.000Z"),
  });
  return {
    binding,
    calls,
    events,
    failedHangUps: () => failedHangUps,
    setPhoneCall(value: boolean) {
      phoneCall = value;
    },
    setActive(value: boolean) {
      active = value;
    },
  };
}

test("end_phone_call ends an active phone-call session once and is idempotent afterward", async () => {
  const { binding, calls, events } = fixture();
  expect(binding.tools.map(({ name }) => name)).toEqual([endPhoneCallToolName, sendDtmfToolName]);

  const first = await binding.invoke(
    endPhoneCallToolName,
    { reason: "  Caller said goodbye and the booking was confirmed.  " },
    { toolCallId: "end-1" },
  );
  expect(first).toEqual({
    ok: true,
    ended: true,
    reason: "Caller said goodbye and the booking was confirmed.",
  });
  expect(calls).toEqual([
    {
      kind: "endCall",
      sessionId: "call-1",
      reason: "Caller said goodbye and the booking was confirmed.",
    },
  ]);
  expect(events).toEqual([
    {
      name: "end_phone_call",
      sessionId: "call-1",
      at: "2026-12-18T10:00:00.000Z",
      outcome: "completed",
      reason: "Caller said goodbye and the booking was confirmed.",
    },
  ]);

  // Even after the call is no longer active, the same binding treats a repeat end as idempotent.
  const second = await binding.invoke(
    endPhoneCallToolName,
    { reason: "Already hung up." },
    { toolCallId: "end-2" },
  );
  expect(second).toEqual({ ok: true, ended: true, reason: "Already hung up." });
  expect(calls).toHaveLength(1);
  expect(events.at(-1)).toMatchObject({
    name: "end_phone_call",
    outcome: "idempotent",
    reason: "Already hung up.",
  });
});

test("whoever asks for the hang-up hears what the answer after it is for", async () => {
  const { binding, calls } = fixture({ afterCall: "It goes to the owner." });
  const end = (toolCallId: string) =>
    binding.invoke(endPhoneCallToolName, { reason: "done" }, { toolCallId });
  const told = { ok: true, ended: true, reason: "done", note: "It goes to the owner." };
  // The owner hangs up, and she asks for the same before and after the line is closed.
  expect(await Promise.all([end("owner-hangup:manual"), end("meanwhile")])).toEqual([told, told]);
  expect(await end("later")).toEqual(told);
  expect(calls).toHaveLength(1);
});

test("send_dtmf validates digits and default/custom pause, then forwards to the adapter", async () => {
  const { binding, calls, events } = fixture();
  expect(await binding.invoke(sendDtmfToolName, { digits: "1" }, { toolCallId: "dtmf-1" })).toEqual(
    { ok: true, sent: true, digits: "1", pauseMs: 250 },
  );
  expect(
    await binding.invoke(
      sendDtmfToolName,
      { digits: "2*3#9wW", pauseMs: 700 },
      { toolCallId: "dtmf-2" },
    ),
  ).toEqual({ ok: true, sent: true, digits: "2*3#9wW", pauseMs: 700 });
  expect(calls).toEqual([
    { kind: "sendDtmf", sessionId: "call-1", digits: "1", pauseMs: 250 },
    { kind: "sendDtmf", sessionId: "call-1", digits: "2*3#9wW", pauseMs: 700 },
  ]);
  expect(events.map(({ outcome, digits, pauseMs }) => ({ outcome, digits, pauseMs }))).toEqual([
    { outcome: "completed", digits: "1", pauseMs: 250 },
    { outcome: "completed", digits: "2*3#9wW", pauseMs: 700 },
  ]);
});

test.each([
  [{ digits: "" }],
  [{ digits: "12a" }],
  [{ digits: " 12" }],
  [{ digits: "1".repeat(33) }],
  [{ digits: "1", pauseMs: 49 }],
  [{ digits: "1", pauseMs: 2001 }],
  [{ digits: "1", pauseMs: 250.5 }],
  [{ digits: "1", extra: true }],
  [{}],
])("send_dtmf rejects invalid arguments %j", async (args) => {
  const { binding, calls } = fixture();
  const result = (await binding.invoke(sendDtmfToolName, args, { toolCallId: "dtmf" })) as {
    kind: string;
  };
  expect(result.kind).toBe("denied");
  expect(calls).toEqual([]);
});

test.each([
  [{ reason: "" }],
  [{ reason: "   " }],
  [{ reason: "x".repeat(241) }],
  [{ reason: "ok", extra: true }],
  [{}],
])("end_phone_call rejects invalid arguments %j", async (args) => {
  const { binding, calls } = fixture();
  const result = (await binding.invoke(endPhoneCallToolName, args, { toolCallId: "end" })) as {
    kind: string;
  };
  expect(result.kind).toBe("denied");
  expect(calls).toEqual([]);
});

test("phone-call controls refuse non-phone sessions and inactive calls", async () => {
  const nonPhone = fixture({ isPhoneCallSession: false });
  for (const [name, args] of [
    [endPhoneCallToolName, { reason: "done" }],
    [sendDtmfToolName, { digits: "1" }],
  ] as const) {
    const result = (await nonPhone.binding.invoke(name, args, { toolCallId: "non-phone" })) as {
      kind: string;
      reason: string;
    };
    expect(result.kind).toBe("denied");
    expect(result.reason).toContain("phone-call sessions");
  }
  expect(nonPhone.calls).toEqual([]);
  expect(nonPhone.events.every((event) => event.outcome === "denied")).toBe(true);

  const inactive = fixture({ isCallActive: false });
  for (const [name, args] of [
    [endPhoneCallToolName, { reason: "done" }],
    [sendDtmfToolName, { digits: "1" }],
  ] as const) {
    const result = (await inactive.binding.invoke(name, args, { toolCallId: "inactive" })) as {
      kind: string;
      reason: string;
    };
    expect(result.kind).toBe("denied");
    expect(result.reason).toContain("active phone call");
  }
  expect(inactive.calls).toEqual([]);

  // A session that loses its phone-call flag after binding is refused at invocation time.
  const changed = fixture();
  changed.setPhoneCall(false);
  expect(
    await changed.binding.invoke(endPhoneCallToolName, { reason: "done" }, { toolCallId: "x" }),
  ).toMatchObject({ kind: "denied" });
  expect(changed.calls).toEqual([]);
});

test("send_dtmf and end_phone_call stop after end and report adapter failures", async () => {
  const { binding, calls, events } = fixture();
  await binding.invoke(endPhoneCallToolName, { reason: "done" }, { toolCallId: "end" });
  const afterEnd = (await binding.invoke(
    sendDtmfToolName,
    { digits: "1" },
    { toolCallId: "dtmf-after-end" },
  )) as { kind: string };
  expect(afterEnd.kind).toBe("denied");
  expect(calls).toHaveLength(1);
  expect(events.at(-1)).toMatchObject({ name: "send_dtmf", outcome: "denied" });

  const failingEnd = fixture({ fail: "endCall" });
  expect(
    await failingEnd.binding.invoke(endPhoneCallToolName, { reason: "done" }, { toolCallId: "e" }),
  ).toMatchObject({ kind: "denied" });
  // A failed end does not mark the call ended, so a later attempt can retry.
  expect(failingEnd.events[0]).toMatchObject({ outcome: "denied" });
  // The voice held results back for it, as the line was to close.
  expect(failingEnd.failedHangUps()).toBe(1);

  const failingDtmf = fixture({ fail: "sendDtmf" });
  expect(
    await failingDtmf.binding.invoke(sendDtmfToolName, { digits: "1" }, { toolCallId: "d" }),
  ).toMatchObject({ kind: "denied" });
  expect(failingDtmf.calls).toEqual([]);
});

test("concurrent end_phone_call coalesces and send_dtmf is refused while hangup is in flight", async () => {
  const pending = Promise.withResolvers<void>();
  const calls: Array<
    | { kind: "endCall"; sessionId: string; reason: string }
    | { kind: "sendDtmf"; sessionId: string; digits: string; pauseMs: number }
  > = [];
  const events: PhoneCallToolEvent[] = [];
  const binding = bindPhoneCallTools({
    sessionId: "call-1",
    isPhoneCallSession: true,
    isCallActive: true,
    adapter: {
      async endCall(input) {
        calls.push({ kind: "endCall", ...input });
        await pending.promise;
      },
      async sendDtmf(input) {
        calls.push({ kind: "sendDtmf", ...input });
      },
    },
    onEvent: (event) => events.push(event),
    now: () => new Date("2026-12-18T10:00:00.000Z"),
  });

  const first = binding.invoke(endPhoneCallToolName, { reason: "first" }, { toolCallId: "end-1" });
  const second = binding.invoke(
    endPhoneCallToolName,
    { reason: "second" },
    { toolCallId: "end-2" },
  );
  const dtmf = binding.invoke(sendDtmfToolName, { digits: "1" }, { toolCallId: "dtmf" });
  await Bun.sleep(0);
  expect(calls).toEqual([{ kind: "endCall", sessionId: "call-1", reason: "first" }]);
  expect(await dtmf).toMatchObject({ kind: "denied" });
  pending.resolve();
  expect(await first).toEqual({ ok: true, ended: true, reason: "first" });
  expect(await second).toEqual({ ok: true, ended: true, reason: "second" });
  expect(calls).toHaveLength(1);
  expect(events.map(({ outcome }) => outcome)).toEqual(["denied", "completed", "idempotent"]);
});

test("a manual hangup preempts the outbound farewell without a second bridge command", async () => {
  const speech = Promise.withResolvers<undefined>();
  const { binding, calls } = fixture({ finishSpeech: () => speech.promise });
  const end = (toolCallId: string) =>
    binding.invoke(endPhoneCallToolName, { reason: "done" }, { toolCallId });
  const pending = end("assistant");
  expect(calls).toHaveLength(0);
  await end("owner-hangup:manual");
  expect(calls).toHaveLength(1);
  speech.resolve(undefined);
  await pending;
  expect(calls).toHaveLength(1);
});

test("a disconnected line cannot be ended after waiting for speech", async () => {
  const speech = Promise.withResolvers<undefined>();
  const { binding, calls, setActive } = fixture({ finishSpeech: () => speech.promise });
  const pending = binding.invoke(endPhoneCallToolName, { reason: "done" }, { toolCallId: "end" });
  setActive(false);
  speech.resolve(undefined);
  expect(await pending).toMatchObject({ kind: "denied" });
  expect(calls).toHaveLength(0);
});

test("a call is not cut while the other party waits, unless the operator insists", async () => {
  // Somebody who keeps talking gives new last words every time.
  let line = 0;
  const { binding, calls, events } = fixture({
    finishSpeech: async () => [`Caller: ¿Y a las ${++line}?`],
  });
  const end = (evenIfWaiting?: boolean) =>
    binding.invoke(
      endPhoneCallToolName,
      { reason: "done", ...(evenIfWaiting ? { evenIfWaiting } : {}) },
      { toolCallId: "end" },
    );

  // Two requests from one message are both told, so neither passes for insisting.
  const both = await Promise.all([end(), end()]);
  expect(both[0]).toMatchObject({ data: { ended: false, lastWords: ["Caller: ¿Y a las 1?"] } });
  expect(both[1]).toMatchObject({ data: { ended: false } });
  expect(events.map(({ outcome }) => outcome)).toEqual(["held", "held"]);
  expect(calls).toEqual([]);

  expect(await end(true)).toMatchObject({ ok: true, ended: true });
  expect(calls).toHaveLength(1);
});

test("a call that the phone has on hold is not hung up, unless the operator insists", async () => {
  let hold: PhoneHold | undefined = {};
  let judged = 0;
  /** What the phone does while her goodbye plays and is judged. */
  let meanwhile: (() => void) | undefined;
  const { binding, calls, events, failedHangUps } = fixture({
    hold: () => hold,
    finishSpeech: async () => {
      judged++;
      meanwhile?.();
      return undefined;
    },
  });
  const end = (args = {}, toolCallId = "end") =>
    binding.invoke(endPhoneCallToolName, { reason: "done", ...args }, { toolCallId });

  expect(await end()).toMatchObject({ ok: false, ended: false, onHold: true });
  expect(judged).toBe(0);

  hold = undefined;
  meanwhile = () => void (hold = {});
  expect(await end()).toMatchObject({ ok: false, ended: false, onHold: true });
  // A short one is over again by then. They have not heard the goodbye any more for that.
  hold = { isOver: true };
  meanwhile = () => void (hold = { isOver: true });
  expect(await end()).toMatchObject({ ok: false, ended: false, onHold: false });
  expect(judged).toBe(2);
  expect(events.map(({ outcome }) => outcome)).toEqual(["held", "held", "held"]);
  expect(calls).toEqual([]);
  // Each time the call goes on, so what was held back for its end is hers after all.
  expect(failedHangUps()).toBe(3);

  expect(await end({ evenIfWaiting: true })).toMatchObject({ ok: true, ended: true });
  expect(calls).toHaveLength(1);
});

test("a call that was on hold earlier is hung up", async () => {
  const hold = { isOver: true };
  const { binding, calls } = fixture({ hold: () => hold, finishSpeech: async () => undefined });
  const ended = await binding.invoke(endPhoneCallToolName, { reason: "done" }, { toolCallId: "e" });
  expect(ended).toMatchObject({ ok: true, ended: true });
  expect(calls).toHaveLength(1);
});

test("the owner hangs up a call on hold at once", async () => {
  const { binding, calls } = fixture({ hold: () => ({}) });
  const manual = { toolCallId: "owner-hangup:manual" };
  expect(await binding.invoke(endPhoneCallToolName, { reason: "done" }, manual)).toMatchObject({
    ok: true,
  });
  expect(calls).toHaveLength(1);
});

test("a conversation that is over ends at once, and so does the owner's own hangup", async () => {
  const over = fixture({ finishSpeech: async () => undefined });
  const call = { toolCallId: "end" };
  expect(await over.binding.invoke(endPhoneCallToolName, { reason: "done" }, call)).toMatchObject({
    ok: true,
  });
  const owner = fixture({ finishSpeech: async () => ["Caller: ¿Hola?"] });
  const manual = { toolCallId: "owner-hangup:manual" };
  expect(
    await owner.binding.invoke(endPhoneCallToolName, { reason: "done" }, manual),
  ).toMatchObject({ ok: true });
});

test("a line that drops while the last words are read is not reported as still open", async () => {
  const { binding, events, setActive } = fixture({
    finishSpeech: async () => {
      setActive(false);
      return ["Caller: Un momento."];
    },
  });
  expect(
    await binding.invoke(endPhoneCallToolName, { reason: "done" }, { toolCallId: "end" }),
  ).toMatchObject({ kind: "denied" });
  expect(events.map(({ outcome }) => outcome)).toEqual(["denied"]);
});

test("the log shows menu keys and customer numbers and hides secrets and payment cards", async () => {
  const { binding, events } = fixture();
  const press = (args: object) => binding.invoke(sendDtmfToolName, args, { toolCallId: "key" });
  await press({ digits: "2", purpose: "menu" });
  await press({ digits: "4711", purpose: "number" });
  await press({ digits: "0815" });
  await press({ digits: "9182", purpose: "secret" });
  await press({ digits: "4111111111111111#", purpose: "number" });

  const logged = events.map((event) => JSON.stringify(sanitize(event)));
  expect(logged[0]).toContain('"menuKeys":"2"');
  expect(logged[1]).toContain("4711");
  expect(logged[2]).not.toContain("0815");
  expect(logged[4]).not.toContain("4111111111111111");
  expect(logged[3]).not.toContain("9182");
});

test("keys do not go out where the menu had its key meanwhile, and the asker learns which", async () => {
  const asked: unknown[] = [];
  const failed: unknown[] = [];
  let pressed: string[] | undefined = ["The assistant pressed 2."];
  const waited: string[] = [];
  const keypad = {
    settled: async ({ toolCallId }: { toolCallId: string }) => void waited.push(toolCallId),
    pressing: (press: unknown) => (asked.push(press), pressed),
    failed: (press: unknown) => void failed.push(press),
  };
  const { binding, calls, events } = fixture({ keypad });
  const press = () =>
    binding.invoke(sendDtmfToolName, { digits: "2", purpose: "menu" }, { toolCallId: "key" });
  expect(await press()).toMatchObject({
    kind: "untrusted",
    data: { sent: false, pressed: ["The assistant pressed 2."] },
  });
  expect(calls).toEqual([]);
  expect(events.at(-1)).toMatchObject({ outcome: "held", menuKeys: "2" });

  pressed = undefined;
  expect(await press()).toMatchObject({ ok: true, sent: true });
  expect(calls).toHaveLength(1);
  expect(asked.at(-1)).toEqual({
    toolCallId: "key",
    digits: "2",
    menuKeys: "2",
    isNumber: false,
    isTone: false,
  });
  expect(failed).toEqual([]);

  const broken = fixture({ keypad, fail: "sendDtmf" });
  await broken.binding.invoke(sendDtmfToolName, { digits: "3" }, { toolCallId: "other" });
  expect(failed).toEqual([{ toolCallId: "other", digits: "3", isNumber: false, isTone: false }]);
  expect(waited).toEqual(["key", "key", "other"]);
});

test("digits that waited for a key do not go out once the other end has gone on or the call is over", async () => {
  const pressing: unknown[] = [];
  let since: string[] | undefined = ["Caller: Buongiorno, sono Tullio."];
  let whileWaiting: (() => void) | undefined;
  let waits = 0;
  const { binding, calls, events, setActive } = fixture({
    keypad: {
      settled: async () => {
        waits += 1;
        whileWaiting?.();
        return since;
      },
      pressing: (press) => void pressing.push(press),
      failed: () => {},
    },
  });
  const press = () =>
    binding.invoke(sendDtmfToolName, { digits: "2", purpose: "menu" }, { toolCallId: "key" });
  expect(await press()).toMatchObject({
    kind: "untrusted",
    data: { sent: false, since: ["Caller: Buongiorno, sono Tullio."] },
  });
  expect(events.at(-1)).toMatchObject({ outcome: "held", menuKeys: "2" });

  since = undefined;
  whileWaiting = () => setActive(false);
  expect(await press()).toMatchObject({ kind: "denied" });
  expect(waits).toBe(2);
  // There is nothing to wait for on a call that is over.
  expect(await press()).toMatchObject({ kind: "denied" });
  expect(waits).toBe(2);
  expect(pressing).toEqual([]);
  expect(calls).toEqual([]);
});

test("a short hold while a key is on its way keeps the line up", async () => {
  const out = Promise.withResolvers<void>();
  let hold: PhoneHold | undefined;
  let judged = 0;
  const { binding, calls } = fixture({
    keysOut: out.promise,
    hold: () => hold,
    finishSpeech: async () => (judged++, undefined),
  });
  const key = binding.invoke(sendDtmfToolName, { digits: "1" }, { toolCallId: "key" });
  await Bun.sleep(0);
  const end = binding.invoke(endPhoneCallToolName, { reason: "done" }, { toolCallId: "end" });
  hold = { isOver: true };
  out.resolve();
  expect(await end).toMatchObject({ ok: false, ended: false, onHold: false });
  await key;
  expect(judged).toBe(0);
  expect(calls.map(({ kind }) => kind)).toEqual(["sendDtmf"]);
});

test("the line closes only once a key on its way is out, unless the owner hangs up", async () => {
  for (const { fail, isOwner } of [
    { fail: undefined, isOwner: false },
    { fail: "sendDtmf" as const, isOwner: false },
    { fail: undefined, isOwner: true },
  ]) {
    const keysOut = Promise.withResolvers<void>();
    let isSpeechAsked = false;
    const { binding, calls } = fixture({
      fail,
      keysOut: keysOut.promise,
      finishSpeech: async () => ((isSpeechAsked = true), undefined),
    });
    const key = binding.invoke(sendDtmfToolName, { digits: "4" }, { toolCallId: "key" });
    await Bun.sleep(0);
    const toolCallId = isOwner ? "owner-hangup:manual" : "assistant";
    const end = binding.invoke(endPhoneCallToolName, { reason: "done" }, { toolCallId });
    await Bun.sleep(0);
    expect(calls.map(({ kind }) => kind)).toEqual(isOwner ? ["endCall"] : []);
    expect(isSpeechAsked).toBe(false);

    keysOut.resolve();
    expect(await end).toMatchObject({ ended: true });
    await key;
    if (!isOwner)
      expect(calls.map(({ kind }) => kind)).toEqual(fail ? ["endCall"] : ["sendDtmf", "endCall"]);
  }
});

test("a key that starts while she still speaks holds the line too, and who it leads to is heard", async () => {
  const keysOut = Promise.withResolvers<void>();
  const spoken = Promise.withResolvers<void>();
  let asked = 0;
  const { binding, calls } = fixture({
    keysOut: keysOut.promise,
    finishSpeech: async () => {
      asked += 1;
      if (asked === 1) await spoken.promise;
      return asked === 1 ? undefined : ["Caller: Hello, how can I help?"];
    },
  });
  const end = binding.invoke(endPhoneCallToolName, { reason: "done" }, { toolCallId: "assistant" });
  await Bun.sleep(0);
  const key = binding.invoke(sendDtmfToolName, { digits: "4" }, { toolCallId: "key" });
  await Bun.sleep(0);
  spoken.resolve();
  await Bun.sleep(0);
  expect(calls).toEqual([]);

  keysOut.resolve();
  await key;
  expect(await end).toMatchObject({ data: { ended: false } });
  expect(calls.map(({ kind }) => kind)).toEqual(["sendDtmf"]);
});
