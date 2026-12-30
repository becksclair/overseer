/** The owner can ask to see a message before it goes out. A card then comes, whatever would spare it. */
import { describe, expect, test } from "bun:test";
import { until } from "@overseer/test-support";
import { useBrainDaemon } from "./brain-driver-daemon.ts";
import { task } from "./brain-driver-fixture.ts";
import type { OwnerAsked } from "./owner-asked.ts";
import type { PluginPermissionTier } from "./plugin-state-store.ts";
import {
  type Call,
  type Card,
  CARDS,
  openRequestsIn,
  startTypedWork,
  type Step,
} from "./typed-work-fixture.ts";

useBrainDaemon();

const EIGHT = "send_message See you at eight";
const WORDS = "Text Nora, +12025550101: See you at eight";
const messages = [{ to: "+12025550101", text: "See you at eight" }];

/** Her helper sends the message to Nora, with what she says that the owner asked for. */
async function sends(permissionTier: PluginPermissionTier, asked?: OwnerAsked) {
  const work = await startTypedWork({}, undefined, false, true);
  work.ledger.plugins.upsertInstallation({ plugin: "messenger", enabled: true, permissionTier });
  const desk = await work.owner("mac", undefined, { ...CARDS, chatApprovalCards: 1 });
  work.followInWorkers([
    [
      "codemode",
      {
        code: `return await tools.messenger.send_message({ text: "See you at eight", proof: "k-1" });`,
      },
    ],
    "answers",
  ]);
  work.follow([
    [
      "spawn_agent",
      { task_name: "nora", message: "Text her", plugins: ["messenger"], owner_asked: asked },
    ],
    { says: "Done." },
  ]);
  desk.socket.send({ ...task("mac", desk.socket.epoch, "nora", WORDS), source: "desktop" });
  const sent = () => work.notes.filter((note) => note.startsWith("send_message "));
  return { work, desk, sent };
}

test.each([
  ["the usual settings", "allow_low_risk", { see_first: true }],
  // It goes for the card even if she also says that they had put it in so many words.
  ["the usual settings and their exact words", "allow_low_risk", { see_first: true, messages }],
  ["full access", "full_access", { see_first: true }],
] as [string, PluginPermissionTier, OwnerAsked][])(
  "with %s it waits for their yes",
  async (_, tier, asked) => {
    const { work, desk, sent } = await sends(tier, asked);
    const card = await desk.card();
    expect(card.reason).toContain("You wanted to see this before it goes out.");
    expect(sent()).toEqual([]);
    // The worker knows that its call shows the message, so it has no reason to hold it back.
    const job = work.requests.find(({ tools }) => tools.includes("report_result"));
    expect(job!.text).toContain("puts exactly that message on a card for them");
    desk.approve(card);
    await until(() => sent().length > 0);
    expect(sent()).toEqual([EIGHT]);
  },
);

test.each([
  ["their exact words", "allow_low_risk", { messages }],
  ["full access", "full_access", undefined],
] as [string, PluginPermissionTier, OwnerAsked | undefined][])(
  "with %s and no such wish it goes without a card",
  async (_, tier, asked) => {
    const { work, desk, sent } = await sends(tier, asked);
    await until(() => work.state("nora") === "completed");
    expect(sent()).toEqual([EIGHT]);
    expect(desk.socket.messages.some(({ approval }) => approval)).toBe(false);
  },
);

const NINE = "send_message See you at nine";
const script = (text: string): Call => [
  "codemode",
  {
    code: `return await tools.messenger.send_message(${JSON.stringify({ text, proof: "k-1" })});`,
  },
];
const JOB: Call = [
  "spawn_agent",
  {
    task_name: "nora",
    message: "Text her",
    plugins: ["messenger"],
    owner_asked: { see_first: true },
  },
];

/** A helper that has full access has the job, and does this with it. */
async function begun(
  by: Step[],
  more: Step[] = [],
  job = JOB,
  permissionTier: PluginPermissionTier = "full_access",
) {
  const work = await startTypedWork({}, undefined, false, true);
  work.ledger.plugins.upsertInstallation({
    plugin: "messenger",
    enabled: true,
    permissionTier,
  });
  const can = { ...CARDS, chatApprovalCards: 1, conversationCards: 1 };
  let desk = await work.owner("mac", undefined, can);
  const its = {
    work,
    sent: () => work.notes.filter((note) => note.startsWith("send_message ")),
    cards: () => desk.socket.messages.filter(({ approval }) => approval).length,
    /** Which cards came up, each once. */
    shown: () => [
      ...new Set(
        desk.socket.messages.flatMap(
          ({ approval }) => (approval as Card | undefined)?.approvalId ?? [],
        ),
      ),
    ],
    card: () => desk.card(),
    approve: (card: Awaited<ReturnType<typeof desk.card>>) => desk.approve(card),
    asks(id: string, steps: Step[]) {
      work.followForWords([...steps, { says: "Done." }]);
      const input = task("mac", desk.socket.epoch, id, `About ${id}`);
      desk.socket.send({ ...input, source: "desktop" });
    },
    isOver: (id: string) => until(() => work.state(id) === "completed"),
    async restart() {
      await work.restart();
      desk = await work.owner("mac", undefined, can);
    },
  };
  work.followInWorkers(by);
  its.asks("first", [job, ...more]);
  return its;
}
type Begun = Awaited<ReturnType<typeof begun>>;

const tells =
  ({ work }: Pick<Begun, "work">, message: string, more: object = {}) =>
  (): Call => {
    const [helper] = work.ledger.subagents.listForSession("mac");
    return ["send_input", { target: helper!.agentId, message, ...more }];
  };
/** Passes the message on to the request that is still open, as listed in the prompt. */
const passesOn =
  (more: object): Step =>
  (request) => {
    const { request_id } = openRequestsIn(request.replaceAll('\\"', '"'))[0]!;
    return ["change_request", { request_id, ...more }];
  };
const waits =
  ({ work }: Begun) =>
  (): Call => [
    "wait_agent",
    { targets: work.ledger.subagents.listForSession("mac").map(({ agentId }) => agentId) },
  ];
const waitsForYes = async (its: Begun) => {
  const card = await its.card();
  expect(card.reason).toContain("You wanted to see this before it goes out.");
  expect(its.sent()).toEqual([]);
  its.approve(card);
  await until(() => its.sent().length > 0);
  expect(its.sent()).toEqual([NINE]);
};
const instruction = ({ work }: Begun, message: string) =>
  work.requests.find(
    ({ tools, text }) => tools.includes("report_result") && text.includes(message),
  )!.text;

describe("a later instruction to the same helper", () => {
  test("that takes the card away and changes the message brings up a new one", async () => {
    const its = await begun([script("See you at eight"), "answers"]);
    const first = await its.card();
    its.work.followInWorkers([script("See you at nine"), "answers"]);
    its.asks("second", [tells(its, "Make it nine and send it", { interrupt: true })]);
    await until(() => its.cards() > 1);
    const card = await its.card();
    expect(card.approvalId).not.toBe(first.approvalId);
    await waitsForYes(its);
  });

  test("that answers a question of the helper shows the message", async () => {
    const its = await begun([{ says: "At eight or at nine?" }]);
    await its.isOver("first");
    its.work.followInWorkers([script("See you at nine"), "answers"]);
    its.asks("second", [tells(its, "At nine. Go ahead.")]);
    await waitsForYes(its);
    expect(instruction(its, "At nine. Go ahead.")).toContain("As before, the owner wants to see");
  });

  test("in the same request shows the message", async () => {
    let its: Begun | undefined;
    const later: Step = () => tells(its!, "Now send it")();
    its = await begun([{ says: "Found Nora." }, script("See you at nine"), "answers"], [later]);
    await waitsForYes(its);
  });

  test("after a restart shows the message", async () => {
    const its = await begun([{ says: "At eight or at nine?" }]);
    await its.isOver("first");
    await its.restart();
    its.work.followInWorkers([script("See you at nine"), "answers"]);
    its.asks("second", [tells(its, "At nine. Go ahead.")]);
    await waitsForYes(its);
  });

  test("lets only that message go without a card which the owner then asked for as it is", async () => {
    const its = await begun([{ says: "Found Nora." }]);
    await its.isOver("first");
    its.work.followInWorkers([script("See you at eight"), script("See you at nine"), "answers"]);
    const said = { owner_asked: { messages } };
    its.asks("second", [tells(its, "Send these", said)]);
    const card = await its.card();
    expect(its.sent()).toEqual([EIGHT]);
    expect(instruction(its, "Send these")).toContain("Only what is stated here goes out like that");
    its.approve(card);
    await until(() => its.sent().length > 1);
    expect(its.sent()).toEqual([EIGHT, NINE]);
  });

  test("ends it once the owner no longer wants to see them, and says so to the helper", async () => {
    const its = await begun([{ says: "Found Nora." }]);
    await its.isOver("first");
    its.work.followInWorkers([script("See you at eight"), "answers"]);
    its.asks("second", [tells(its, "Send it", { owner_asked: { see_first: false } })]);
    await its.isOver("second");
    expect(instruction(its, "Send it")).toContain("holds no longer");
    await its.restart();
    its.work.followInWorkers([script("See you at nine"), "answers"]);
    its.asks("third", [tells(its, "And now this")]);
    await its.isOver("third");
    expect(its.sent()).toEqual([EIGHT, NINE]);
    expect(its.cards()).toBe(0);
  });

  test.each([
    ["ends it at once, with the card that is up", false, "holds no longer"],
    ["keeps it if nothing is said of it", undefined, "As before, the owner wants to see"],
  ])("that passes on what they wrote %s", async (_, see_first, says) => {
    const its = await begun([script("See you at eight"), "answers"]);
    const first = await its.card();
    await its.isOver("first");
    its.work.followInWorkers([script("See you at nine"), "answers"]);
    // Without a card it can only send while a request goes on.
    its.asks("second", [passesOn({ see_first }), ...(see_first === false ? [waits(its)] : [])]);
    await until(() => its.sent().length > 0 || its.cards() > 1);
    expect(instruction(its, "About second")).toContain(says);
    if (see_first === undefined) return waitsForYes(its);
    await its.isOver("second");
    expect(its.sent()).toEqual([NINE]);
    expect(its.shown()).toEqual([first.approvalId]);
    expect(its.work.requests.map(({ text }) => text).join()).toContain(
      "wait for it with wait_agent",
    );
  });

  test("that passes on what they wrote can have them see it first", async () => {
    const job: Call = ["spawn_agent", { ...JOB[1], owner_asked: undefined }];
    const its = await begun([script("See you at eight"), "answers"], [], job, "allow_low_risk");
    expect((await its.card()).reason).not.toContain("before it goes out");
    await its.isOver("first");
    its.work.followInWorkers([script("See you at nine"), "answers"]);
    its.asks("second", [passesOn({ see_first: true })]);
    await until(() => its.shown().length > 1);
    await waitsForYes(its);
  });

  test("brings up no card if they never asked to see one", async () => {
    const job: Call = ["spawn_agent", { ...JOB[1], owner_asked: undefined }];
    const its = await begun([{ says: "Found Nora." }], [], job);
    await its.isOver("first");
    its.work.followInWorkers([script("See you at nine"), "answers"]);
    its.asks("second", [tells(its, "Now send it")]);
    await its.isOver("second");
    expect(its.sent()).toEqual([NINE]);
    expect(its.cards()).toBe(0);
    expect(instruction(its, "Now send it")).not.toContain("wants to see");
  });
});

const entries = ({ work }: Begun) => work.notes.filter((note) => note.startsWith("add_entry "));
const isDone = ({ work }: Begun) =>
  until(
    () => work.ledger.subagents.listForSession("mac")[0]!.status === "completed",
    "the end of its turn",
  );

/** The first message is out, unless its answer got lost, and the helper has reported. */
async function settled({ isLost = false } = {}) {
  const its = await begun([script("See you at eight"), "answers"]);
  const card = await its.card();
  await its.isOver("first");
  if (isLost) its.work.loseAnswers();
  its.approve(card);
  await until(() => its.sent().length > 0, "the first message");
  await isDone(its);
  return its;
}

describe("once they approved a message of the helper", () => {
  const NO_NEED = { owner_asked: { see_first: false } };
  const appointment: Call = [
    "codemode",
    { code: `return await tools.messenger.add_entry({ text: "Dentist on Monday" });` },
  ];
  test.each([
    ["another message", "See you at nine", false],
    ["another message after a restart", "See you at nine", true],
    ["the same words again", "See you at eight", false],
  ])("%s goes out on their word alone", async (_, text, restarts) => {
    const its = await settled();
    if (restarts) await its.restart();
    its.work.followInWorkers([script(text), "answers"]);
    its.asks("second", [tells(its, "And tell her this too", NO_NEED), waits(its)]);
    await its.isOver("second");
    expect(its.sent()).toEqual([EIGHT, `send_message ${text}`]);
    // The app that comes back after a restart has not seen the first card.
    expect(its.shown().length).toBe(restarts ? 0 : 1);
  });

  test("one of a request that is still open does as well", async () => {
    const its = await settled();
    its.work.followInWorkers([script("See you at nine"), "answers"]);
    its.asks("second", [
      tells(its, "Show them this one", { owner_asked: { see_first: true }, wait: false }),
    ]);
    await until(() => its.shown().length > 1, "the second card");
    await its.isOver("second");
    its.work.followInWorkers([script("See you at nine"), "answers"]);
    its.asks("third", [passesOn({ see_first: false }), waits(its)]);
    await its.isOver("third");
    expect(its.sent()).toEqual([EIGHT, NINE]);
    expect(its.shown().length).toBe(2);
  });

  test("another needs their yes if nobody knows whether the first one is out", async () => {
    const its = await settled({ isLost: true });
    its.work.followInWorkers([script("See you at nine"), "answers"]);
    its.asks("second", [tells(its, "And tell her this too", NO_NEED)]);
    await until(() => its.shown().length > 1 || its.sent().length > 1, "the second message");
    expect(its.sent()).toEqual([EIGHT]);
    expect((await its.card()).reason).toContain("You approved an earlier card of this work");
  });

  test("another needs their yes if nothing says how things stood as they wrote", async () => {
    const its = await settled();
    const loses: Step = () => {
      its.work.ledger.database.run("DELETE FROM owner_words WHERE task_id = 'task-second'");
      return tells(its, "And tell her this too", NO_NEED)();
    };
    its.work.followInWorkers([script("See you at nine"), "answers"]);
    its.asks("second", [loses]);
    await until(() => its.shown().length > 1 || its.sent().length > 1, "the second message");
    expect(its.sent()).toEqual([EIGHT]);
  });

  test.each([
    ["is out", false],
    ["is on its way", true],
  ])("anything but a message goes on without a card while the first %s", async (_, isHeld) => {
    const its = await begun([script("See you at eight"), "answers"]);
    const card = await its.card();
    await its.isOver("first");
    const answers = isHeld ? its.work.holdAnswers() : undefined;
    its.approve(card);
    await until(() => its.sent().length > 0, "the first message");
    if (!isHeld) await isDone(its);
    its.work.followInWorkers([appointment, "answers"]);
    const more = { ...NO_NEED, interrupt: true };
    its.asks("second", [tells(its, "Note the dentist", more), waits(its)]);
    await until(() => its.work.requests.some(({ got }) => got.startsWith("send_input")), "it");
    answers?.();
    await its.isOver("second");
    expect(entries(its)).toEqual(["add_entry Dentist on Monday"]);
    expect(its.shown().length).toBe(1);
  });

  test("a restart does not make what they wrote before the end count from later", async () => {
    const its = await begun([script("See you at eight"), "answers"]);
    const card = await its.card();
    await its.isOver("first");
    const answers = its.work.holdAnswers();
    its.approve(card);
    await until(() => its.sent().length > 0, "the first message");
    const looksOn: Step = () => {
      its.work.follow([looksOn]);
      return ["list_agents", {}];
    };
    its.asks("second", [looksOn]);
    await until(() => its.work.requests.some(({ got }) => got.startsWith("list_agents")), "it");
    answers();
    await isDone(its);
    await its.restart();
    expect(its.work.state("second")).toBe("cancelled");
    its.work.followInWorkers([script("See you at nine"), "answers"]);
    its.asks("third", [tells(its, "Just send it", NO_NEED)]);
    await until(() => its.shown().length > 0 || its.sent().length > 1, "the second message");
    expect(its.sent()).toEqual([EIGHT]);
  });
});
