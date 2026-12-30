/** The owner can ask to see a message before it goes out. A card then comes, whatever would spare it. */
import { expect, test } from "bun:test";
import { until } from "@overseer/test-support";
import { useBrainDaemon } from "./brain-driver-daemon.ts";
import { task } from "./brain-driver-fixture.ts";
import type { OwnerAsked } from "./owner-asked.ts";
import type { PluginPermissionTier } from "./plugin-state-store.ts";
import { CARDS, startTypedWork } from "./typed-work-fixture.ts";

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
