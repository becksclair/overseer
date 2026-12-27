/**
 * What a call starts with once the owner has removed a rule in Settings that she had saved from what
 * they said, with the real runtime and ledger and a scripted Brain.
 */
import { expect, test } from "bun:test";
import { until } from "@overseer/test-support";
import { enrollPhone, outcomes, useBrainDaemon } from "./brain-driver-daemon.ts";
import { OwnerClock } from "./owner-clock.ts";
import { FakePhoneLines, openCall } from "./phone-runtime-fixture.ts";
import { startTypedWork, type Step } from "./typed-work-fixture.ts";

useBrainDaemon();

const MAC = "mac";
const PHONE = "phone";
const RULE = "Sign with the boathouse.";
const ORDER = "From now on, always sign with the boathouse.";
const saves = (): Step[] => [
  ["list_standing_instructions"],
  ["add_standing_instruction", { text: RULE }],
  { says: "That is in your standing rules now." },
];

test.each(["typed", "spoken"] as const)(
  "an order that was %s says that its rule was removed",
  async (way) => {
    const openAiRealtime = new FakePhoneLines();
    const ownerClock = new OwnerClock();
    ownerClock.seenIn("Europe/Madrid");
    const work = await startTypedWork({
      openAiRealtime,
      ownerClock,
      judgeRuleChange: async () => true,
    });
    const { ledger, runtime } = work;
    enrollPhone(ledger, "handset");
    const mac = await work.owner(MAC);
    const phone = await work.owner(PHONE, "handset");
    const line = { voiceSessionId: MAC, providerSessionId: "line-1" };
    let spoken = 0;
    const says = (text: string) => {
      const turn = {
        providerSessionId: "line-1",
        role: "user" as const,
        startMs: ++spoken * 1_000,
      };
      runtime.recordVoiceTurn({ ...line, ...turn, text, sources: [] });
      return turn;
    };
    if (way === "typed") {
      await mac.say("weather", "How is the weather?", [], [{ says: "Dry." }]);
      await mac.say("order", ORDER, [], saves());
      await mac.say("thanks", "Thanks.", [], [{ says: "Any time." }]);
    } else {
      await openCall(runtime, MAC, mac.socket.epoch);
      says("How is the weather?");
      const said = [says(ORDER)];
      work.follow(saves());
      await runtime.handleOpenAiFunctionCall({
        ...line,
        providerCallId: "order",
        instruction: ORDER,
        said,
        name: "delegate_to_operator",
      });
      says("Thanks.");
      await until(() => outcomes(ledger, MAC).length === 1);
    }
    /** The words of the owner that a new call starts with, and the times beside them. */
    const start = async () => {
      await openCall(runtime, MAC, mac.socket.epoch, { desktopAttemptId: crypto.randomUUID() });
      return openAiRealtime.created
        .at(-1)!
        .contextSnapshot!.dialogue.flatMap(({ role, text, rulesRemoved }) =>
          role === "user" ? [[text, rulesRemoved?.length ?? 0]] : [],
        )
        .toReversed();
    };
    expect(await start()).toContainEqual([ORDER, 0]);

    const store = ledger.standingInstructions;
    const { id, revision } = store.list()[0]!;
    store.change({ action: "delete", id, revision }, "owner");
    expect(await start()).toEqual([
      ["How is the weather?", 0],
      [ORDER, 1],
      ["Thanks.", 0],
    ]);
    const { text } = (await phone.say("news", "What did I say?", [], [{ says: "A lot." }])).at(-1)!;
    expect(text).toContain(ORDER);
    expect(text).toContain("A standing rule was saved here from what was said.");
    expect(
      JSON.stringify(ledger.database.query("SELECT * FROM standing_instruction_words").all()),
    ).not.toContain("boathouse");
  },
);
