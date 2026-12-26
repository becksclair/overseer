/**
 * What the Brain and the voice know of a wish that should stay, heard on a call, while nothing has
 * been saved for it. Real sockets against the real daemon, with a scripted Brain.
 */
import { describe, expect, test } from "bun:test";
import type { FunctionCall } from "@overseer/provider-openai";
import { until } from "@overseer/test-support";
import { outcomes, useBrainDaemon } from "./brain-driver-daemon.ts";
import { FakePhoneRealtime, openCall } from "./phone-runtime-fixture.ts";
import { controlPrompts } from "./prompts/index.ts";
import type { OperatorRuntimeOptions } from "./runtime.ts";
import { HEARD_LASTING } from "./source-facts.ts";
import { type Call, startTypedWork, type Step } from "./typed-work-fixture.ts";

useBrainDaemon();

const HERON = "When you order coffee, order the Heron.";
const MARLIN = "When you order coffee, order the Marlin.";
const { nothingKeptBrief } = controlPrompts("en");
const SAYS_SO: Step = { says: "Got it, the Marlin it is. I've swapped it in." };
const LISTS: Call = ["list_standing_instructions"];

/** Keeps what she is given in its order, as the service would get it. */
class Voice extends FakePhoneRealtime {
  readonly given: string[] = [];
  noteWatch(input: { brief: string }) {
    this.given.push(input.brief);
    return true;
  }
  override async sendFunctionOutput(
    input: Parameters<FakePhoneRealtime["sendFunctionOutput"]>[0],
  ): Promise<void> {
    input.beforeTold?.();
    const { status, summary } = input.output as { status?: string; summary?: string };
    if (summary) this.given.push(`${status}: ${summary}`);
    return super.sendFunctionOutput(input);
  }
}

async function onCall(options: Partial<OperatorRuntimeOptions> = {}) {
  const voice = new Voice();
  const work = await startTypedWork({ openAiRealtime: voice, ...options });
  const { socket } = await work.owner("mac");
  await openCall(work.runtime, "mac", socket.epoch, { sessionChannel: "standard" });
  const store = work.ledger.standingInstructions;
  store.change({ action: "add", text: HERON }, "assistant");
  let calls = 0;
  const hands = (name: FunctionCall["name"], instruction: string, isLasting: boolean) => {
    const call = { voiceSessionId: "mac", providerSessionId: "rtc_mac" };
    const turn = { ...call, role: "user" as const, startMs: ++calls * 1_000 };
    work.runtime.recordVoiceTurn({ ...turn, text: instruction, sources: [] });
    return work.runtime.handleOpenAiFunctionCall({
      ...call,
      providerCallId: `request-${calls}`,
      name,
      instruction,
      said: [turn],
      ...(isLasting && { isLasting }),
    });
  };
  const changes = (): Call => {
    const { id, revision } = store.list()[0]!;
    return ["update_standing_instruction", { id, revision, text: MARLIN }];
  };
  return {
    ...work,
    voice,
    hands,
    changes,
    rules: () => store.list().map(({ text }) => text),
    /** Hands the words over and waits for what comes of them. Returns what the Brain was given. */
    async asks(words: string, steps: Step[], isLasting = true) {
      const asked = work.requests.length;
      const done = outcomes(work.ledger, "mac").length;
      work.follow(steps);
      await hands("delegate_to_operator", words, isLasting);
      await until(() => outcomes(work.ledger, "mac").length > done);
      await until(() => voice.given.some((given) => given.startsWith("completed: ")));
      return work.requests[asked]!.text;
    },
  };
}
const WORDS = "It's the Marlin I want, not the Heron.";

describe("a wish that should stay, heard on a call", () => {
  test("that the Brain only says is seen to is told to her as not saved, ahead of its reply", async () => {
    const { asks, voice, rules } = await onCall();
    expect(await asks(WORDS, [SAYS_SO])).toContain(HEARD_LASTING);
    expect(rules()).toEqual([HERON]);
    expect(voice.given).toEqual([
      nothingKeptBrief,
      expect.stringContaining("completed: Got it, the Marlin it is."),
    ]);
  });

  test("that the Brain has saved is not told to her as unsaved", async () => {
    const { asks, voice, rules, changes } = await onCall();
    await asks(WORDS, [LISTS, changes, SAYS_SO]);
    expect(rules()).toEqual([MARLIN]);
    expect(voice.given).not.toContain(nothingKeptBrief);
  });

  test("whose change was refused is told to her as not saved", async () => {
    const { asks, voice, rules, changes } = await onCall({ judgeRuleChange: async () => false });
    await asks(WORDS, [LISTS, changes, SAYS_SO]);
    expect(rules()).toEqual([HERON]);
    expect(voice.given.at(-2)).toBe(nothingKeptBrief);
  });

  test("is not what other work is", async () => {
    const { asks, voice } = await onCall();
    expect(await asks("Order the Marlin today.", [SAYS_SO], false)).not.toContain(HEARD_LASTING);
    expect(voice.given).not.toContain(nothingKeptBrief);
  });

  test("is known with an addition to work that is under way", async () => {
    const { asks, hands, keepBusy, voice, requests } = await onCall();
    const goOn = keepBusy();
    const asked = asks("What is the weather like?", [LISTS, SAYS_SO, SAYS_SO], false);
    await until(() => requests.length === 1);
    const added = hands("steer_operator", WORDS, true);
    goOn();
    await Promise.all([asked, added]);
    expect(requests[0]!.text).not.toContain(HEARD_LASTING);
    expect(requests.at(-1)!.text).toContain(HEARD_LASTING);
    expect(voice.given.at(-2)).toBe(nothingKeptBrief);
  });
});
