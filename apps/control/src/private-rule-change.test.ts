/**
 * Changes to the standing rules by requests that have read the web, also where nobody else may be
 * shown them, with the real runtime and ledger, a scripted Brain and a made-up web.
 */
import { expect, test } from "bun:test";
import { type StandingInstruction, standingInstructionsSchema } from "@overseer/protocol";
import { until } from "@overseer/test-support";
import { outcomes, reset, useBrainDaemon } from "./brain-driver-daemon.ts";
import { FakePhoneLines, openCall } from "./phone-runtime-fixture.ts";
import { createPublicWebVerifyBinding, PUBLIC_WEB_SEARCH_TOOL_NAME } from "./public-web-verify.ts";
import { type Call, startTypedWork, type Step } from "./typed-work-fixture.ts";

useBrainDaemon();

const MAC = "mac";
const HERON = "When you order coffee, order the Heron.";
const MARLIN = "When you order coffee, order the Marlin.";
const PAGE = "The Marlin is back, and the Heron is sold out.";
const WISH =
  "What is new at Tollgate Roasters? And when you order my coffee, make it the Marlin from now on.";

/** The rule says Heron, and the page of the roaster has news of the Marlin. */
async function atTheRoaster() {
  const work = await startTypedWork({
    openAiRealtime: new FakePhoneLines(),
    ownerWeb: () =>
      createPublicWebVerifyBinding({
        ownerResearch: true,
        searchBackend: async () => ({
          backend: "made up",
          results: [
            { title: "Tollgate Roasters", url: "https://roasters.example/", snippet: PAGE },
          ],
        }),
      }),
  });
  const mac = await work.owner(MAC);
  const store = work.ledger.standingInstructions;
  store.change({ action: "add", text: HERON }, "assistant");
  const steps: Step[] = [
    [PUBLIC_WEB_SEARCH_TOOL_NAME, { query: "Tollgate Roasters" }],
    ["list_standing_instructions"],
    (): Call => {
      const { id, revision } = store.list()[0]!;
      return ["update_standing_instruction", { id, revision, text: MARLIN }];
    },
    { says: "That is how it stands." },
  ];
  /** The owner says it on the call that is up on the Mac. */
  const speaks = async (line: string, words: string) => {
    const call = { voiceSessionId: MAC, providerSessionId: line };
    const turn = { providerSessionId: line, role: "user" as const, startMs: 1_000 };
    work.runtime.recordVoiceTurn({ ...call, ...turn, text: words, sources: [] });
    work.follow(steps);
    await work.runtime.handleOpenAiFunctionCall({
      ...call,
      providerCallId: "request-1",
      instruction: words,
      said: [turn],
      name: "delegate_to_operator",
    });
    await until(() => outcomes(work.ledger, MAC).length > 0);
  };
  /** What an app gets for its list. */
  const inSettings = async (query = ""): Promise<StandingInstruction[]> => {
    const url = `http://127.0.0.1:${work.runtime.port}/v1/settings/standing-instructions${query}`;
    return standingInstructionsSchema.parse(await (await fetch(url)).json()).instructions;
  };
  const rules = () => store.list().map(({ text }) => text);
  return { ...work, mac, steps, speaks, rules, inSettings };
}

/** Such a call still knew what was cleared, so none of its words are shown to anybody later. */
async function goesOnAfterReset({
  runtime,
  ledger,
  mac,
}: Awaited<ReturnType<typeof atTheRoaster>>) {
  const { epoch } = mac.socket;
  const desktopAttemptId = crypto.randomUUID();
  await openCall(runtime, MAC, epoch, { desktopAttemptId });
  mac.socket.send(reset(MAC, epoch, "reset", 1));
  await until(() => ledger.operatorGeneration(MAC)?.threadGeneration === 2);
  const dropped = await fetch(`http://127.0.0.1:${runtime.port}/v1/openai/calls`, {
    method: "DELETE",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      sessionId: MAC,
      connectionEpoch: epoch,
      desktopAttemptId,
      reason: "media-recovery",
    }),
  });
  expect(dropped.status).toBe(200);
  await openCall(runtime, MAC, epoch, { desktopAttemptId });
}

type Roaster = Awaited<ReturnType<typeof atTheRoaster>>;
test.each<[string, (on: Roaster) => Promise<unknown>]>([
  ["typed", (on) => on.mac.say("wish", WISH, [], on.steps)],
  [
    "typed in private",
    (on) => {
      on.ledger.conversation.withhold(MAC);
      return on.mac.say("wish", WISH, [], on.steps);
    },
  ],
  [
    "said on a private call",
    async (on) => {
      on.ledger.conversation.withhold(MAC);
      await openCall(on.runtime, MAC, on.mac.socket.epoch);
      await on.speaks("line-1", WISH);
    },
  ],
  [
    "said on a call that had a Reset and then a new line",
    async (on) => {
      await goesOnAfterReset(on);
      await on.speaks("line-2", WISH);
    },
  ],
])("a wish for a rule is saved at once by a request that has read a page, %s", async (_, asks) => {
  const on = await atTheRoaster();
  await asks(on);
  const last = on.requests.at(-1)!.text;
  expect(last).toContain(PAGE);
  expect(last).toContain("The owner wants to hear that it was saved");
  expect(on.rules()).toEqual([MARLIN]);
  expect(last).toContain("savedAfterReading");
  expect(await on.inSettings("?sources=1")).toMatchObject([{ sources: [{ kind: "web" }] }]);
});

test("Settings says what a rule was saved after, until the owner writes it themselves", async () => {
  const on = await atTheRoaster();
  const { standingInstructions } = on.ledger;
  await on.mac.say("wish", WISH, [], on.steps);
  on.ledger.conversation.withhold(MAC);
  const [rule] = standingInstructions.list();
  expect(rule).toMatchObject({ text: MARLIN });
  // An older app rejects a field that it does not know.
  expect(await on.inSettings()).toEqual([rule!]);

  const own = "Answer in short sentences.";
  await on.mac.say(
    "own",
    own,
    [],
    [
      ["list_standing_instructions"],
      ["add_standing_instruction", { text: own }],
      { says: "Short it is." },
    ],
  );
  const last = on.requests.at(-1)!.text;
  expect(last.slice(last.lastIndexOf(own))).not.toContain("savedAfterReading");
  const [marlin, short] = await on.inSettings("?sources=1");
  expect(marlin).toMatchObject({ text: MARLIN, sources: [{ kind: "web" }] });
  expect(short).toMatchObject({ text: own, createdBy: "assistant" });
  expect(short).not.toHaveProperty("sources");

  standingInstructions.change({ ...rule!, action: "update", text: HERON }, "owner");
  expect((await on.inSettings("?sources=1"))[0]).not.toHaveProperty("sources");
});
