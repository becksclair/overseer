/**
 * An update restarts the daemon while a call is up. What the owner had not heard by then must reach
 * the call that goes on, and she must not say again what they had.
 */
import { expect, spyOn, test } from "bun:test";
import { until } from "@overseer/test-support";
import { ApprovedCardStore } from "./approved-cards.ts";
import { PluginApprovals } from "./plugin-approvals.ts";
import { controlPrompts } from "./prompts/index.ts";
import type { HeardState, StillUnheard } from "@overseer/provider-openai";
import {
  androidCallTransport,
  createT3OperatorRuntime,
  FakeOpenAiRealtime,
  FakeOperator,
  managerFor,
  operatorFail,
  operatorFinish,
  operatorReply,
  resetCommand,
  runtimeDatabasePath,
} from "./runtime-fixture.ts";
import { voiceNoteTag } from "./voice-note.ts";

const REQUEST = "Count the files and name the branch";
const COUNTED = "There are four files.";
const BRANCH = "The branch is main.";
const NOTE = "Ask which of them they want.";
/** The same as the voice gets it. */
const LEFT = `${controlPrompts("en").leftToVoice}\n${NOTE}`;

const opened: { close: () => Promise<void> }[] = [];
const cleanUp = async () => {
  for (const one of opened.splice(0)) await one.close();
};

async function daemon(path: string, leg = "rtc_voice_1", gateway = new FakeOpenAiRealtime()) {
  gateway.providerSessionId = leg;
  const operator = new FakeOperator();
  const runtime = await createT3OperatorRuntime({
    ledgerPath: path,
    operators: managerFor(operator),
    openAiRealtime: gateway,
    partialReplyDelayMs: 20,
    // Some of these make a write fail.
    onError: () => {},
    authenticate: () => ({ kind: "device", deviceId: "phone" }),
    revokeAndroidDevice: () => true,
  });
  const transport = androidCallTransport(runtime);
  const revoke = () =>
    fetch(`http://127.0.0.1:${runtime.port}/v1/android/devices/self`, { method: "DELETE" });
  const { database } = runtime.ledger;
  const one = { ...transport, runtime, gateway, operator, database, revoke };
  opened.push(one);
  return one;
}
type Daemon = Awaited<ReturnType<typeof daemon>>;

/** She hands over a request on this connection of the call. */
async function asks(
  { runtime, operator }: Pick<Daemon, "runtime" | "operator">,
  providerCallId = "asked",
  providerSessionId = "rtc_voice_1",
) {
  const sent = operator.actions.length;
  await runtime.handleOpenAiFunctionCall({
    voiceSessionId: "voice-1",
    providerSessionId,
    providerCallId,
    name: "delegate_to_operator",
    instruction: REQUEST,
  });
  await until(() => operator.actions.length > sent);
}

/** A call on the phone that has just handed over a request. */
async function calling(gateway?: FakeOpenAiRealtime) {
  const path = runtimeDatabasePath();
  const one = await daemon(path, undefined, gateway);
  const id = crypto.randomUUID();
  const epoch = await one.control("start", id);
  expect((await one.call("POST", epoch, id)).ok).toBeTrue();
  await asks(one);
  return { ...one, path, id, epoch };
}
type Calling = Awaited<ReturnType<typeof calling>>;

/** It stops as for an update, or it is killed: then the ledger is as it was at that moment. */
async function stopped(one: Calling, how: "stopped" | "killed") {
  opened.splice(opened.indexOf(one as never), 1);
  const path = how === "killed" ? runtimeDatabasePath() : one.path;
  if (how === "killed") one.database.exec(`VACUUM INTO '${path}'`);
  await one.close();
  return path;
}

/** The phone goes on with its call, on a new connection to the same or another daemon. */
async function goOn(
  one: Pick<Daemon, "control" | "call" | "gateway">,
  id: string,
  leg = "rtc_voice_2",
  /** Only its media fails, so the connection to the daemon stays. */
  kept?: number,
) {
  one.gateway.providerSessionId = leg;
  const epoch = kept ?? (await one.control("resume", id));
  expect((await one.call("DELETE", epoch, id, { reason: "media-recovery" })).ok).toBeTrue();
  expect((await one.call("POST", epoch, id)).ok).toBeTrue();
  const created = one.gateway.created.at(-1) as { stillUnheard?: () => StillUnheard };
  return { epoch, still: created.stillUnheard! };
}

async function restarted(one: Calling, how: "stopped" | "killed" = "stopped", leg = "rtc_voice_2") {
  const next = await daemon(await stopped(one, how), leg);
  return { ...next, ...(await goOn(next, one.id, leg)) };
}

/** With something that only the voice gets. */
const noted = `${COUNTED}\n<${voiceNoteTag("voice-1")}>${NOTE}</${voiceNoteTag("voice-1")}>`;
const answered = async ({ operator, gateway }: Calling, text = COUNTED) => {
  operatorReply(operator, "answer", text);
  operatorFinish(operator, "ended");
  await until(() => gateway.outputs.length === 1);
};
const toldPart = async ({ operator, gateway }: Calling, text = COUNTED) => {
  operatorReply(operator, "part", text);
  await until(() => gateway.outputs.length === 1);
  const summary = text === noted ? `${COUNTED}\n\n${LEFT}` : text;
  expect(gateway.outputs[0]!.output).toEqual({ status: "partial", summary });
};
/** The gateway learns more about what the owner has heard of an output. */
const hears = ({ gateway }: Pick<Daemon, "gateway">, ...states: HeardState[]) =>
  gateway.heard[0]!(states);
/** When the task that they asked for ended. */
const completedAt = ({ database }: Pick<Daemon, "database">) =>
  Date.parse(
    database
      .query<{ at: string }, []>(`
        SELECT e.envelope_json ->> '$.createdAt' AS at FROM delegations d
        JOIN session_events e ON e.session_id = d.session_id
          AND e.sequence = d.terminal_event_sequence
      `)
      .get()!.at,
  );
const summaries = ({ answers }: StillUnheard) => answers.map(({ output }) => output.summary);
const column = ({ database }: Pick<Daemon, "database">) =>
  database.query<{ unheard: string | null }, []>("SELECT unheard FROM call_records").all();
const candidate = ({ database }: Pick<Daemon, "database">) =>
  database.query<{ state: string }, []>("SELECT state FROM late_outcome_candidates").get();
const lateDelivery = async ({ nextDelivery }: Pick<Daemon, "nextDelivery">) => {
  for (;;) {
    const { delivery } = await nextDelivery();
    if (delivery.payload.kind === "late_outcome") return delivery;
  }
};
const lateResult = async (one: Pick<Daemon, "nextDelivery">): Promise<string> =>
  (await lateDelivery(one)).payload.outcome.information;

test.each(["stopped", "killed"] as const)(
  "an answer that was still open is not yet heard on the call that goes on (%s)",
  async (how) => {
    try {
      const one = await calling();
      await answered(one);
      const sentAt = completedAt(one);
      const next = await restarted(one, how);
      expect(next.still()).toEqual({
        answers: [
          expect.objectContaining({
            output: { status: "completed", summary: COUNTED },
            request: REQUEST,
            states: [],
            turns: 0,
            sentAt,
          }),
        ],
        looks: [],
      });
    } finally {
      await cleanUp();
    }
  },
);

test("what it does not know of the cards is asked by when it was written", async () => {
  const waits = { sameOne: false, newOne: true };
  using changed = spyOn(PluginApprovals.prototype, "changedSince").mockReturnValue({
    now: ["done"],
    waits,
  });
  try {
    const one = await calling();
    await answered(one);
    const written = one.database
      .query<{ at: string }, []>(`
        SELECT envelope_json ->> '$.createdAt' AS at FROM session_events
        WHERE event_type = 'AssistantTurnFinal'
      `)
      .get()!.at;
    const [answer] = (await restarted(one)).still().answers;
    expect(answer!.changedSince!()).toBe(
      controlPrompts("en").cardsChanged({ now: ["done"], waits }),
    );
    expect(changed).toHaveBeenLastCalledWith("voice-1", 1, Date.parse(written));
  } finally {
    await cleanUp();
  }
});

test("since when it was known what came of an approval is asked by when it ended", async () => {
  using known = spyOn(PluginApprovals.prototype, "outcomeKnownAt").mockReturnValue(1_234);
  try {
    const one = await calling();
    await answered(one);
    const endedAt = completedAt(one);
    const [answer] = (await restarted(one)).still().answers;
    expect(answer!.outcomeKnownAt).toBe(1_234);
    expect(known).toHaveBeenLastCalledWith("voice-1", expect.any(String), endedAt);
  } finally {
    await cleanUp();
  }
});

test.each([
  ["had been refused by then", "refused", -5],
  // Nobody is left to hear what became of it, so it is unknown from the restart on.
  ["was still under way", "approved", 0],
] as const)(
  "a card that %s says so after the restart as well",
  async (_name, state, sinceTheEnd) => {
    try {
      const one = await calling();
      await answered(one);
      const endedAt = completedAt(one);
      const { taskId } = one.database
        .query<{ taskId: string }, []>("SELECT task_id AS taskId FROM delegations")
        .get()!;
      new ApprovedCardStore(one.database).add({
        approvalId: "card",
        sessionId: "voice-1",
        threadGeneration: 1,
        taskId,
        plugin: "whatsapp",
        tool: "send",
        sendsMessage: true,
        at: endedAt - 10,
        state,
        since: endedAt + sinceTheEnd,
        matches: [],
      });
      const [answer] = (await restarted(one)).still().answers;
      expect(answer!.outcomeKnownAt).toBe(endedAt + sinceTheEnd);
    } finally {
      await cleanUp();
    }
  },
);

test("what was known of it goes on with it, over a second restart too", async () => {
  try {
    const one = await calling();
    await answered(one);
    hears(one, "noted");
    one.runtime.recordVoiceTurn({
      voiceSessionId: "voice-1",
      providerSessionId: "rtc_voice_1",
      role: "user",
      text: "One moment.",
      startMs: 9_000,
    });
    const next = await restarted(one);
    const [answer] = next.still().answers;
    expect(answer).toMatchObject({ states: ["noted"], turns: 1 });
    answer!.onHeard(["noted", "unclear"]);
    expect(next.still().answers[0]!.states).toEqual(["noted", "unclear"]);
    answer!.onHeard(["settled"]);
    expect(next.still().answers).toEqual([]);
  } finally {
    await cleanUp();
  }
});

test("one that they have heard is not told again", async () => {
  try {
    const one = await calling();
    await answered(one);
    hears(one, "settled");
    expect((await restarted(one)).still().answers).toEqual([]);
  } finally {
    await cleanUp();
  }
});

test("a kill while it is being given leaves it open", async () => {
  try {
    const gateway = new FakeOpenAiRealtime();
    let given = 0;
    gateway.sendFunctionOutput = () => (given++, new Promise(() => {}));
    const one = await calling(gateway);
    operatorReply(one.operator, "answer", COUNTED);
    operatorFinish(one.operator, "ended");
    await until(() => given === 1);
    const next = await restarted(one, "killed");
    expect(summaries(next.still())).toEqual([COUNTED]);
  } finally {
    await cleanUp();
  }
});

test("of a failure that is being given then, what had come in before it is open too", async () => {
  try {
    const gateway = new FakeOpenAiRealtime();
    const one = await calling(gateway);
    const give = gateway.sendFunctionOutput.bind(gateway);
    let given = 0;
    gateway.sendFunctionOutput = async (input) => {
      if (!(input.output as { finishedParts?: string }).finishedParts) return give(input);
      given++;
      await new Promise(() => {});
    };
    operatorReply(one.operator, "answer", COUNTED);
    operatorFail(one.operator, "failed");
    await until(() => one.operator.actions.length === 2);
    operatorFail(one.operator, "failed again");
    await until(() => given === 1);
    const next = await restarted(one, "killed");
    expect(next.still().answers.map(({ output }) => output.status)).toEqual(["partial", "failed"]);
  } finally {
    await cleanUp();
  }
});

test.each(["stopped", "killed"] as const)(
  "of a failure that waited then, what had come in before it is with the late result (%s)",
  async (how) => {
    try {
      const gateway = new FakeOpenAiRealtime();
      const one = await calling(gateway);
      Object.assign(gateway, {
        sendFunctionOutput: async ({ output }: { output: { status: string } }) =>
          output.status === "retrying" ? undefined : "held_back",
      });
      operatorReply(one.operator, "answer", COUNTED);
      operatorFail(one.operator, "failed");
      await until(() => one.operator.actions.length === 2);
      operatorFail(one.operator, "failed again");
      const waits = () =>
        one.database
          .query<{ is: number }, []>(
            "SELECT 1 AS 'is' FROM delegations WHERE callback_state = 'eligible'",
          )
          .get();
      await until(() => waits() !== null);
      const next = await restarted(one, how);
      const late = next.database
        .query<{ information: string }, []>("SELECT information FROM late_outcome_candidates")
        .all();
      expect(late.map(({ information }) => information.split(COUNTED).length)).toEqual([2]);
      expect(next.still().answers).toEqual([]);
    } finally {
      await cleanUp();
    }
  },
);

test("so does a write that fails, also one that would have settled it", async () => {
  try {
    const one = await calling();
    one.database.exec(`
      CREATE TRIGGER full BEFORE UPDATE OF unheard ON call_records WHEN NEW.unheard <> '{}'
      BEGIN SELECT RAISE(FAIL, 'disk full'); END
    `);
    await answered(one);
    hears(one, "settled");
    one.database.exec("DROP TRIGGER full");
    expect(column(one)).toEqual([{ unheard: "{}" }]);
    expect(summaries((await restarted(one)).still())).toEqual([COUNTED]);
  } finally {
    await cleanUp();
  }
});

test("it goes on with every request that it can be to, and with what was left for her", async () => {
  try {
    const one = await calling();
    await one.runtime.handleOpenAiFunctionCall({
      voiceSessionId: "voice-1",
      providerSessionId: "rtc_voice_1",
      providerCallId: "added",
      name: "steer_operator",
      instruction: "And who wrote\n the last commit?",
    });
    await until(() => one.operator.actions.length === 2);
    operatorReply(one.operator, "answer", noted);
    operatorFinish(one.operator, "ended");
    await until(() => one.gateway.outputs.length === 2);
    const known = {
      request: `${REQUEST}\nAnd who wrote the last commit?`,
      notesToHer: [{ shown: LEFT, words: NOTE }],
    };
    expect(one.gateway.outputs[1]).toMatchObject(known);
    expect((await restarted(one)).still().answers).toMatchObject([known]);
  } finally {
    await cleanUp();
  }
});

test("what had come in before a failure is open with it", async () => {
  try {
    const one = await calling();
    operatorReply(one.operator, "answer", COUNTED);
    operatorFail(one.operator, "failed");
    await until(() => one.operator.actions.length === 2);
    operatorFail(one.operator, "failed again");
    await until(() => one.gateway.outputs.some(({ output }) => (output as any).finishedParts));
    const next = await restarted(one);
    const { answers } = next.still();
    expect(answers.map(({ output }) => output.status)).toEqual(["partial", "failed"]);
    expect(answers[0]!.output.summary).toBe(COUNTED);
  } finally {
    await cleanUp();
  }
});

test("both are settled once they have heard the failure", async () => {
  try {
    const one = await calling();
    operatorReply(one.operator, "answer", COUNTED);
    operatorFail(one.operator, "failed");
    await until(() => one.operator.actions.length === 2);
    operatorFail(one.operator, "failed again");
    const at = () =>
      one.gateway.outputs.findIndex(({ output }) => (output as any).status === "failed");
    await until(() => at() >= 0);
    one.gateway.heard[at()]!(["settled"]);
    expect((await restarted(one)).still().answers).toEqual([]);
  } finally {
    await cleanUp();
  }
});

test("a result that ends after the restart leaves out the part she had told", async () => {
  try {
    const one = await calling();
    await toldPart(one);
    hears(one, "settled");
    const next = await restarted(one);
    expect(next.still().answers).toEqual([]);
    operatorReply(next.operator, "rest", BRANCH);
    operatorFinish(next.operator, "ended");
    expect(await lateResult(next)).toBe(BRANCH);
    // The conversation has all of it.
    const { events } = next.runtime.ledger.replay("voice-1", 0);
    expect(events.find(({ type }) => type === "TaskCompleted")?.payload).toEqual({
      summary: `${COUNTED}\n\n${BRANCH}`,
    });
  } finally {
    await cleanUp();
  }
});

test("of a result that was told in parts only what is open is left", async () => {
  try {
    const one = await calling();
    await toldPart(one);
    hears(one, "settled");
    operatorReply(one.operator, "rest", BRANCH);
    operatorFinish(one.operator, "ended");
    await until(() => one.gateway.outputs.length === 2);
    expect(summaries((await restarted(one)).still())).toEqual([BRANCH]);
  } finally {
    await cleanUp();
  }
});

test("nothing is left of one whose parts were all of it", async () => {
  try {
    const one = await calling();
    await toldPart(one);
    hears(one, "settled");
    operatorFinish(one.operator, "ended");
    await until(() => one.gateway.outputs.length === 2);
    expect((await restarted(one)).still().answers).toEqual([]);
  } finally {
    await cleanUp();
  }
});

test("nor is it told again if it ends after the restart", async () => {
  try {
    const one = await calling();
    await toldPart(one, noted);
    const next = await restarted(one);
    operatorFinish(next.operator, "ended");
    await until(() => candidate(next) !== null);
    await next.control("resume", one.id);
    expect(candidate(next)).toEqual({ state: "hidden" });
    // The note was given with the part, so the owner does not find it as one that was not.
    const { events } = next.runtime.ledger.replay("voice-1", 0);
    const texts = events.flatMap(({ payload }) => ("text" in payload ? [payload.text] : []));
    expect(texts).toEqual([COUNTED]);
    expect(events.find(({ type }) => type === "TaskCompleted")?.payload).toEqual({
      summary: COUNTED,
    });
  } finally {
    await cleanUp();
  }
});

test.each(["down", "back"])(
  "the rest is news to a call on which they have spoken since, also if the line was %s",
  async (line) => {
    using known = spyOn(PluginApprovals.prototype, "outcomeKnownAt").mockReturnValue(1_234);
    try {
      const one = await calling();
      await toldPart(one);
      hears(one, "settled");
      const speakAndFinish = async (providerSessionId: string) => {
        one.runtime.recordVoiceTurn({
          voiceSessionId: "voice-1",
          providerSessionId,
          role: "user",
          text: "One moment.",
          startMs: 9_000,
        });
        operatorReply(one.operator, "rest", BRANCH);
        operatorFinish(one.operator, "ended");
        await until(() => candidate(one) !== null);
      };
      const epoch = await one.control("resume", one.id);
      const recovery = { reason: "media-recovery" } as const;
      expect((await one.call("DELETE", epoch, one.id, recovery)).ok).toBeTrue();
      if (line === "down") await speakAndFinish("rtc_voice_1");
      one.gateway.providerSessionId = "rtc_voice_2";
      expect((await one.call("POST", epoch, one.id)).ok).toBeTrue();
      if (line === "back") await speakAndFinish("rtc_voice_2");
      const news = one.gateway.watched.filter(({ key }) => key.startsWith("earlier-work:"));
      expect(news).toHaveLength(1);
      expect(news[0]!.brief).toContain(JSON.stringify(BRANCH));
      expect(news[0]!.outcomeKnownAt).toBe(1_234);
      expect(known).toHaveBeenCalled();
      expect(candidate(one)).toEqual({ state: "presented" });
    } finally {
      await cleanUp();
    }
  },
);

test("so does one that ends after an ordinary reconnect", async () => {
  try {
    const one = await calling();
    await toldPart(one);
    await goOn(one, one.id);
    operatorReply(one.operator, "rest", BRANCH);
    operatorFinish(one.operator, "ended");
    expect(await lateResult(one)).toBe(BRANCH);
  } finally {
    await cleanUp();
  }
});

test("a part that they may have missed is open by itself", async () => {
  try {
    const one = await calling();
    await toldPart(one);
    const next = await restarted(one);
    const { answers } = next.still();
    expect(answers.map(({ output }) => output)).toEqual([{ status: "partial", summary: COUNTED }]);
    expect(answers[0]!.isPending!()).toBeTrue();

    // What it rested on is taken back, so nobody may tell it any more.
    next.operator.emit({
      kind: "cancelled",
      reason: "source-withdrawn",
      eventId: "withdrawn",
      threadId: next.operator.target.threadId,
    });
    await until(() => !answers[0]!.isPending!());
    expect(next.still().answers).toEqual([]);
  } finally {
    await cleanUp();
  }
});

test("a part without a trace of being told is given with the rest", async () => {
  try {
    const one = await calling();
    one.database.exec(`
      CREATE TRIGGER full BEFORE UPDATE OF unheard ON call_records
      BEGIN SELECT RAISE(FAIL, 'disk full'); END
    `);
    await toldPart(one);
    one.database.exec("DROP TRIGGER full");
    await goOn(one, one.id);
    operatorReply(one.operator, "rest", BRANCH);
    operatorFinish(one.operator, "ended");
    expect(await lateResult(one)).toBe(`${COUNTED}\n\n${BRANCH}`);
  } finally {
    await cleanUp();
  }
});

test.each(["before", "after"])(
  "a result that comes %s the phone is back reaches the call that goes on",
  async (when) => {
    try {
      const one = await calling();
      const next = await daemon(await stopped(one, "stopped"), "rtc_voice_2");
      const end = async () => {
        operatorReply(next.operator, "answer", COUNTED);
        operatorFinish(next.operator, "ended");
        await until(
          () => next.database.query("SELECT 1 FROM late_outcome_candidates").get() !== null,
        );
      };
      if (when === "before") await end();
      await next.control("resume", one.id);
      if (when === "after") await end();
      expect(await lateResult(next)).toBe(COUNTED);
    } finally {
      await cleanUp();
    }
  },
);

/** Work that an earlier connection asked for ends. The device shows it, and `take` says so. */
async function endsLate(one: Daemon, text = COUNTED) {
  operatorReply(one.operator, `says ${text}`, text);
  operatorFinish(one.operator, `ended with ${text}`);
  const { recipientId, voiceSessionId, owner, connectionEpoch, ...delivery } =
    await lateDelivery(one);
  const ack = {
    recipientId,
    voiceSessionId,
    owner,
    connectionEpoch,
    expectedThreadGeneration: delivery.threadGeneration,
    expectedContextEpoch: delivery.contextEpoch,
    throughCursor: delivery.cursor,
    receipt: "local_client",
  };
  return {
    async take() {
      one.send({ type: "client.delivery.ack", ack });
      await until(() => one.gateway.late.length > 0);
    },
  };
}

test.each([
  ["the phone reconnects", true],
  ["only its media fails", false],
])("a late result is followed once the device has taken it, also after %s", async (_, resumes) => {
  try {
    const one = await calling();
    const next = await restarted(one);
    const { take } = await endsLate(next);
    // Until then the device is given it again.
    expect(next.gateway.late).toEqual([]);
    expect(next.still().answers).toEqual([]);
    await take();
    expect(next.gateway.late).toMatchObject([
      { output: { status: "completed", summary: COUNTED }, request: REQUEST, states: [] },
    ]);
    const { id } = next.gateway.late[0]!;
    expect(id).toBeDefined();

    const { still } = await goOn(next, one.id, "rtc_voice_3", resumes ? undefined : next.epoch);
    expect(still().answers).toMatchObject([{ id, output: { summary: COUNTED } }]);
    still().answers[0]!.onHeard(["settled"]);
    expect(still().answers).toEqual([]);
  } finally {
    await cleanUp();
  }
});

test("of two late results only the one that the device has taken is followed", async () => {
  try {
    const one = await calling();
    const second = await restarted(one);
    await (await endsLate(second)).take();
    await asks(second, "again", "rtc_voice_2");
    const third = await restarted({ ...one, ...second }, "stopped", "rtc_voice_3");
    await endsLate(third, BRANCH);
    expect(summaries(third.still())).toEqual([COUNTED]);
  } finally {
    await cleanUp();
  }
});

test.each(["ended", "another"])(
  "a result is not put into a call that is not the one that asked (%s)",
  async (which) => {
    try {
      const one = await calling();
      if (which === "ended") expect((await one.call("DELETE", one.epoch, one.id)).ok).toBeTrue();
      const next = await daemon(await stopped(one, "stopped"), "rtc_voice_2");
      operatorReply(next.operator, "answer", COUNTED);
      operatorFinish(next.operator, "ended");
      await until(() => candidate(next) !== null);
      const id = which === "ended" ? one.id : crypto.randomUUID();
      const epoch = await next.control("resume", id);
      // Another call is up, so its phone can come back too.
      if (which === "another") {
        expect((await next.call("POST", epoch, id)).ok).toBeTrue();
        await next.control("resume", id);
      }
      expect(candidate(next)).toEqual({ state: "hidden" });
    } finally {
      await cleanUp();
    }
  },
);

test("what an earlier call left open is not for the next one", async () => {
  try {
    const one = await calling();
    await answered(one);
    expect((await one.call("DELETE", one.epoch, one.id)).ok).toBeTrue();
    const id = crypto.randomUUID();
    const epoch = await one.control("resume", id);
    expect((await one.call("POST", epoch, id)).ok).toBeTrue();
    expect((await restarted({ ...one, id })).still().answers).toEqual([]);
  } finally {
    await cleanUp();
  }
});

test("of a look only that something is open is kept", async () => {
  try {
    const one = await calling();
    const call = { voiceSessionId: "voice-1", providerSessionId: "rtc_voice_1" };
    one.gateway.looksObserver!(call, ["look", "mac"]);
    one.gateway.looksObserver!(call, ["mac"]);
    expect((await restarted(one)).still()).toEqual({ answers: [], looks: ["mac"] });
  } finally {
    await cleanUp();
  }
});

test("a Reset leaves nothing to tell", async () => {
  try {
    const one = await calling();
    await answered(one);
    const call = { voiceSessionId: "voice-1", providerSessionId: "rtc_voice_1" };
    one.gateway.looksObserver!(call, ["look"]);
    one.send({ ...resetCommand("voice-1", one.epoch), source: "android" });
    await until(() => column(one)[0]!.unheard === "{}");
    expect((await restarted(one)).still()).toEqual({ answers: [], looks: [] });
  } finally {
    await cleanUp();
  }
});

test("a Reset takes it in the same step, so that no kill can come in between", async () => {
  try {
    const gateway = new FakeOpenAiRealtime();
    const one = await calling(gateway);
    await answered(one);
    const call = { voiceSessionId: "voice-1", providerSessionId: "rtc_voice_1" };
    gateway.looksObserver!(call, ["look"]);
    // The first to hear of it once it is written.
    const seen: unknown[] = [];
    Object.assign(gateway, { forgetConversation: () => void seen.push(...column(one)) });
    one.send({ ...resetCommand("voice-1", one.epoch), source: "android" });
    await until(() => seen.length > 0);
    expect(seen).toEqual([{ unheard: "{}" }]);
  } finally {
    await cleanUp();
  }
});

test.each([
  ["after a restart, before it came back", "unknown"],
  ["after a restart, once it was back", "back"],
  ["by the phone while it had no media", "waiting"],
  ["as its phone was revoked before it came back", "revoked"],
])("nothing is kept of a call that hung up %s", async (_, when) => {
  try {
    const one = await calling();
    await answered(one);
    let { epoch } = one;
    let next: Daemon = one;
    if (when === "waiting") {
      const reason = "media-recovery";
      epoch = await one.control("resume", one.id);
      expect((await one.call("DELETE", epoch, one.id, { reason })).ok).toBeTrue();
    } else {
      next = await daemon(await stopped(one, "stopped"), "rtc_voice_2");
      if (when !== "unknown") epoch = await next.control("resume", one.id);
    }
    expect(column(next)).not.toEqual([{ unheard: null }]);
    const ended =
      when === "revoked" ? await next.revoke() : await next.call("DELETE", epoch, one.id);
    expect(ended.ok).toBeTrue();
    expect(column(next)).toEqual([{ unheard: null }]);
  } finally {
    await cleanUp();
  }
});

test("nothing is kept of a call that ended, also if more is learned then", async () => {
  try {
    const one = await calling();
    await answered(one);
    hears(one, "noted");
    expect(column(one)[0]!.unheard).toContain("noted");
    expect((await one.call("DELETE", one.epoch, one.id)).ok).toBeTrue();
    hears(one, "settled");
    expect(column(one)).toEqual([{ unheard: null }]);
  } finally {
    await cleanUp();
  }
});

test("the ledger keeps IDs and states, and no word of anyone", async () => {
  try {
    const one = await calling();
    await toldPart(one);
    operatorReply(one.operator, "rest", BRANCH);
    operatorFinish(one.operator, "ended");
    await until(() => one.gateway.outputs.length === 2);
    one.gateway.heard[1]!(["likely", "noted"]);
    const { delegation } = one.database
      .query<{ delegation: string }, []>("SELECT delegation_id AS delegation FROM delegations")
      .get()!;
    const kept = JSON.parse(column(one)[0]!.unheard!);
    expect(kept).toEqual({
      parts: { "t3:part:assistant-text": [] },
      answers: { [delegation]: ["likely", "noted"] },
    });
    expect(delegation).toMatch(/^[\w:-]+$/);
  } finally {
    await cleanUp();
  }
});
