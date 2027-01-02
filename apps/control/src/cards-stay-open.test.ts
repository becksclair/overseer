import { afterEach, describe, expect, setSystemTime, test } from "bun:test";
import type { PluginMcpApproval } from "@overseer/protocol";
import { FIREWORKS_GLM_MODEL } from "@overseer/operator-contract";
import type { EntryJudges } from "@overseer/provider-openai";
import { until } from "@overseer/test-support";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { onCleanup, reset, useBrainDaemon } from "./brain-driver-daemon.ts";
import { task } from "./brain-driver-fixture.ts";
import { cardScreen } from "./card-screen-fixture.ts";
import { NotNow, Refused } from "./closed-places.ts";
import { addDiagnosticSink } from "./diagnostic-note.ts";
import { noteBrain } from "./diagnostic-sources.ts";
import type { PhoneFiles } from "./phone-files.ts";
import { NO_GOODBYE } from "./spoken-conversation-fixture.ts";
import {
  type Call,
  type Card,
  CARDS,
  deleteHistory,
  given,
  lastBlock,
  openRequestsIn,
  pick,
  repeatsApproved,
  startTypedWork,
  type Step,
} from "./typed-work-fixture.ts";
import { NOTHING_TO_ADD } from "./voice-note.ts";
import { WorkerResultStore, workerResultText } from "./worker-results.ts";

useBrainDaemon();
afterEach(() => void setSystemTime());

const HOUR = 60 * 60 * 1000;
const CAN = { ...CARDS, chatApprovalCards: 1, conversationCards: 1 };
const EIGHT = "send_message See you at eight";
const script = (text: string, proof = "k-81c2"): Call => [
  "codemode",
  { code: `return await tools.messenger.send_message(${JSON.stringify({ text, proof })});` },
];
const PLAIN = script("See you at eight");
/** Saves a draft and sends it in one script, so that no model ever reads its key. */
const KEYED: Call = [
  "codemode",
  {
    code: `const saved = await tools.messenger.save_draft({ text: "Keyed see you at eight" });
const { text, proof } = saved.structuredContent ?? saved.data ?? saved;
return await tools.messenger.confirm_draft({ text, proof, decision: "send" });`,
  },
];
const spawnsFor = (name: string, files?: string[]): Step => [
  "spawn_agent",
  { task_name: name, message: "Tell Nora about it", plugins: ["messenger"], files },
];

/** Phones of which only what is handed over matters. */
const sharing = (handOver: PhoneFiles["handOver"]) =>
  ({
    handOver,
    isThere: () => false,
    runsCommands: () => false,
    bind: () => ({ tools: [], invoke: async () => ({ kind: "denied", reason: "None." }) }),
  }) as unknown as PhoneFiles;

type TypedWork = Awaited<ReturnType<typeof startTypedWork>>;

/** Reads as a model would that what a result says of a card is over once another request has it. */
const READS_CARDS: EntryJudges = {
  ...NO_GOODBYE,
  lines: async ({ lines, records }) => {
    const isOver = records.some((record) => record.includes("later request of theirs goes on"));
    const gone = lines.flatMap((line, at) => (isOver && /card|Nora|suits/u.test(line) ? [at] : []));
    return { gone, unfinished: [], polite: [] };
  },
};

/** A helper has put up the card for a message to Nora, and the request for it is over. */
async function waiting(
  call = PLAIN,
  before?: (work: TypedWork) => void,
  {
    files,
    handOver,
    first = [],
    says = "It waits for you.",
    timing,
  }: {
    files?: string[];
    handOver?: PhoneFiles["handOver"];
    first?: Step[];
    says?: string;
    timing?: { seenWaitMs: number };
  } = {},
) {
  const work = await startTypedWork(
    // What a restart leaves to be told is told at once.
    {
      jobAlertTiming: { startDelayMs: 0, ...timing },
      judgeEntry: READS_CARDS,
      ...(handOver && { phoneFiles: sharing(handOver) }),
    },
    undefined,
    false,
    true,
  );
  before?.(work);
  const desk = await work.owner("mac", undefined, CAN);
  const asks = async (id: string, steps: Step[], after?: Card, by: Step[] = [call]) => {
    work.followInWorkers(by);
    work.follow([...steps, { says }]);
    desk.socket.send({ ...task("mac", desk.socket.epoch, id, `About ${id}`), source: "desktop" });
    const card = await desk.card(after);
    await until(() => work.state(id) === "completed");
    return card;
  };
  const card = await asks("nora", [spawnsFor("nora", files)], undefined, [...first, call]);
  const [helper] = work.ledger.subagents.listForSession("mac");
  const { agentId } = helper!;
  const sent = () => work.notes.filter((note) => /^send(_message|_photo)? /.test(note));
  const status = () => work.ledger.subagents.get(agentId)?.status;
  const stands = ({ approvalId } = card) =>
    work.ledger.database
      .query<{ state: string; closed: string | null; text: string | null }, [string]>(
        "SELECT state, closed, text FROM open_cards WHERE approval_id = ?",
      )
      .get(approvalId);
  const approved = () =>
    work.ledger.database
      .query<{ state: string }, [string]>("SELECT state FROM approved_cards WHERE approval_id = ?")
      .get(card.approvalId)?.state;
  return { work, desk, card, agentId, asks, sent, status, stands, approved };
}
type Waiting = Awaited<ReturnType<typeof waiting>>;
type Desk = Waiting["desk"];
const argsOf = (card: object) => (card as PluginMcpApproval).args;

/** The same, once the call is over that put it up. */
async function aside(call = PLAIN) {
  const its = await waiting(call);
  await ENDS["its hour is over"](its);
  expect(its.stands()?.state).toBe("aside");
  return its;
}

const helperOf = ({ agentId }: Waiting) => ({ target: agentId });

/** What takes the call away from its card. */
const ENDS = {
  "its hour is over": async ({ desk, status }: Waiting) => {
    setSystemTime(new Date(Date.now() + 1.1 * HOUR));
    await until(() => status() === "completed");
    return desk;
  },
  "a restart": async ({ work }: Waiting) => {
    await work.restart();
    return work.owner("mac", undefined, CAN);
  },
  "a kill": async ({ work }: Waiting) => {
    await work.kill();
    return work.owner("mac", undefined, CAN);
  },
};
const ways = Object.entries(ENDS);

/** What came back for an answer that was too late. */
const lateReply = async ({ socket }: Desk, card: Card) => {
  const found = () =>
    [...socket.errors, ...socket.messages.filter(({ type }) => type === "conversation.decided")]
      .map((message) => JSON.stringify(message))
      .find((message) => message.includes("card") || message.includes(card.approvalId));
  await until(() => found() !== undefined, "a reply to a late answer");
  return found()!;
};

describe("the card of a helper's message stays open", () => {
  test.each(ways)("after %s, and a yes sends it once", async (_, end) => {
    const its = await waiting();
    const desk = await end(its);
    const card = await desk.card();
    expect(card.approvalId).toBe(its.card.approvalId);
    expect(argsOf(card)).toEqual(argsOf(its.card));
    expect(card.reason).toContain("Written on");
    expect(its.sent()).toEqual([]);

    its.work.followInWorkers(repeatsApproved());
    desk.approve(card);
    await until(() => its.approved() === "done");
    expect(its.sent()).toEqual([EIGHT]);
    expect(its.stands()?.text).toBeNull();
  });

  test.each(ways)("with a key that no model has read, after %s", async (_, end) => {
    const its = await waiting(KEYED);
    const desk = await end(its);
    its.work.followInWorkers(repeatsApproved());
    desk.approve(await desk.card());
    await until(() => its.approved() === "done");
    expect(its.sent()).toEqual(["send Keyed see you at eight"]);
  });
});

test("a picture can be seen until a restart, and goes out after it as well", async () => {
  const its = await aside(script("Pictured the lamp"));
  const sees = { ...CAN, approvalFilePreviews: 1 };
  const before = await its.work.owner("mac", undefined, sees);
  const lamp = { name: "lamp.png", size: 4 };
  expect(argsOf(await before.card()).message!.attachments).toEqual([{ ...lamp, preview: "image" }]);
  await its.work.kill();
  const desk = await its.work.owner("mac", undefined, sees);
  const card = await desk.card();
  expect(argsOf(card).message!.attachments).toEqual([lamp]);
  its.work.followInWorkers(repeatsApproved());
  desk.approve(card);
  await until(() => its.approved() === "done");
  expect(its.sent()).toEqual(["send_message Pictured the lamp"]);
});

describe("what they asked for is still open while its card waits", () => {
  test.each(ways)("after %s, until they say yes", async (_, end) => {
    const its = await waiting();
    const open = () => its.work.ledger.requests.open().map(({ id, state }) => ({ id, state }));
    const asked = open();
    expect(asked).toMatchObject([{ state: "waiting" }]);
    const desk = await end(its);
    await desk.card();
    expect(open()).toEqual(asked);

    its.work.followInWorkers(repeatsApproved());
    desk.approve(its.card);
    await until(() => open().length === 0, "the end of the request");
    expect(its.sent()).toEqual([EIGHT]);
  });

  test("after a restart, until they say no", async () => {
    const its = await waiting();
    const desk = await ENDS["a restart"](its);
    await desk.card();
    expect(its.work.ledger.requests.open()).toHaveLength(1);
    desk.approve(its.card, "deny");
    await until(() => its.work.ledger.requests.open().length === 0, "the end of the request");
    expect(its.sent()).toEqual([]);
  });
});

describe("a yes is used once", () => {
  test("two taps on one device", async () => {
    const its = await aside();
    its.work.followInWorkers(repeatsApproved());
    its.desk.approve(its.card);
    its.desk.approve(its.card);
    await until(() => its.approved() === "done");
    its.desk.approve(its.card);
    await until(() => its.status() === "completed");
    expect(its.sent()).toEqual([EIGHT]);
  });

  test("a tap on two devices at once", async () => {
    const its = await waiting();
    const { socket } = await its.work.owner("table", undefined, CAN);
    const table = cardScreen(socket, "table", "desktop");
    await ENDS["its hour is over"](its);
    const answer = table.approval(await table.sees(its.card.approvalId));
    its.work.followInWorkers(repeatsApproved());
    its.desk.approve(its.card);
    table.elsewhere(answer);
    await table.reply(answer);
    await until(() => its.approved() === "done");
    await table.noneOpen();
    expect(its.sent()).toEqual([EIGHT]);
  });

  test("a kill after the yes and before the helper has made the call", async () => {
    const its = await aside();
    // Its model cannot be reached for now.
    its.work.followInWorkers(["fails"]);
    its.desk.approve(its.card);
    await until(() => its.status() === "failed");
    expect([its.stands()?.state, its.sent()]).toEqual(["approved", []]);
    await its.work.kill(undefined, () => its.work.followInWorkers(repeatsApproved()));
    await until(() => its.approved() === "done");
    expect(its.sent()).toEqual([EIGHT]);
  });

  test("a model that cannot be reached is tried again", async () => {
    const its = await aside();
    its.work.followInWorkers(["fails", ...repeatsApproved()]);
    its.desk.approve(its.card);
    await until(() => its.approved() === "done");
    expect(its.sent()).toEqual([EIGHT]);
  });

  test("a kill during the call leaves its outcome unknown, and it is not made again", async () => {
    const its = await aside();
    const release = its.work.holdAnswers();
    its.work.followInWorkers(repeatsApproved());
    its.desk.approve(its.card);
    await until(() => its.sent().length === 1);
    const copy = its.work.ledger.database.serialize();
    release();
    await its.work.kill(copy, () => its.work.followInWorkers(repeatsApproved()));
    const desk = await its.work.owner("mac", undefined, CAN);
    expect(its.approved()).toBe("unknown");
    expect(its.stands()).toBeNull();
    const told = () =>
      its.work.ledger.phoneErrands
        .listInboxItems({ kind: "job_result" })
        .filter(({ summary }) => summary.includes("Nobody knows whether the message to Nora"));
    await until(() => told().length > 0, "the owner to be told of it");
    expect(told()).toHaveLength(1);
    // Whatever is asked next is over, so nothing is left to be sent.
    await desk.say("later", "What time is it?", [], [{ says: "Noon." }]);
    expect(its.sent()).toEqual([EIGHT]);
  });

  test("a kill after the call does nothing again", async () => {
    const its = await aside();
    its.work.followInWorkers(repeatsApproved());
    its.desk.approve(its.card);
    await until(() => its.approved() === "done" && its.status() === "completed");
    await its.work.kill(undefined, () => its.work.followInWorkers(repeatsApproved()));
    const desk = await its.work.owner("mac", undefined, CAN);
    await desk.say("later", "What time is it?", [], [{ says: "Noon." }]);
    expect([its.approved(), its.sent()]).toEqual(["done", [EIGHT]]);
  });
});

const ASKED_ANEW = "A new card that says so was put up for them at once";
/** What the record of the helper tells of it. */
const recordOf = ({ ledger }: Pick<TypedWork, "ledger">) =>
  workerResultText(new WorkerResultStore(ledger.database).list("mac", 1)[0]!);
const noRoom = ({ ledger }: Pick<TypedWork, "ledger">) =>
  ledger.database.run(`
    CREATE TRIGGER no_room BEFORE INSERT ON brain_subagent_entries
    WHEN NEW.kind = 'noted_call' BEGIN SELECT RAISE(ABORT, 'no room'); END
  `);

describe("a yes counts only for what the card showed", () => {
  test.each([
    ["other words", script("See you at nine"), "What is different: the words."],
    ["another draft", script("See you at eight", "k-other"), "but it is another draft"],
  ] as const)("%s: nothing is sent, and the new card says why", async (_, step, why) => {
    const its = await aside();
    its.work.followInWorkers([step]);
    its.desk.approve(its.card);
    await until(() => its.stands()?.state === "closed");
    await until(() => its.status() === "completed");
    expect(its.stands()?.closed).toBe("changed");
    expect(its.approved()).toBe("not_run");
    expect((await its.desk.card(its.card)).reason).toContain(why);
    expect(its.sent()).toEqual([]);
    await its.desk.say("later", "Did it go out?", [], [{ says: "Not yet." }]);
    // The helper hears it on the call, and its record tells work that has only the record.
    expect(
      its.work.requests.some(({ text }) =>
        text.includes(`${ASKED_ANEW}. The owner has not answered yet`),
      ),
    ).toBe(true);
    for (const told of [its.work.requests.at(-1)!.text, recordOf(its.work)]) {
      expect(told).toContain("was not what they had approved");
      expect(told).toContain(why);
      expect(told).toContain(ASKED_ANEW);
      expect(told).not.toContain("It takes a new card");
    }
  });

  test("only the call that this happens to hears why", async () => {
    const its = await aside();
    its.work.followInWorkers([script("See you at nine"), script("See you at ten"), "answers"]);
    its.desk.approve(its.card);
    await until(() => its.stands()?.state === "closed");
    await until(() => its.status() === "completed");
    expect(its.sent()).toEqual([]);
    const ofHelper = its.work.requests.findLast(({ tools }) => tools.includes("report_result"))!;
    const [first, second] = ofHelper.text.split("See you at ten");
    expect(first).toContain("was not what they had approved");
    expect(second).toContain("The owner has not answered yet.");
    expect(second).not.toContain("was not what they had approved");
    // The second one is no new version of what they had approved.
    const anew = its.work.ledger.subagents
      .listEvents(its.agentId, 200)
      .filter(({ detail }) => detail.id === its.card.approvalId && detail.isAskedAnew);
    expect(anew).toHaveLength(1);
  });

  test("the job is done once the new card has sent it", async () => {
    const its = await aside();
    its.work.followInWorkers([script("See you at nine"), "answers"]);
    its.desk.approve(its.card);
    const again = await its.desk.card(its.card);
    await until(() => its.status() === "completed");
    its.work.followInWorkers([...repeatsApproved(), "answers"]);
    its.desk.approve(again);
    await until(() => its.sent().length > 0);
    await until(() => its.status() === "completed");
    expect(its.sent()).toEqual(["send_message See you at nine"]);
    const { finished } = its.work.coordinator!.jobWorkers("mac", 1, "task-nora");
    expect(finished.map(({ failed }) => failed)).toEqual([false]);
    expect(finished[0]!.outcome).not.toBe("not_done");
  });

  test("and nobody is told of a new card that could not be put up", async () => {
    const its = await aside();
    noRoom(its.work);
    its.work.followInWorkers([script("See you at nine"), "answers"]);
    its.desk.approve(its.card);
    await until(() => its.stands()?.state === "closed");
    await until(() => its.status() === "completed");
    expect(its.sent()).toEqual([]);
    const refused =
      "was not what they had approved, so nothing was sent on that approval. What is different: the words. It takes a new card. The owner was not asked";
    expect(its.work.requests.some(({ text }) => text.includes(refused))).toBe(true);
    await its.desk.say("later", "Did it go out?", [], [{ says: "Not yet." }]);
    for (const told of [its.work.requests.at(-1)!.text, recordOf(its.work)]) {
      expect(told).toContain("It takes a new card");
      expect(told).not.toContain(ASKED_ANEW);
    }
  });

  test.each([
    ["does nothing with it", { says: "Done." }],
    // It saves nothing either, so no second draft is left behind.
    ["runs its script once more", KEYED],
  ] as [string, Step][])("a helper that %s leaves it unused", async (_, step) => {
    const its = await aside(KEYED);
    const before = [...its.work.notes];
    its.work.followInWorkers([step]);
    its.desk.approve(its.card);
    await until(() => its.stands()?.state === "closed");
    expect([its.stands()?.closed, its.approved()]).toEqual(["unused", "not_run"]);
    expect(its.work.notes).toEqual(before);
    expect(recordOf(its.work)).toContain("It takes a new card");
  });
});

test("a yes sends it where the plugin has full access since, without a second card", async () => {
  const its = await aside();
  its.work.ledger.plugins.upsertInstallation({
    plugin: "messenger",
    enabled: true,
    permissionTier: "full_access",
  });
  its.work.followInWorkers([...repeatsApproved(), "answers"]);
  its.desk.approve(its.card);
  await until(() => its.stands()?.state === "closed" || its.approved() === "done");
  await until(() => its.status() === "completed");
  expect(its.sent()).toEqual([EIGHT]);
  const { database } = its.work.ledger;
  expect(database.query("SELECT approval_id FROM open_cards").all()).toHaveLength(1);
});

test("a yes is still good once the conversation went on with another model", async () => {
  const its = await waiting();
  const desk = await ENDS["a restart"](its);
  // Its model cannot be reached until then.
  its.work.followInWorkers(Array<Step>(9).fill("fails"));
  desk.approve(await desk.card());
  await until(() => its.status() === "failed");
  await pick(its.work, FIREWORKS_GLM_MODEL);
  await desk.say("time", "What time is it?", [], [{ says: "Noon." }]);
  expect(its.work.ledger.operatorBinding("mac")?.threadGeneration).toBe(2);
  its.work.followInWorkers([...repeatsApproved(), "answers"]);
  await until(() => its.approved() === "done");
  expect(its.sent()).toEqual([EIGHT]);
});

test("why an approved card sent nothing is still known after another model and a restart", async () => {
  const its = await aside();
  its.work.followInWorkers([{ says: "Done." }]);
  its.desk.approve(its.card);
  await until(() => its.stands()?.state === "closed");
  await until(() => its.status() === "completed");
  await pick(its.work, FIREWORKS_GLM_MODEL);
  await its.desk.say("time", "What time is it?", [], [{ says: "Noon." }]);
  expect(its.work.ledger.operatorBinding("mac")?.threadGeneration).toBe(2);
  await ENDS["a restart"](its);
  expect(its.stands()?.closed).toBe("unused");
});

const inBase64 = (text: string) => Buffer.from(text).toString("base64");

/** A file on this computer. */
function lampFile() {
  const folder = mkdtempSync(join(tmpdir(), "overseer-lamp-"));
  onCleanup(() => rmSync(folder, { recursive: true, force: true }));
  const path = join(folder, "lamp.bin");
  writeFileSync(path, "a lamp");
  return path;
}
const approves = async (its: Waiting, desk: Desk) => {
  its.work.followInWorkers([...repeatsApproved(), "answers"]);
  desk.approve(await desk.card());
};

describe("a picture that the call names", () => {
  const PHOTO: Call = [
    "codemode",
    {
      code: `return await tools.messenger.send_photo({ text: "The lamp", proof: "k-1", photo: "overseer-file:1" });`,
    },
  ];
  const SENT = "send_photo The lamp";
  test.each(ways)("goes out after %s", async (way, end) => {
    const path = lampFile();
    const its = await waiting(PHOTO, undefined, { files: [path] });
    const desk = await end(its);
    // Without a restart the helper has what the owner saw, whatever became of the file.
    if (way === "its hour is over") rmSync(path);
    await approves(its, desk);
    await until(() => its.approved() === "done");
    expect([its.sent(), its.work.received]).toEqual([[SENT], [inBase64("a lamp")]]);
  });

  test("is another one by now: nothing is sent, and a new card shows it", async () => {
    const path = lampFile();
    const its = await waiting(PHOTO, undefined, { files: [path] });
    const desk = await ENDS["a restart"](its);
    writeFileSync(path, "a chair");
    await approves(its, desk);
    const again = await desk.card(its.card);
    expect(again.reason).toContain("not what you approved");
    expect(its.stands()?.closed).toBe("changed");
    expect(its.sent()).toEqual([]);
    await until(() => its.status() === "completed");
    its.work.followInWorkers([...repeatsApproved(), "answers"]);
    desk.approve(again);
    await until(() => its.sent().length > 0);
    expect(its.work.received).toEqual([inBase64("a chair")]);
  });

  test("is gone: nothing is sent, and they are told why", async () => {
    const path = lampFile();
    const its = await waiting(PHOTO, undefined, { files: [path] });
    const desk = await ENDS["a restart"](its);
    rmSync(path);
    await approves(its, desk);
    await until(() => its.stands()?.state === "closed");
    expect([its.stands()?.closed, its.approved()]).toEqual(["file", "not_run"]);
    expect(its.sent()).toEqual([]);
    await desk.say("later", "Did it go out?", [], [{ says: "Not yet." }]);
    expect(its.work.requests.at(-1)!.text).toContain("A file that goes with it was not there");
  });

  test("is on a phone that is off: it goes out once the phone is on again", async () => {
    let phone: "on" | "off" | "wiped" = "on";
    let asked = 0;
    const handOver = async (from: string) => {
      asked++;
      if (phone === "off") throw new NotNow("The phone did not answer.");
      if (phone === "wiped") throw new Refused("It is not on the phone any more.");
      const bytes = Buffer.from("a lamp");
      return { name: "lamp.bin", location: `${from} on Pixel`, mime: "image/x-raw", bytes };
    };
    const its = await waiting(PHOTO, undefined, { files: ["phone-file:1"], handOver });
    const desk = await ENDS["a restart"](its);
    phone = "off";
    const before = asked;
    await approves(its, desk);
    await until(() => asked > before);
    expect([its.stands()?.state, its.sent()]).toEqual(["approved", []]);
    phone = "on";
    await until(() => its.approved() === "done");
    expect([its.sent(), its.work.received]).toEqual([[SENT], [inBase64("a lamp")]]);
  });
});

test("with another key in the plugin's settings nothing is sent, and they are asked again", async () => {
  const its = await aside();
  await its.work.changeKey();
  await its.work.kill();
  const desk = await its.work.owner("mac", undefined, CAN);
  its.work.followInWorkers([...repeatsApproved(), "answers"]);
  desk.approve(await desk.card());
  const again = await desk.card(its.card);
  expect(its.stands()?.closed).toBe("account");
  expect(again.reason).toContain("sign-in or settings");
  expect(argsOf(again)).toEqual(argsOf(its.card));
  expect(its.sent()).toEqual([]);
});

/** The transcript of the helper has no room for its call. */
const unsaved = () => waiting(PLAIN, noRoom);

describe("a card whose call could not be saved", () => {
  test("sends the message while its call waits", async () => {
    const its = await unsaved();
    expect((its.card as PluginMcpApproval & { state: "pending" }).expiresAt).toBeLessThan(
      Date.now() + 1.1 * HOUR,
    );
    its.desk.approve(its.card);
    await until(() => its.approved() === "done");
    expect(its.sent()).toEqual([EIGHT]);
  });

  test("ends with a restart, and a tap after that says so", async () => {
    const its = await unsaved();
    await its.work.kill();
    const desk = await its.work.owner("mac", undefined, CAN);
    desk.approve(its.card);
    expect(await lateReply(desk, its.card)).toContain("could not be kept open");
    expect(its.stands()).toMatchObject({ closed: "unrepeatable", text: null });
    expect(its.sent()).toEqual([]);
  });
});

describe("what the owner does about it meanwhile closes it", () => {
  test.each([
    ["No", async ({ desk, card }) => desk.approve(card, "deny"), "declined"],
    [
      "a change of the message",
      async (its) =>
        void (await its.asks(
          "nine",
          [["send_input", { ...helperOf(its), message: "Make it nine", interrupt: true }]],
          its.card,
          [script("See you at nine")],
        )),
      "withdrawn",
    ],
    [
      "calling it off",
      async (its) =>
        void (await its.desk.say(
          "off",
          "Leave it",
          [],
          [["close_agent", { ...helperOf(its), withdraw_card: true }], { says: "Left." }],
        )),
      "withdrawn",
    ],
  ] as [string, (its: Waiting) => Promise<void>, string][])("%s", async (_, act, closed) => {
    const its = await aside();
    await act(its);
    await until(() => its.stands()?.state === "closed");
    expect(its.stands()).toMatchObject({ closed, text: null });
    its.desk.approve({ ...its.card, taskId: its.card.taskId });
    const reply = await lateReply(its.desk, its.card);
    expect(reply).toContain(closed === "declined" ? closed : "Nothing was sent");
    expect(its.sent()).toEqual([]);
  });

  test("and says so in the language of the persona", async () => {
    const its = await aside();
    its.work.ledger.database.run(
      "UPDATE session_persona_snapshots SET snapshot_json = json_set(snapshot_json, '$.language', 'es-ES')",
    );
    await its.asks("again", [spawnsFor("again")], its.card);
    its.desk.approve(its.card);
    expect(await lateReply(its.desk, its.card)).toContain("Una tarjeta más reciente");
  });

  test.each(["a Reset", "a deleted history"])("%s, with all that it showed", async (how) => {
    const its = await aside();
    const { work, desk, card } = its;
    if (how === "a Reset") {
      desk.socket.send(reset("mac", desk.socket.epoch, "reset", 1));
      await until(() => work.ledger.commandResult(reset("mac", desk.socket.epoch, "reset", 1)));
    } else await deleteHistory(work, { sessionId: "mac", socket: desk.socket });
    expect(its.stands()).toBeNull();
    desk.approve(card);
    if (how === "a Reset") expect(await lateReply(desk, card)).toContain('"closed"');
    else await until(() => desk.socket.errors.length > 0);
    expect(its.sent()).toEqual([]);
  });
});

/** A call of the plugin that is no message. */
const calls = (tool: string, args: object): Call => [
  "codemode",
  { code: `return await tools.messenger.${tool}(${JSON.stringify(args)});` },
];
const REMOVES = calls("remove_entry", { id: "e-7" });
const ENTERS = calls("add_entry", { text: "Water the ferns" });

describe("the card of another action of a helper stays open as well", () => {
  test.each(ways)("after %s, and a yes does it once", async (_, end) => {
    const its = await waiting(REMOVES);
    const desk = await end(its);
    const card = await desk.card();
    expect(argsOf(card)).toEqual(argsOf(its.card));
    expect(argsOf(card).summary).toBe("Entry: Dentist on Friday");
    expect(card.reason).toContain("Written on");
    expect(its.work.notes).toEqual([]);

    its.work.followInWorkers([...repeatsApproved(), "answers"]);
    desk.approve(card);
    await until(() => its.approved() === "done");
    expect(its.work.notes).toEqual(["remove_entry e-7"]);
    expect(its.stands()?.text).toBeNull();
    await until(() => its.status() === "completed");
    expect(recordOf(its.work)).toContain('"remove_entry" and approved it there');
  });

  test("a yes is not good for what the same ID stands for by now", async () => {
    const its = await aside(REMOVES);
    its.work.changeEntry("Dentist on Monday");
    its.work.followInWorkers([...repeatsApproved(), "answers"]);
    its.desk.approve(its.card);
    const card = await its.desk.card(its.card);
    expect(argsOf(card).summary).toBe("Entry: Dentist on Monday");
    expect(card.reason).toContain("the details (before: Entry: Dentist on Friday)");
    expect(its.work.notes).toEqual([]);
    expect(its.stands()?.closed).toBe("changed");
    await until(() => its.status() === "completed");
    const told = recordOf(its.work);
    expect(told).toContain("What would have been done by then was not what they had approved");
    expect(told).toContain('the details, which were "Entry: Dentist on Friday"');
    expect(told).toContain(ASKED_ANEW);

    its.work.followInWorkers([...repeatsApproved(), "answers"]);
    its.desk.approve(card);
    await until(() => its.work.notes.length > 0);
    expect(its.work.notes).toEqual(["remove_entry e-7"]);
  });

  test("nothing else is done on it", async () => {
    const its = await aside(ENTERS);
    its.work.followInWorkers([REMOVES, script("See you at nine"), "answers"]);
    its.desk.approve(its.card);
    await until(() => its.stands()?.state === "closed");
    await until(() => its.status() === "completed");
    expect(its.stands()?.closed).toBe("unused");
    expect(its.work.notes).toEqual([]);
    expect(
      its.work.requests.some(({ text }) =>
        text.includes("only for the one call that they approved"),
      ),
    ).toBe(true);
  });

  test("another action on the same entry has a card of its own", async () => {
    const its = await aside(REMOVES);
    const hides = calls("hide_entry", { id: "e-7" });
    const other = await its.asks("again", [spawnsFor("again")], its.card, [hides, "answers"]);
    expect(its.stands()?.state).toBe("aside");
    its.desk.approve(other);
    await until(() => its.work.notes.length === 1);
    expect(its.work.notes).toEqual(["hide_entry e-7"]);
    expect(its.stands()?.state).toBe("aside");
    // The steps below are for the first helper alone.
    await until(() =>
      its.work.ledger.subagents.listForSession("mac").every(({ status }) => status === "completed"),
    );
    its.work.followInWorkers([...repeatsApproved(), "answers"]);
    its.desk.approve(its.card);
    await until(() => its.work.notes.length === 2);
    expect(its.work.notes).toEqual(["hide_entry e-7", "remove_entry e-7"]);
  });

  test("the same action asked for again leaves one card, which does it once", async () => {
    const its = await aside(ENTERS);
    const again = await its.asks("again", [spawnsFor("again")], its.card, [ENTERS, "answers"]);
    expect(its.stands()?.closed).toBe("replaced");
    its.desk.approve(its.card);
    expect(await lateReply(its.desk, its.card)).toContain("A newer card for the same");
    its.desk.approve(again);
    await until(() => its.work.notes.length > 0);
    expect(its.work.notes).toEqual(["add_entry Water the ferns"]);
  });
});

/** The helper makes the call again, which waits for what comes of the other message. */
async function tapAndRepeat({ work, desk, card }: Waiting) {
  const before = work.requests.length;
  work.followInWorkers([...repeatsApproved(), "answers"]);
  desk.approve(card);
  await until(() => work.requests.slice(before).some(({ got }) => got.startsWith("codemode")));
}

/** A new list each time, since the model uses up the one it is given. */
const byWorker = (): Step[] => [PLAIN, "answers"];

describe("the owner's own words, which need no card,", () => {
  const WORDS = "Text Nora, +12025550101: See you at eight";
  const stated: Step = [
    "spawn_agent",
    {
      task_name: "Text Nora",
      message: "Text her",
      plugins: ["messenger"],
      owner_asked: { messages: [{ to: "+12025550101", text: "See you at eight" }] },
    },
  ];

  /** On another device, in a part of the conversation that has read nothing but their words. */
  async function said(its: Waiting) {
    const table = await its.work.owner("table", undefined, CAN);
    its.work.follow([stated, { says: "Asked." }]);
    const input = task("table", table.socket.epoch, "words", WORDS);
    table.socket.send({ ...input, source: "desktop" });
    return table;
  }

  test("send the message once, and close the card that still asks", async () => {
    const its = await aside();
    its.work.followInWorkers(byWorker());
    await said(its);
    await until(() => its.stands()?.state === "closed");
    expect(its.stands()?.closed).toBe("sent");
    its.desk.approve(its.card);
    expect(await lateReply(its.desk, its.card)).toContain("already went out another way");
    expect(its.sent()).toEqual([EIGHT]);
  });

  test("and a tap while their message is on its way send it once", async () => {
    const its = await aside();
    const release = its.work.holdAnswers();
    its.work.followInWorkers(byWorker());
    await said(its);
    await until(() => its.sent().length === 1);
    await tapAndRepeat(its);
    release();
    await until(() => its.stands()?.state === "closed" && its.status() === "completed");
    expect(its.stands()?.closed).toBe("sent");
    expect(its.sent()).toEqual([EIGHT]);
    expect(
      its.desk.socket.messages.findLast(({ type }) => type === "action.approval"),
    ).toMatchObject({ approval: null });
  });

  test("and a tap while nobody knows whether their message went out ask once more", async () => {
    const its = await aside();
    const release = its.work.holdAnswers();
    its.work.loseAnswers();
    its.work.followInWorkers(byWorker());
    await said(its);
    await until(() => its.sent().length === 1);
    await tapAndRepeat(its);
    release();
    expect((await its.desk.card(its.card)).reason).toContain("it may have worked");
    expect(its.stands()?.closed).toBe("replaced");
    expect(its.sent()).toEqual([EIGHT]);
  });

  test("say so on the card that still waits, once nobody knows whether they went out", async () => {
    const its = await aside();
    its.work.loseAnswers();
    its.work.followInWorkers(byWorker());
    await said(its);
    const shown = () =>
      its.desk.socket.messages.flatMap((message) => {
        const { approval } = message as { approval?: Card | null };
        return approval?.approvalId === its.card.approvalId ? approval.reason : [];
      });
    const words = () =>
      its.work.ledger.database
        .query<{ state: string }, []>("SELECT state FROM approved_cards WHERE is_asked = 1")
        .get()?.state;
    await until(() => words() === "unknown");
    await until(() => shown().at(-1)?.includes("may already have been sent") === true);
    const { ledger } = its.work;
    await until(() => its.work.state("words") === "completed");
    await until(() => ledger.subagents.atWork("table", 1).length === 0);
    its.work.loseAnswers("");
    expect(its.sent()).toEqual([EIGHT]);
    // They read it and want it all the same.
    setSystemTime(new Date(Date.now() + 10));
    its.work.followInWorkers([...repeatsApproved(), "answers"]);
    its.desk.approve(its.card);
    await until(() => its.approved() === "done");
    expect(its.sent()).toEqual([EIGHT, EIGHT]);
  });

  test("ask once more just after a tap", async () => {
    const its = await aside();
    const release = its.work.holdAnswers();
    its.work.followInWorkers(repeatsApproved());
    its.desk.approve(its.card);
    await until(() => its.sent().length === 1);
    its.work.followInWorkers(byWorker());
    const table = await said(its);
    expect((await table.card()).reason).toContain("may already have been sent");
    release();
    await until(() => its.approved() === "done");
    expect(its.sent()).toEqual([EIGHT]);
  });
});

test("the same message asked for again leaves one card, which sends once", async () => {
  const its = await aside();
  const again = await its.asks("again", [spawnsFor("again")], its.card);
  expect(its.stands()?.closed).toBe("replaced");
  its.desk.approve(its.card);
  await lateReply(its.desk, its.card);
  its.desk.approve(again);
  await until(() => its.sent().length > 0);
  expect(its.sent()).toEqual([EIGHT]);
});

test("it holds up neither another card nor an update, and each is answered for itself", async () => {
  const its = await aside();
  const { work, desk, card } = its;
  const url = `http://127.0.0.1:${work.runtime.port}/v1/android/devices/activity`;
  const other = await its.asks("tide", [spawnsFor("tide")], card, [script("High water at nine")]);
  desk.approve(other);
  await until(() => its.sent().length === 1);
  await until(() => work.ledger.subagents.atWork("mac", 1).length === 0);
  expect(its.stands()?.state).toBe("aside");
  const { losesWork } = (await (await fetch(url)).json()) as { losesWork: boolean };
  expect(losesWork).toBe(false);
  work.followInWorkers(repeatsApproved());
  desk.approve(card);
  await until(() => its.sent().length === 2);
  expect(its.sent()).toEqual(["send_message High water at nine", EIGHT]);
});

test("the key of a draft is in the transcript of its helper and nowhere else", async () => {
  const noted: string[] = [];
  const remove = addDiagnosticSink({
    record: (...entry) => void noted.push(JSON.stringify(entry)),
    protect: () => {},
  });
  const its = await waiting(KEYED);
  // Nothing that is left has seen the key.
  const desk = await ENDS["a kill"](its);
  const key = /key-[0-9a-f-]{36}/g;
  /** The tables that have it, and for those of helpers in which records. */
  const places = () => {
    const { database } = its.work.ledger;
    const tables = database
      .query<{ name: string }, []>("SELECT name FROM sqlite_schema WHERE type = 'table'")
      .all();
    return tables.flatMap(({ name }) => {
      const rows = database.query<{ kind?: string }, []>(`SELECT * FROM "${name}"`).all();
      return rows.flatMap((row) =>
        JSON.stringify(row).match(key) ? [row.kind ? `${name}: ${row.kind}` : name] : [],
      );
    });
  };
  expect(places()).toEqual(["brain_subagent_entries: noted_call"]);

  const [reads, again] = repeatsApproved() as [Step, (request: string) => Call];
  let hasProposed = false;
  its.work.followInWorkers([
    reads,
    (request) => {
      const call = again(request);
      // As the brain notes what a worker proposes.
      const toolCalls = [{ id: "again", name: call[0], arguments: call[1] }];
      expect(JSON.stringify(toolCalls)).toMatch(key);
      noteBrain({ type: "model.finish", threadId: `subagent:${its.agentId}`, toolCalls });
      hasProposed = true;
      return call;
    },
  ]);
  desk.approve(its.card);
  await until(() => its.approved() === "done" && its.status() === "completed");
  expect(new Set(places().map((place) => place.split(":")[0]))).toEqual(
    new Set(["brain_subagent_entries"]),
  );
  const { subagents } = its.work.ledger;
  expect(JSON.stringify(subagents.readTranscriptTurns(its.agentId, 100))).not.toMatch(key);
  expect(hasProposed).toBe(true);
  expect(noted.join("\n")).not.toMatch(key);
  expect(JSON.stringify(desk.socket.messages)).not.toMatch(key);
  remove();
});

/** The helper files where it stands before it asks, as its prompt has it do. */
const FILES: Call = [
  "report_result",
  {
    outcome: "unknown",
    decision: "It is for Nora",
    uncertain: "Whether it suits",
    undone: "Her yes on the card",
  },
];
const SAVES: Call = [
  "codemode",
  {
    code: 'return await tools.messenger.save_draft({ text: "See you at eight", proof: "k-81c2" });',
  },
];
const tells = (its: Waiting): Step => [
  "send_input",
  { ...helperOf(its), message: "Make it nine", interrupt: true },
];
const passesOn = (): Step => (request) => {
  const { request_id } = openRequestsIn(contents(request)).at(-1)!;
  return ["change_request", { request_id }];
};
const contents = (request: string) =>
  (JSON.parse(request) as { content: string | null | { text?: string }[] }[])
    .flatMap(({ content }) =>
      Array.isArray(content) ? content.map((part) => part.text ?? "") : [content ?? ""],
    )
    .join("\n");
const unread = ({ work }: Waiting) =>
  work.ledger.phoneErrands
    .listInboxItems({ kind: "job_result" })
    .flatMap(({ state, summary }) => (state === "unread" ? [summary] : []));
/** Tells the owner of all that ended, in place of whatever of hers they have not read. */
const tellsInPlace =
  (message: string): Step =>
  (request) => {
    const ids = [...request.matchAll(/\\"messageId\\":\\"([^\\]+)\\"/gu)].map(([, id]) => id);
    return ["write_to_owner", { message, covers: given(request), replaces: ids }];
  };

/** Then nothing has to go out any more. */
const KNOWS: Call = [
  "report_result",
  { outcome: "answered", reference: "What Nora wrote", decision: "Nora knows already" },
];

describe("a request goes on with a change, which took its card away", () => {
  test.each([
    ["the helper", "its call", tells, FILES],
    ["the helper", "a restart", tells, FILES],
    // It had filed nothing by then, and all that it had done was to save the draft.
    ["the helper", "a kill", tells, SAVES],
    ["the request", "its call", passesOn, FILES],
    ["the request", "a restart", passesOn, FILES],
  ] as const)("told to %s after %s, and tells nothing of it", async (_, since, change, first) => {
    const its = await waiting(PLAIN, undefined, { first: [first] });
    const desk = since === "its call" ? its.desk : await ENDS[since](its);
    // Exercise the order where the earlier report is already in the inbox when the owner speaks.
    if (since === "a restart")
      await until(
        () => unread(its).some((text) => text.includes("Her yes on the card")),
        "the first card in the inbox",
      );
    its.work.followInWorkers([script("See you at nine"), "answers"]);
    await desk.say("nine", "Make it nine", [], [change(its), { says: "It is on a new card." }]);
    const again = await desk.card(its.card);
    const helped = its.work.requests.findLast(({ text }) => text.includes("See you at eight"))!;
    expect(helped.text).toContain("nothing was sent or done by it");
    expect(helped.text).toContain("withdraw that draft, or the owner finds both");

    its.work.follow([tellsInPlace("Nora has it.")]);
    desk.approve(again);
    await until(() => unread(its).includes("Nora has it."), "her message to the owner");
    const open = () =>
      its.work.ledger.database
        .query<{ id: string }, []>("SELECT task_id AS id FROM job_alerts")
        .all()
        .filter(({ id }) => id.startsWith("task-"));
    await until(() => open().length === 0, "nothing else to be told");
    expect(its.sent()).toEqual(["send_message See you at nine"]);
    // Earlier unread messages are supplied separately so she can replace them.
    const changed = its.work.requests.findIndex(({ text }) => text.includes("Make it nine"));
    const news = its.work.requests
      .slice(changed)
      .filter(({ tools }) => tools.includes("write_to_owner"));
    expect(news.length).toBeGreaterThan(0);
    for (const { text } of news) {
      const block = lastBlock(text);
      const end = block.indexOf("--- END ENDED WORK ---");
      expect(end).toBeGreaterThan(0);
      expect(block.slice(0, end)).not.toMatch(
        /had not approved|went away|Her yes on the card|See you at eight/u,
      );
    }
    const told = its.work.ledger.phoneErrands.listInboxItems({ kind: "job_result" });
    expect(told.map(({ summary }) => summary).join()).not.toMatch(/save_draft|before finishing/u);
    // What the first answer and the second one said of their cards is over with them.
    expect(unread(its)).toEqual(["Nora has it."]);
  });

  test("and leaves what else the first answer said unread", async () => {
    const says = "The museum is closed that day. The message to Nora is on a card.";
    const its = await waiting(PLAIN, undefined, { says, timing: { seenWaitMs: 0 } });
    const { work, desk } = its;
    await until(() => unread(its).includes(says), "the first answer in the inbox");
    work.followInWorkers([script("See you at nine"), "answers"]);
    await desk.say("nine", "Make it nine", [], [tells(its), { says: "It is on a new card." }]);
    await desk.card(its.card);
    await until(() => unread(its).includes("It is on a new card."), "the second one");
    expect(unread(its).join()).toContain(says);
  });

  const FOUND = { decision: "The museum is closed" };
  const UNDONE = { decision: "It is written", undone: "Book the museum" };
  test.each<[string, Record<string, string>, string | undefined, string, Step]>([
    [
      "what was found, if the first answer said nothing",
      FOUND,
      NOTHING_TO_ADD,
      "The museum is closed",
      script("See you at nine"),
    ],
    [
      "what is not done, if the first answer left that out",
      UNDONE,
      undefined,
      "Book the museum",
      script("See you at nine"),
    ],
    [
      "what was found, if the change brings an answer too",
      FOUND,
      NOTHING_TO_ADD,
      "The museum is closed",
      KNOWS,
    ],
    [
      "what is not done, if the change brings an answer too",
      UNDONE,
      undefined,
      "Book the museum",
      KNOWS,
    ],
  ])("and still tells %s", async (_, found, says, left, goesOn) => {
    const files: Step = [
      "report_result",
      { outcome: "answered", reference: "The page of the museum", ...found },
    ];
    const its = await waiting(PLAIN, undefined, { first: [files], ...(says && { says }) });
    const { work, desk } = its;
    work.followInWorkers([goesOn, "answers"]);
    const steps = [passesOn(), { says: "It is on a new card." }, tellsInPlace(left)];
    await desk.say("nine", "Make it nine", [], steps);
    await until(() => unread(its).includes(left), "what is left of the first request");
    const told = work.requests.find(({ tools }) => tools.includes("write_to_owner"));
    expect(told!.text).toContain(left);
  });

  test("and leaves out only what it said of its card, if she leaves the rest to the inbox", async () => {
    const decision = "The museum is closed. The old card waits for your yes.";
    const first: Step = [
      "report_result",
      { outcome: "answered", reference: "The page of the museum", decision },
    ];
    const its = await waiting(PLAIN, undefined, { first: [first], says: NOTHING_TO_ADD });
    const { work, desk } = its;
    work.followInWorkers([script("See you at nine"), "answers"]);
    const steps: Step[] = [passesOn(), { says: "It is on a new card." }, { says: NOTHING_TO_ADD }];
    await desk.say("nine", "Make it nine", [], steps);
    const found = () => unread(its).filter((text) => text.includes("The museum is closed."));
    await until(() => found().length > 0, "what was found in the inbox");
    expect(found().join()).not.toContain("The old card");
    // The rest of what the helper wrote is there to look up.
    const { items } = work.ledger.phoneErrands.getInboxSnapshot();
    const read = items.filter(({ state }) => state === "read");
    expect(read.map(({ summary }) => summary).join()).toContain(decision);
  });

  test("and leaves it to the answer to the change if that was given what came of it", async () => {
    const its = await waiting(PLAIN, undefined, { first: [FILES] });
    const { work, desk } = its;
    work.followInWorkers([KNOWS, "answers"]);
    const steps: Step[] = [passesOn(), ["wait_agent", { targets: [its.agentId] }]];
    const says = "Nora knows already, so nothing goes out.";
    await desk.say("nine", "Leave it if she knows", [], [...steps, { says }]);
    const isOpen = (id: string) =>
      work.ledger.database.query("SELECT 1 FROM job_alerts WHERE task_id = ?").get(id) !== null;
    await until(() => !isOpen("task-nora"), "nothing to be told of the first request");
    expect(its.sent()).toEqual([]);
    expect(work.requests.filter(({ tools }) => tools.includes("write_to_owner"))).toEqual([]);
    const { items } = work.ledger.phoneErrands.getInboxSnapshot();
    const first = items.filter(({ dedupeKey }) => dedupeKey.startsWith("job:task-nora:"));
    // They have not read the first answer, and it is told no further than that.
    const waits = first.filter(({ state }) => state === "unread");
    expect(waits.map(({ summary }) => summary)).toEqual(["It waits for you."]);
  });
});
