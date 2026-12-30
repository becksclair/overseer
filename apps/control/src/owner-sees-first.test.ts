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
      work.follow([...steps, { says: "Done." }]);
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

  test.each([
    ["the change", "See you at nine", "after they wrote", false],
    ["the same again", "See you at eight", "after they wrote", false],
    ["the change", "See you at nine", "right before they wrote", false],
    ["the same again", "See you at eight", "right before they wrote", false],
    ["the same again", "See you at eight", "right before they wrote, and got no answer", true],
  ])(
    "that passes it on has %s (%s) wait if they approved the old card %s",
    async (_, text, when, isLost) => {
      const its = await begun([script("See you at eight"), "answers"]);
      const first = await its.card();
      await its.isOver("first");
      its.work.followInWorkers([script("See you at eight"), "answers"]);
      if (isLost) its.work.loseAnswers();
      const plugin = its.work.holdAnswers();
      const isSent = async () => {
        its.approve(first);
        await until(() => its.sent().length > 0);
      };
      if (when !== "after they wrote") await isSent();
      const goesOn = its.work.keepBusy();
      const asked = its.work.requests.length;
      its.asks("second", [passesOn({ see_first: false }), waits(its)]);
      await until(() => its.work.requests.length > asked);
      if (when === "after they wrote") await isSent();
      plugin();
      its.work.followInWorkers([script(text), "answers"]);
      goesOn();
      await until(() => its.shown().length > 1 || its.sent().length > 1);
      expect(its.sent()).toEqual([EIGHT]);
      expect(instruction(its, "About second")).toContain("As before, the owner wants to see");
      const next = await its.card();
      expect(next.approvalId).not.toBe(first.approvalId);
      its.approve(next);
      await until(() => its.sent().length > 1);
      expect(its.sent()).toEqual([EIGHT, `send_message ${text}`]);
      await its.isOver("second");
      expect(its.work.requests.map((request) => request.text).join()).toContain(
        "the message on that card went out or may have",
      );
    },
  );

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
