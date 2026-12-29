import { expect, test } from "bun:test";
import { until } from "@overseer/test-support";
import { connect, onCleanup, outcomes, useBrainDaemon } from "./brain-driver-daemon.ts";
import { cardScreen } from "./card-screen-fixture.ts";
import { phoneLine } from "./outbound-errand-fixture.ts";
import { AFTER_CALL_WITH_OTHERS, AFTER_CALL_WITHOUT_SUMMARY } from "./phone-call-tools.ts";
import { FakePhoneLines, openCall, putPhoneLineSettings } from "./phone-runtime-fixture.ts";
import { openAiCall } from "./runtime-fixture.ts";
import { type Call, CARDS, openRequestsIn, startTypedWork } from "./typed-work-fixture.ts";

useBrainDaemon();

const NUMBER = "+34600111222";
/** Whoever calls from this one is asked for the passphrase. */
const OWNER_NUMBER = "+34600333444";
type Direction = "inbound" | "outbound";

/** The daemon with the owner at their desktop app, and a line on which others can be. */
async function setup(callWorkWaitMs?: number) {
  const realtime = new FakePhoneLines();
  const work = await startTypedWork({
    openAiRealtime: realtime,
    jobAlertTiming: { seenWaitMs: 1, reconnectWaitMs: 1, startDelayMs: 0 },
    phoneLineControl: phoneLine,
    phoneCallControl: { endCall: async () => realtime.closeCall("line"), async sendDtmf() {} },
    outboundResearchSources: {},
    callWorkWaitMs,
  });
  // The report of a call is then posted as it is.
  work.ledger.setOwnWriting(1, false);
  const owner = await work.owner("mac", undefined, {
    ...CARDS,
    chatApprovalCards: 1,
    conversationCards: 1,
  });
  // What it is to do stands last, after where the job comes from.
  work.helpWith(async (tools, given) => {
    const [, tool, text] = /^(remember|send_message) (.+)$/mu.exec(given)!;
    const code = `return await tools.messenger.${tool}(${JSON.stringify({ text, proof: "v1" })});`;
    const run = await tools.invoke("codemode", { code }, { toolCallId: "helper" });
    // Its last words are what it was asked for, or what came in the way.
    return JSON.stringify(run).includes('"ok":true') ? `Done: ${text}` : JSON.stringify(run);
  });
  let calls = 0;
  const messages = (turn: string) =>
    work.ledger
      .replay("mac", 0)
      .events.flatMap(({ type, payload }) =>
        type === "AssistantTurnFinal" && payload.turnId.startsWith(turn) ? payload.text : [],
      );
  return {
    work,
    /** Has her call a place for the owner, up to where it rings there. */
    async places(targetLanguage: "en" | "es-ES" | "it-IT" = "en") {
      const errand = await work.runtime.outboundErrands.executeOutboundErrand("mac", {
        goal: "Ask when the boat can be lifted.",
        venueName: "Harbour yard",
        phoneNumber: NUMBER,
        targetLanguage,
      });
      if (errand.status !== "dialing") throw new Error(JSON.stringify(errand));
    },
    /** The reports of the calls that she placed. */
    reports: () => messages("errand-summary:"),
    calls: realtime,
    owner,
    screen: cardScreen(owner.socket, "mac", "desktop"),
    /** Somebody calls, or is called. */
    async rings(callDirection: Direction, callerNumber = NUMBER) {
      const { runtime, ledger } = work;
      const type = ledger.operatorGeneration("line") ? "resume" : "start";
      const line = { sessionChannel: "phone_call" as const, callerNumber, callDirection };
      const init = { type, owner: "desktop", ...line };
      const socket = await connect(runtime.port!, "line", init);
      onCleanup(() => socket.close());
      await openCall(runtime, "line", socket.epoch, line);
      calls += 1;
      const providerSessionId = `line-${calls}`;
      return {
        /** Has her do these on the call, and waits for her answer. */
        async ask(instruction: string, steps: Parameters<typeof work.follow>[0]) {
          const before = outcomes(work.ledger, "line").length;
          work.follow(steps);
          await runtime.handleOpenAiFunctionCall({
            voiceSessionId: "line",
            providerSessionId,
            providerCallId: instruction,
            name: "delegate_to_operator",
            instruction,
          });
          await until(() => outcomes(work.ledger, "line").length > before);
        },
        hangUp: async () => {
          const ended = { sessionId: "line", connectionEpoch: socket.epoch };
          expect((await openAiCall(runtime, "DELETE", ended)).ok).toBe(true);
        },
      };
    },
    /** What the owner reads of the work of calls. */
    told: () => messages("call-work:"),
    /** The messages about somebody who called. */
    ofCallers: () => messages("caller-message:"),
    inbox: () =>
      work.ledger.phoneErrands
        .listInboxItems({ limit: 50 })
        .flatMap(({ kind, title, priority }) => (kind === "job_result" ? { title, priority } : [])),
  };
}

/** Has a helper do this in the messenger, and does not wait for it. Only a message needs a card. */
const has = (message: `${"remember" | "send_message"} ${string}`): Call => [
  "spawn_agent",
  { task_name: message, message, plugins: ["messenger"], wait: false },
];
const helpersOf = ({ ledger }: Awaited<ReturnType<typeof startTypedWork>>) =>
  ledger.database
    .query<{ status: string }, []>("SELECT status FROM brain_subagents")
    .all()
    .map(({ status }) => status);
const areDone = (work: Awaited<ReturnType<typeof startTypedWork>>) =>
  !helpersOf(work).includes("running");

test("what a helper found before the request that started it was over reaches the owner", async () => {
  const { work, rings, told, inbox } = await setup();
  const call = await rings("inbound");
  let release: (() => void) | undefined;
  const asked = call.ask("They say the sluice is open.", [
    has("remember The sluice is open"),
    () => {
      release = work.keepBusy();
      return ["list_reminders"];
    },
  ]);
  await until(() => release !== undefined && areDone(work));
  release!();
  await asked;
  // It can still be told on the call.
  expect(told()).toEqual([]);
  await call.hangUp();
  await until(() => inbox().some(({ priority }) => priority === "high"));
  expect(told()).toEqual([expect.stringContaining("The sluice is open")]);
  expect(told()[0]).toStartWith(`Call from ${NUMBER}: `);
  expect(inbox()).toEqual([{ title: `Call from ${NUMBER}`, priority: "high" }]);
});

test("all that comes of a call is one message, also while the next one is up", async () => {
  const { work, rings, told } = await setup();
  const first = await rings("outbound");
  const release = work.holdWorkers();
  await first.ask("They want the tide.", [has("remember The tide is high")]);
  await first.ask("They want the wind.", [has("remember The wind is low")]);
  await first.hangUp();
  const second = await rings("inbound");
  await second.ask("They ask for a time.", [{ says: "Thursday at five." }]);
  expect(told()).toEqual([]);
  release();
  await until(() => told().length > 0);
  expect(work.notes.toSorted()).toEqual(["remember The tide is high", "remember The wind is low"]);
  await second.hangUp();
  expect(told()).toHaveLength(1);
  for (const found of ["The tide is high", "The wind is low"]) expect(told()[0]).toContain(found);
});

/** Gives the only helper this to do as well, and does not wait for it. */
const hasToo = (work: Awaited<ReturnType<typeof startTypedWork>>, message: string) => () => {
  const { id } = work.ledger.database
    .query<{ id: string }, []>("SELECT agent_id AS id FROM brain_subagents")
    .get()!;
  return ["send_input", { target: id, message, wait: false }] satisfies Call;
};
/** How often each of these stands in what the owner was told. */
const timesIn = (told: readonly string[], found: readonly string[]) =>
  found.map((one) => told.join("\n").split(one).length - 1);

test("a helper used for two requests of a call has the result of each told once", async () => {
  const { work, rings, told } = await setup();
  const call = await rings("inbound");
  await call.ask("They want the tide.", [has("remember The tide is high")]);
  await until(() => areDone(work));
  await call.ask("They want the wind.", [hasToo(work, "remember The wind is low")]);
  await until(() => work.notes.length === 2 && areDone(work));
  await call.hangUp();
  await until(() => told().length > 0);
  expect(told()).toHaveLength(1);
  expect(timesIn(told(), ["The tide is high", "The wind is low"])).toEqual([1, 1]);
});

test("what the call had for its answer is not told again once its helper did something else", async () => {
  const { work, rings, told } = await setup();
  const call = await rings("inbound");
  const tide = { task_name: "Tide", message: "remember The tide is high", plugins: ["messenger"] };
  await call.ask("They want the tide.", [["spawn_agent", { ...tide, wait: true }]]);
  await until(() => areDone(work));
  await call.ask("They want the wind.", [hasToo(work, "remember The wind is low")]);
  await until(() => work.notes.length === 2 && areDone(work));
  await call.hangUp();
  await until(() => told().length > 0);
  expect(told()).toHaveLength(1);
  expect(timesIn(told(), ["The tide is high", "The wind is low"])).toEqual([0, 1]);
});

test("a helper that was to read still only reads for the call once they have hung up", async () => {
  const { work, rings } = await setup();
  const call = await rings("inbound");
  let release: (() => void) | undefined;
  const look = { task_name: "Gate", message: "remember nothing", plugins: ["messenger"] };
  const asked = call.ask("They ask about the gate.", [
    ["spawn_agent", { ...look, reads_only: true, wait: true }],
    () => {
      release = work.keepBusy();
      return ["list_reminders"];
    },
    () => {
      const { id } = work.ledger.database
        .query<{ id: string }, []>("SELECT agent_id AS id FROM brain_subagents")
        .get()!;
      return ["send_input", { target: id, message: "remember The gate is open", wait: true }];
    },
  ]);
  await until(() => release !== undefined);
  await call.hangUp();
  expect(work.runtime.isOwnerIn("line")).toBe(true);
  release!();
  await asked;
  expect(work.exchange().at(-1)).toContain("readsOnly");
  expect(work.notes).toEqual([]);
});

test("what fails after they have hung up is told to the owner, and not on the next call", async () => {
  const { work, rings, told, calls } = await setup();
  const first = await rings("outbound");
  const release = work.holdWorkers();
  let hasAnswered = false;
  const asked = first
    .ask("They want the key.", [
      [
        "spawn_agent",
        {
          task_name: "Key",
          message: "remember The key is under the mat",
          plugins: ["messenger"],
          wait: true,
        },
      ],
      "fails",
      "fails",
    ])
    .then(() => (hasAnswered = true));
  await until(() => helpersOf(work).includes("running"));
  await first.hangUp();
  await rings("inbound");
  expect(hasAnswered).toBe(false);
  release();
  await asked;
  await until(() => told().length > 0);
  expect(outcomes(work.ledger, "line").at(-1)!.type).toBe("TaskFailed");
  // What the helper had done by then is in it too.
  expect(told()).toEqual([expect.stringContaining("Done: The key is under the mat")]);
  const heard = [...calls.outputs, ...calls.backgrounds, ...calls.delivered];
  expect(heard.filter(({ providerSessionId }) => providerSessionId === "line-2")).toEqual([]);
});

test("what a helper did not get done reaches the owner, also if the call had its answer", async () => {
  const { work, rings, told } = await setup();
  work.helpWith(async (tools) => {
    const report = {
      outcome: "answered",
      decision: "The shop took no order.",
      reference: "The page of the order: it is still empty.",
      undone: "The ladder is still to be ordered.",
    };
    await tools.invoke("report_result", report, { toolCallId: "report", sources: [] });
    return "Reported";
  });
  const call = await rings("inbound");
  const job = { task_name: "Ladder", message: "Order the ladder", plugins: ["messenger"] };
  await call.ask("They need the ladder.", [["spawn_agent", { ...job, wait: true }]]);
  await call.hangUp();
  await until(() => told().length > 0);
  expect(told()).toEqual([expect.stringContaining("The ladder is still to be ordered.")]);
});

test("a helper that only read has left nothing undone for the owner", async () => {
  const { work, rings, told, inbox } = await setup();
  const report = {
    outcome: "unknown",
    decision: "The note says contact lenses.",
    uncertain: "The note has no date.",
  };
  const filed: unknown[] = [];
  work.helpWith(async (tools) => {
    for (const args of [{ ...report, undone: "Answer the optician." }, report])
      filed.push(await tools.invoke("report_result", args, { toolCallId: "report", sources: [] }));
    return "Reported";
  });
  const call = await rings("outbound");
  const job = { task_name: "Glasses", message: "Glasses or lenses?", plugins: ["messenger"] };
  await call.ask("They ask about glasses.", [
    ["spawn_agent", { ...job, reads_only: true, wait: true }],
  ]);
  expect(filed).toMatchObject([{ kind: "denied" }, { filed: true }]);
  // What stayed open is there for her answer and for her report.
  expect(work.exchange().at(-1)).toContain("The note has no date.");
  await call.hangUp();
  const tracked = work.ledger.database.query("SELECT 1 FROM job_alerts WHERE session_id = 'line'");
  await until(() => tracked.get() === null);
  expect(told()).toEqual([]);
  expect(inbox()).toEqual([]);
});

test("a restart takes nothing of it", async () => {
  const { work, rings, told, inbox } = await setup();
  const call = await rings("inbound");
  await call.ask("They say the lamp is lit.", [has("remember The lamp is lit")]);
  await until(() => areDone(work));
  await work.kill();
  await until(() => told().length > 0);
  expect(told()).toEqual([expect.stringContaining("The lamp is lit")]);
  await until(() => inbox().length > 0);
});

test("a card of a call waits for the owner while the next call is up", async () => {
  const { work, rings, told, screen } = await setup();
  const first = await rings("inbound");
  await first.ask("They ask for the proofs.", [has("send_message The proofs come on Thursday")]);
  const waiting = () => work.ledger.requests.open().filter(({ state }) => state === "waiting");
  await until(() => waiting().length > 0);
  await first.hangUp();
  const second = await rings("outbound");
  await second.ask("They ask for a time.", [{ says: "Thursday at five." }]);
  // A card finds out within a tenth of a second that its owner is gone. One that is slower to do so
  // can only let this pass.
  await Bun.sleep(300);
  expect(waiting()).toHaveLength(1);
  expect(helpersOf(work)).toEqual(["running"]);
  expect(told()).toEqual([]);

  screen.elsewhere(screen.approval(await screen.sees()));
  await until(() => told().length > 0);
  expect(work.notes).toEqual(["send_message The proofs come on Thursday"]);
  expect(told()).toEqual([expect.stringContaining("The proofs come on Thursday")]);
});

test("a line that waits for the passphrase gets nothing of an earlier call, and the owner does later", async () => {
  const { work, rings, told } = await setup();
  await putPhoneLineSettings(work.runtime, {
    ownerPhoneNumbers: [OWNER_NUMBER],
    ownerNumberTestBypass: false,
    ownerPassphrase: "quiet harbour lantern",
  });
  const stranger = await rings("inbound");
  const release = work.holdWorkers();
  await stranger.ask("They say the mill is shut.", [has("remember The mill is shut")]);
  await stranger.hangUp();
  const locked = await rings("inbound", OWNER_NUMBER);
  expect(work.runtime.sessionAuthState("line")).toBe("owner_locked");
  expect(work.runtime.canHoldWorkerResults("line")).toBe(false);
  release();
  await until(() => areDone(work));
  expect(told()).toEqual([]);
  await locked.hangUp();
  await until(() => told().length > 0);
  expect(told()).toEqual([expect.stringContaining("The mill is shut")]);
});

test("the owner sees the work of a call in the chat, cannot change it from there and can stop it", async () => {
  const { work, rings, told } = await setup();
  const call = await rings("inbound");
  work.holdWorkers();
  await call.ask("They want the gate painted.", [has("remember The gate is painted")]);
  await call.hangUp();
  const next = await rings("inbound");
  await next.hangUp();
  let listed: ReturnType<typeof openRequestsIn> = [];
  const mac = await work.owner("mac");
  const asked = await mac.say(
    "stop",
    "Leave that thing with the gate.",
    [],
    [
      (text) => {
        listed = openRequestsIn(
          (JSON.parse(text) as { content: unknown }[])
            .map(({ content }) => (typeof content === "string" ? content : JSON.stringify(content)))
            .join("\n")
            .replaceAll('\\"', '"'),
        );
        return ["change_request", { request_id: listed[0]!.request_id }];
      },
      () => ["stop_request", { request_id: listed[0]!.request_id }],
    ],
  );
  expect(listed).toMatchObject([
    {
      request: "remember The gate is painted",
      for_a_call_with_somebody_else: `Call from ${NUMBER}`,
      state: "running",
      takes_changes: false,
    },
  ]);
  expect(asked[1]!.text).toContain("It belongs to a call with somebody else");
  expect(asked[2]!.text).toContain("stopped");
  await until(() => areDone(work));
  // The call has nothing left to tell of.
  const tracked = work.ledger.database.query("SELECT 1 FROM job_alerts WHERE session_id = 'line'");
  await until(() => tracked.get() === null);
  expect(told()).toEqual([]);
  expect(work.notes).toEqual([]);
});

const HANG_UP: Call = ["end_phone_call", { reason: "Agreed" }];
const FOUND = "The mooring has to be free by nine. Your notes say that the dinghy is still on it.";

test("what she found for a call that she placed and did not say there is in its report, once", async () => {
  const { work, places, rings, reports, told, inbox } = await setup();
  await places();
  const call = await rings("outbound");
  await call.ask("They can lift it at nine.", [HANG_UP, { says: FOUND }]);
  await until(() => reports().length > 0);
  await call.hangUp();
  expect(work.exchange().join("\n")).toContain(AFTER_CALL_WITHOUT_SUMMARY);
  expect(reports()).toEqual([expect.stringContaining(`Not said on the call`)]);
  expect(reports()[0]!.split(FOUND)).toHaveLength(2);
  const [item] = work.ledger.phoneErrands.listInboxItems({ limit: 5 });
  expect(item).toMatchObject({ kind: "call_summary", summary: expect.stringContaining(FOUND) });
  expect([told(), inbox()]).toEqual([[], []]);
});

for (const [kind, direction, language, isAsked] of [
  ["placed in English", "outbound", "en", true],
  ["placed in Spanish", "outbound", "es-ES", true],
  ["placed without an errand", "outbound", undefined, true],
  // Somebody writes up these for the owner, with what is still open.
  ["placed in Italian", "outbound", "it-IT", false],
  ["incoming", "inbound", undefined, false],
] as const)
  test(`after a call ${kind} she is ${isAsked ? "" : "not "}asked for what was left open on it`, async () => {
    const { work, places, rings } = await setup();
    if (language) await places(language);
    const call = await rings(direction);
    await call.ask("That was all.", [HANG_UP, { says: FOUND }]);
    const read = work.exchange().join("\n");
    expect(read).toContain(AFTER_CALL_WITH_OTHERS);
    expect(read.includes(AFTER_CALL_WITHOUT_SUMMARY)).toBe(isAsked);
  });

for (const direction of ["inbound", "outbound"] as const)
  test(`an ${direction} call that the other person ends has her answer in what the owner is told`, async () => {
    const { work, places, rings, reports, told, ofCallers } = await setup();
    if (direction === "outbound") await places();
    const call = await rings(direction);
    let release: (() => void) | undefined;
    const asked = call.ask("They can lift it at nine.", [
      () => {
        release = work.keepBusy();
        return ["list_reminders"];
      },
      HANG_UP,
      { says: FOUND },
    ]);
    await until(() => release !== undefined);
    await call.hangUp();
    release!();
    await asked;
    const messages = () => [...reports(), ...ofCallers(), ...told()];
    await until(() => messages().some((text) => text.includes(FOUND)));
    expect(work.exchange().join("\n")).toContain(
      `There is no active phone call to end. ${direction === "outbound" ? AFTER_CALL_WITHOUT_SUMMARY : AFTER_CALL_WITH_OTHERS}`,
    );
    // That somebody called has a message of its own, whatever came of the work.
    expect(messages().filter((text) => text.includes(FOUND))).toHaveLength(1);
    if (direction === "outbound") expect(messages()).toEqual(reports());
  });

test("the report of a call does not wait for good, and what it lacks is told after it", async () => {
  const { work, places, rings, reports, told } = await setup(1);
  await places();
  const call = await rings("outbound");
  let release: (() => void) | undefined;
  const asked = call.ask("They can lift it at nine.", [
    () => {
      release = work.keepBusy();
      return ["list_reminders"];
    },
    { says: FOUND },
  ]);
  await until(() => release !== undefined);
  await call.hangUp();
  await until(() => reports().length > 0);
  expect(told()).toEqual([]);
  release!();
  await asked;
  await until(() => told().length > 0);
  expect(told()).toEqual([expect.stringContaining(FOUND)]);
  expect(reports()).toEqual([expect.not.stringContaining(FOUND)]);
});

test("a helper that is still at work does not hold the report up, and is told of once it is done", async () => {
  const { work, places, rings, reports, told } = await setup();
  await places();
  const call = await rings("outbound");
  const release = work.holdWorkers();
  await call.ask("They can lift it at nine.", [
    has("remember The boat is lifted at nine"),
    HANG_UP,
    { says: FOUND },
  ]);
  await until(() => reports().length > 0);
  expect(reports()).toEqual([expect.stringContaining(FOUND)]);
  await call.hangUp();
  release();
  await until(() => told().length > 0);
  expect(told()).toEqual([expect.stringContaining("The boat is lifted at nine")]);
  expect(told()[0]).not.toContain(FOUND);
  expect(reports()).toHaveLength(1);
});

test("a report that was held alerts by itself, and nothing beside it alerts again", async () => {
  const { work, owner, places, rings, reports } = await setup();
  const store = work.ledger.phoneErrands;
  /** What the Mac has to show by now, and what of it is new there. It then shows that. */
  const onMac = async () => {
    const alerts = `http://127.0.0.1:${work.runtime.port}/v1/alerts`;
    const desktop = "desktop=5f0c1a52-6f3e-4b0a-9d0c-6f1f0f3f7a11";
    const asked = await fetch(`${alerts}?${desktop}&cards=1&idle=1`);
    const { current, items } = (await asked.json()) as {
      current: string[];
      items: { itemId: string }[];
    };
    const keys = items.map(({ itemId }) => `item:${itemId}`);
    if (keys.length > 0)
      await fetch(`${alerts}/ack?${desktop}`, { method: "POST", body: JSON.stringify({ keys }) });
    return { current, isNew: keys };
  };
  const keyOf = (text: string) => {
    const item = store.listInboxItems({ limit: 5 }).find(({ summary }) => summary.includes(text))!;
    return `item:${item.itemId}`;
  };

  // Her answer comes while a message of the same request still waits for the owner.
  await owner.say(
    "open",
    "When does the harbour open? Tell Nora too.",
    [],
    [has("send_message Hello"), { says: "It opens at eight." }],
  );
  const card = await owner.card();
  await until(async () => (await onMac()).current.length === 2);
  const answer = keyOf("It opens at eight.");
  expect(await onMac()).toMatchObject({ current: expect.arrayContaining([answer]), isNew: [] });

  await places();
  const call = await rings("outbound");
  let release: (() => void) | undefined;
  const asked = call.ask("They can lift it at nine.", [
    () => {
      release = work.keepBusy();
      return ["list_reminders"];
    },
    { says: FOUND },
  ]);
  await until(() => release !== undefined);
  await call.hangUp();
  await until(() => store.pendingOutcome("line") !== undefined);

  // Meanwhile that message goes out, and its result takes the place of the answer in their row.
  owner.approve(card);
  await until(() => work.notes.length > 0);
  await until(async () => (await onMac()).isNew.length > 0);
  const { current: shown } = await onMac();
  expect(shown).toHaveLength(1);
  expect(shown).not.toContain(answer);
  expect(reports()).toEqual([]);

  release!();
  await asked;
  await until(() => reports().length > 0);
  await until(async () => (await onMac()).isNew.length > 0);
  const report = keyOf(FOUND);
  const all = await onMac();
  expect(all.isNew).toEqual([]);
  expect(all.current.toSorted()).toEqual([...shown, report].toSorted());

  // They read one after the other, and hear of nothing that they were alerted to.
  const read = (key: string) => store.markInboxItemReviewed(key.slice("item:".length), "read");
  read(report);
  expect(await onMac()).toEqual({ current: shown, isNew: [] });
  read(shown[0]!);
  expect(await onMac()).toEqual({ current: [answer], isNew: [] });
});

test("a restart before the report has what she found leaves one report", async () => {
  const { work, places, rings, reports, told } = await setup();
  await places();
  const call = await rings("outbound");
  let isBusy = false;
  void call
    .ask("They can lift it at nine.", [
      () => {
        isBusy = true;
        work.keepBusy();
        return ["list_reminders"];
      },
    ])
    .catch(() => {});
  await until(() => isBusy);
  await call.hangUp();
  await until(() => work.ledger.phoneErrands.pendingOutcome("line") !== undefined);
  expect(reports()).toEqual([]);
  await work.kill();
  await work.runtime.outboundErrands.processScheduledWork();
  expect(reports()).toHaveLength(1);
  expect(told()).toEqual([]);
});
