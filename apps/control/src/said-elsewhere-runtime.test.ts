/**
 * The owner has one conversation with her, whatever device it goes on. What was said on one is known
 * on the others, on the real daemon runtime with scripted models.
 */
import { afterEach, describe, expect, setSystemTime, test } from "bun:test";
import type { LiveCallStart } from "@overseer/provider-openai";
import type { Sources } from "@overseer/protocol";
import { until } from "@overseer/test-support";
import { enrollPhone, onCleanup, outcomes, useBrainDaemon } from "./brain-driver-daemon.ts";
import { task } from "./brain-driver-fixture.ts";
import { recordTaskSources } from "./conversation-archive.ts";
import type { Ledger } from "./ledger.ts";
import { exchange, excludeTask, reset, startSession } from "./main-conversation-fixture.ts";
import { ControlSocket, FakePhoneRealtime, openCall } from "./phone-runtime-fixture.ts";
import { send, startTypedWork } from "./typed-work-fixture.ts";

useBrainDaemon();
afterEach(() => void setSystemTime());

const MAC = "mac";
const PHONE = "phone";
const HANDSET = "handset";

async function devices(
  options: Parameters<typeof startTypedWork>[0] = {},
  chatLane?: Parameters<typeof startTypedWork>[1],
) {
  const realtime = new FakePhoneRealtime();
  const work = await startTypedWork({ openAiRealtime: realtime, ...options }, chatLane);
  enrollPhone(work.ledger, HANDSET);
  const onPhone = () => work.owner(PHONE, HANDSET);
  const onMac = () => work.owner(MAC);
  /** What a call was told as it was offered to the provider. */
  const told = () => {
    const input = realtime.created.at(-1)! as (typeof realtime.created)[number] & {
      current?: () => LiveCallStart;
    };
    return {
      first: input.persona.effectiveLiveInstructions,
      offered: () => input.current?.()?.effectiveLiveInstructions,
      snapshot: JSON.stringify(input.contextSnapshot),
    };
  };
  /** Sends the owner's words and does not wait for the answer. */
  const ask = ({ socket }: Awaited<ReturnType<typeof onMac>>, sessionId: string, id: string) => {
    const source = sessionId === PHONE ? "android" : "desktop";
    socket.send({ ...task(sessionId, socket.epoch, id, `Request ${id}`), source });
  };
  const hangUp = (sessionId: string, epoch: number) =>
    fetch(`http://127.0.0.1:${work.runtime.port}/v1/openai/calls`, {
      method: "DELETE",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ sessionId, connectionEpoch: epoch }),
    });
  /** A call on the session, with what was said on it, that then ends. */
  const callOn = async (
    sessionId: string,
    epoch: number,
    said: readonly [role: "user" | "assistant", text: string, sources?: Sources][],
  ) => {
    await openCall(work.runtime, sessionId, epoch);
    const call = { voiceSessionId: sessionId, providerSessionId: `rtc_${sessionId}` };
    for (const [index, [role, text, sources = []]] of said.entries())
      await work.runtime.recordVoiceTurn({ ...call, role, text, sources, startMs: index * 1_000 });
    await hangUp(sessionId, epoch);
  };
  /** What somebody else is told once she said something on a call. */
  const heardAfter = async (providerSessionId: string, text: string) => {
    await work.runtime.recordVoiceTurn({
      voiceSessionId: MAC,
      providerSessionId,
      role: "assistant",
      text,
      sources: [],
      startMs: 9_000,
    });
    return async () => {
      const garden = await work.owner("garden");
      const [request] = await garden.say(crypto.randomUUID(), "Any news?", [], []);
      return request!.text;
    };
  };
  return { ...work, work, realtime, onPhone, onMac, told, ask, hangUp, callOn, heardAfter };
}

const count = (text: string, words: string) => text.split(words).length - 1;

test("what is typed on one device is known on the other, once, also after a restart", async () => {
  const { work, onMac, onPhone } = await devices();
  let [mac, phone] = [await onMac(), await onPhone()];
  await phone.say("p1", "Dinner with Nora is on Saturday", [], []);
  const [first] = await mac.say("m1", "What do I cook?", [], []);
  expect(count(first!.text, "Owner: Dinner with Nora is on Saturday")).toBe(1);
  // Nothing is new, and what was told before stays in the thread.
  const [second] = await mac.say("m2", "And for dessert?", [], []);
  expect(count(second!.text, "BEGIN WHAT WAS SAID ELSEWHERE")).toBe(1);

  const [back] = await phone.say("p2", "Where were we?", [], []);
  for (const words of ["Owner: What do I cook?", "Owner: And for dessert?"])
    expect(count(back!.text, words)).toBe(1);
  expect(back!.text).not.toContain("Owner: Dinner with Nora is on Saturday");

  await work.restart();
  [mac, phone] = [await onMac(), await onPhone()];
  const [third] = await mac.say("m3", "Is there a recipe?", [], []);
  expect(count(third!.text, "Owner: Dinner with Nora is on Saturday")).toBe(1);
  expect(count(third!.text, "Owner: Where were we?")).toBe(1);
  const [fourth] = await phone.say("p3", "Thank you", [], []);
  expect(count(fourth!.text, "Owner: What do I cook?")).toBe(1);
  expect(count(fourth!.text, "Owner: Is there a recipe?")).toBe(1);
});

test("what is agreed on a call is known where the owner types, there and elsewhere", async () => {
  const { onMac, onPhone, callOn } = await devices();
  const [mac, phone] = [await onMac(), await onPhone()];
  await callOn(PHONE, phone.socket.epoch, [
    ["user", "Let us meet at the lighthouse."],
    ["assistant", "The lighthouse it is."],
  ]);
  for (const [id, owner] of Object.entries({ mac, phone })) {
    const [request] = await owner.say(`after-${id}`, "Where do we meet?", [], []);
    expect(count(request!.text, "Owner: Let us meet at the lighthouse.")).toBe(1);
    expect(count(request!.text, "You: The lighthouse it is.")).toBe(1);
  }
});

test("a question asked while another device's job runs waits for it, and knows its answer", async () => {
  const { ask, onMac, onPhone, keepBusy, requests, ledger, state } = await devices();
  const [mac, phone] = [await onMac(), await onPhone()];
  const finish = keepBusy();
  ask(phone, PHONE, "plan");
  await until(() => requests.length === 1);
  await mac.leave("other", "Is the plan ready?", []);
  expect(state("plan")).toBe("active");
  finish();
  await until(() => outcomes(ledger, MAC).length === 1);
  expect(requests).toHaveLength(2);
  // What is given is read as the request is sent, not as it was made.
  expect(count(requests[1]!.text, "Owner: Request plan")).toBe(1);
  expect(count(requests[1]!.text, "You: Done")).toBe(1);
});

describe("what is taken back", () => {
  test("a Reset on one device takes its words from the other", async () => {
    const { ledger, onMac, onPhone } = await devices();
    const [mac, phone] = [await onMac(), await onPhone()];
    await phone.say("p1", "The key is under the blue pot", [], []);
    const [told] = await mac.say("m1", "Good morning", [], []);
    expect(told!.text).toContain("blue pot");
    reset(ledger, PHONE);
    const [later] = await mac.say("m2", "Where is the key?", [], []);
    expect(later!.text).not.toContain("blue pot");
  });

  test("a task kept out of memory stops a request that knows of it, and is not in the next", async () => {
    const { ask, state, ledger, onMac, onPhone, keepBusy, requests } = await devices();
    const [mac, phone] = [await onMac(), await onPhone()];
    await phone.say("p1", "The key is under the blue pot", [], []);
    const finish = keepBusy();
    ask(mac, MAC, "early");
    await until(() => requests.length === 2);
    expect(requests[1]!.text).toContain("blue pot");
    excludeTask(ledger, PHONE, "task-p1");
    await until(() => state("early") === "cancelled");
    finish();
    const [later] = await mac.say("m2", "Where is the key?", [], []);
    expect(later!.text).not.toContain("blue pot");
    expect(later!.text).toContain("Request early");
  });
});

/** That a request has what a call said, without the turns that were about a screen. */
const expectTheRest = (text: string) => {
  for (const words of ["crossword", "marigold"]) expect(text).not.toContain(words);
  expect(count(text, "Owner: Then we need stamps.")).toBe(1);
};
describe("a call of the session itself", () => {
  test("loses the words that turn out to be about a screen, also where it was made", async () => {
    const { work, onMac, onPhone, callOn } = await devices();
    let [mac, phone] = [await onMac(), await onPhone()];
    await callOn(MAC, mac.socket.epoch, [
      ["user", "Read me the crossword."],
      ["assistant", "Seven down is marigold."],
      ["user", "Then we need stamps."],
    ]);
    const [told] = await mac.say("m1", "Good morning", [], []);
    for (const words of ["crossword", "marigold", "stamps"]) expect(told!.text).toContain(words);
    const turns = [
      ["user", "Read me the crossword."],
      ["assistant", "Seven down is marigold."],
    ] as const;
    for (const [index, [role, text]] of turns.entries())
      await work.runtime.recordVoiceTurn({
        voiceSessionId: MAC,
        providerSessionId: `rtc_${MAC}`,
        role,
        text,
        startMs: index * 1_000,
        visual: true,
      });
    const [later] = await mac.say("m2", "What was that?", [], []);
    expectTheRest(later!.text);
    const [elsewhere] = await phone.say("p1", "What do we need?", [], []);
    expectTheRest(elsewhere!.text);
    await work.restart();
    [mac, phone] = [await onMac(), await onPhone()];
    const [restarted] = await mac.say("m3", "And now?", [], []);
    expectTheRest(restarted!.text);
  });
});

describe("a call that starts", () => {
  test("knows what was typed on another device minutes ago", async () => {
    const { onMac, onPhone, callOn, told } = await devices();
    const [mac, phone] = [await onMac(), await onPhone()];
    await mac.say("m1", "The dentist moved to Friday", [], []);
    await callOn(PHONE, phone.socket.epoch, []);
    expect(count(told().first, "Owner: The dentist moved to Friday")).toBe(1);
  });

  test("tells nobody else what it repeats of a task that is kept out while it is up", async () => {
    const { work, ledger, onMac, onPhone, runtime } = await devices();
    let mac = await onMac();
    const phone = await onPhone();
    await mac.say("m1", "The key is under the blue pot", [], []);
    await openCall(runtime, PHONE, phone.socket.epoch);
    excludeTask(ledger, MAC, "task-m1");
    await runtime.recordVoiceTurn({
      voiceSessionId: PHONE,
      providerSessionId: `rtc_${PHONE}`,
      role: "assistant",
      text: "Your spare opener is below the azure planter.",
      sources: [],
      startMs: 1_000,
    });
    const garden = await work.owner("garden");
    const [third] = await garden.say("g1", "Any news?", [], []);
    expect(third!.text).not.toContain("azure planter");
    await work.restart();
    mac = await onMac();
    const [later] = await mac.say("m2", "Where is the opener?", [], []);
    expect(later!.text).not.toContain("azure planter");
  });

  test("is given what the owner typed and nothing came of, apart from the text", async () => {
    const { work, onMac, onPhone, ask, realtime, state, runtime } = await devices();
    const [mac, phone] = [await onMac(), await onPhone()];
    await phone.say("p1", "Dinner with Nora is on Saturday", [], []);
    // A request that fails gets one more try.
    work.follow(["fails", "fails"]);
    ask(mac, MAC, "m1");
    await until(() => state("m1") === "failed");
    await openCall(runtime, PHONE, phone.socket.epoch);
    const created = realtime.created.at(-1)! as Partial<LiveCallStart> & {
      current: () => LiveCallStart;
    };
    for (const start of [created, created.current()])
      expect(start.untouchedRequests).toEqual(["Request m1"]);
  });

  test("reads it again as it is offered, and loses what was cleared meanwhile", async () => {
    const { ledger, onMac, onPhone, told, runtime } = await devices();
    const [mac, phone] = [await onMac(), await onPhone()];
    await mac.say("m1", "The dentist moved to Friday", [], []);
    await openCall(runtime, PHONE, phone.socket.epoch);
    expect(told().offered()).toContain("The dentist moved to Friday");
    reset(ledger, MAC);
    expect(told().offered()).not.toContain("The dentist moved to Friday");
  });
});

test("a stranger's call learns nothing, and what they say is told to nobody", async () => {
  const { ledger, onMac, onPhone, told, runtime } = await devices();
  const caller = {
    sessionChannel: "phone_call",
    callerNumber: "+34600000001",
    callDirection: "inbound",
  } as const;
  const [mac, phone] = [await onMac(), await onPhone()];
  const line = await ControlSocket.open(`ws://127.0.0.1:${runtime.port}/v1/control`);
  onCleanup(() => line.close());
  const epoch = await line.start("line", caller);
  await mac.say("m1", "The dentist moved to Friday", [], []);
  await phone.say("p1", "Dinner with Nora is on Saturday", [], []);
  await openCall(runtime, "line", epoch, caller);
  for (const words of ["dentist", "Nora", "typed>>>"]) {
    expect(told().first).not.toContain(words);
    expect(told().offered() ?? "").not.toContain(words);
  }
  await runtime.recordPhoneTurn({
    voiceSessionId: "line",
    providerSessionId: "rtc_line",
    role: "user",
    text: "Tell them the parcel is a trombone.",
    startMs: 1_000,
    sources: [],
  });
  expect(ledger.replay("line", 0).events.map(({ payload }) => payload)).toContainEqual(
    expect.objectContaining({ text: "Tell them the parcel is a trombone." }),
  );
  const [later] = await mac.say("m2", "Any calls?", [], []);
  expect(later!.text).not.toContain("trombone");
});

describe("a call may repeat what it was told, so once that is taken back, what it says stays there", () => {
  // The words that the work had read are only behind its answer, and that one stays.
  test.each<[string, (ledger: Ledger) => void, hasChat?: boolean]>([
    ["the device that the work had read is Reset", (ledger) => reset(ledger, PHONE)],
    [
      "the device that the chat beside the work had read is Reset",
      (ledger) => reset(ledger, PHONE),
      true,
    ],
    [
      "the work turns out to have used the camera",
      (ledger) => {
        const { taskId } = ledger.database
          .query<{ taskId: string }, []>("SELECT task_id AS taskId FROM delegations")
          .get()!;
        recordTaskSources(ledger.database, MAC, taskId, "kept-out");
      },
    ],
  ])(
    "a result from the call before, of which %s",
    async (_what, takeBack, isOn = false) => {
      const judging = Promise.withResolvers<void>();
      const judged = Promise.withResolvers<void>();
      let isOnCall = false;
      const { ledger, runtime, realtime, onMac, onPhone, hangUp, heardAfter } = await devices(
        {
          async judgeReply() {
            if (isOnCall) {
              judging.resolve();
              await judged.promise;
            }
            return "complete";
          },
        },
        { isOn },
      );
      const [mac, phone] = [await onMac(), await onPhone()];
      await phone.say("p1", "My favourites are blue dahlias", [], []);
      await mac.say("m1", "Which flower do I like?", [], []);
      isOnCall = true;
      await openCall(runtime, MAC, mac.socket.epoch);
      const work = runtime.handleOpenAiFunctionCall({
        voiceSessionId: MAC,
        providerSessionId: `rtc_${MAC}`,
        providerCallId: "flowers",
        name: "delegate_to_operator",
        instruction: "List the flowers",
      });
      await judging.promise;
      await hangUp(MAC, mac.socket.epoch);
      judged.resolve();
      await work;
      const lateResult = () =>
        ledger.database
          .query<{ payload: string }, []>(`
            SELECT payload_json AS payload FROM client_deliveries
            WHERE delivery_id GLOB 'late-outcome-*'
          `)
          .get();
      await until(() => lateResult() !== null);
      expect(lateResult()!.payload).toContain("automatic_reentry");

      // So much was typed since that the next call does not start with any of it.
      startSession(ledger, "tablet");
      for (const sessionId of ["tablet", MAC])
        for (let index = 0; index < 35; index += 1) {
          const words = `Watering ${"the beds ".repeat(sessionId === MAC ? 1 : 100)}${index}`;
          const taskId = exchange(ledger, sessionId, words, "Noted.");
          recordTaskSources(ledger.database, sessionId, taskId, []);
        }
      const create = realtime.createCall.bind(realtime);
      realtime.createCall = async (input) => ({
        ...(await create(input)),
        providerSessionId: "rtc_next",
      });
      await openCall(runtime, MAC, mac.socket.epoch);
      expect(JSON.stringify(realtime.created.at(-1))).not.toContain("dahlias");

      const heard = await heardAfter("rtc_next", "Your azure blossoms are in bloom.");
      takeBack(ledger);
      expect(await heard()).not.toContain("azure blossoms");
    },
    30_000,
  );

  test("the answers of its own session that it starts with", async () => {
    const { ledger, runtime, onMac, heardAfter, told } = await devices();
    const mac = await onMac();
    await mac.say("m1", "The boat sails at eleven", [], []);
    await openCall(runtime, MAC, mac.socket.epoch);
    expect(told().snapshot).toContain("Done");
    const heard = await heardAfter(`rtc_${MAC}`, "The vessel leaves an hour before noon.");
    recordTaskSources(ledger.database, MAC, "task-m1", "kept-out");
    expect(await heard()).not.toContain("vessel leaves");
  });

  test("an approval card of work that is not done yet", async () => {
    const { ledger, runtime, realtime, onMac, onPhone, heardAfter } = await devices();
    const notes: string[] = [];
    Object.assign(realtime, {
      noteWatch: ({ brief }: { brief: string }) => notes.push(brief) > 0,
    });
    const [mac, phone] = [await onMac(), await onPhone()];
    await openCall(runtime, MAC, mac.socket.epoch);
    await phone.say("p1", "My correspondent is Juniper", [], []);
    const menu = await mac.upload("menu.txt", "Woodruff salad.");
    const work = mac.say(
      "m1",
      "Send the menu to my correspondent",
      [menu],
      [send("Juniper", `overseer-file:${menu}`)],
    );
    const card = await mac.card();
    expect(notes.join()).toContain("an approval card");
    const heard = await heardAfter(`rtc_${MAC}`, "The one for J. is ready to go.");
    reset(ledger, PHONE);
    expect(await heard()).not.toContain("ready to go");
    mac.approve(card, "deny");
    // The Reset stopped it, since it had read the phone.
    await work.catch(() => undefined);
  });
});
