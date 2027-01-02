/**
 * "Text Nora that the proofs come on Thursday", said from the car on the phone line that the owner has
 * unlocked. It goes out as from their app, where nobody can tap a card while driving (owner decision,
 * 2 January 2027). Real daemon, sockets and plugin pool, with a made-up check that notes what it reads.
 */
import { expect, test } from "bun:test";
import type { ToolIntentJudge } from "@overseer/provider-openai";
import { until } from "@overseer/test-support";
import { useBrainDaemon } from "./brain-driver-daemon.ts";
import { passphrase, setup } from "./owner-line-fixture.ts";
import { settledTurn } from "./phone-runtime-fixture.ts";
import { type Step, write } from "./typed-work-fixture.ts";

useBrainDaemon();

const TEXT = "The proofs come on Thursday";
const WHERE = [
  ["in the app", true],
  ["on the unlocked line", false],
] as const;

const states = (more: object = {}): Step => {
  const [name, args] = write(TEXT);
  return [name, { ...args, owner_asked: { messages: [{ to: "Nora", text: TEXT, ...more }] } }];
};

async function onCall(onApp: boolean, verdict: "aligned" | "confirm" = "aligned", unlock = true) {
  const judged: Parameters<ToolIntentJudge>[0][] = [];
  const at = await setup({
    onApp,
    unlock: unlock && !onApp,
    extra: {
      judgeAskedMessage: async (question) => {
        judged.push(question);
        return verdict;
      },
    },
  });
  const nora = { name: "Nora", address: "+12025550101" };
  at.ledger.plugins.knownRecipients.add("messenger", "nora", nora);
  return {
    ...at,
    judged,
    /** Asks for something and waits until it is settled. */
    async gets(words: string, steps: Step[]) {
      await at.ask(words, [...steps, { says: "Sent." }]);
      await until(() => at.finished() === 1, "the end of the request");
    },
    /** Kate says this on the call, right after these words of the owner. */
    async tells(text: string, { startMs }: { startMs: number }) {
      const turn = { providerSessionId: at.providerSessionId, role: "assistant" as const };
      const voiceSessionId = at.sessionId;
      const spoken = { ...turn, startMs: startMs + 500, voiceSessionId, text, sources: [] };
      at.work.runtime.recordVoiceTurn(spoken);
      await settledTurn(at.ledger, at.sessionId, spoken);
    },
  };
}

test.each(WHERE)("a message that they clearly ask for %s needs no card", async (_, onApp) => {
  const at = await onCall(onApp);
  const words = `Text Nora: ${TEXT}`;
  await at.gets(words, [states()]);
  expect(at.work.notes).toEqual([`send_message ${TEXT}`]);
  expect(at.screen.shown()).toMatchObject({ open: [], decided: [] });
  // The passphrase and what came before it are no part of what they asked for.
  expect(at.judged).toMatchObject([{ instruction: words }]);
});

test.each(WHERE)("so does a draft that she read to them %s", async (_, onApp) => {
  const at = await onCall(onApp);
  const words = `Text Nora: ${TEXT}`;
  const asked = await at.say("What would you write to Nora?");
  await at.tells(`I would write: ${TEXT}`, asked);
  at.judged.length = 0;
  await at.gets("Send it", [states({ accepted_draft: {} })]);
  expect(at.work.notes).toEqual([`send_message ${TEXT}`]);
  const talk = JSON.stringify(at.judged[0]!.earlier);
  expect(talk).toContain(TEXT);
  expect(talk).not.toContain(words);
  expect(talk).not.toContain(passphrase);
});

test.each(WHERE)(
  "one that the check does not find in their words %s has a card",
  async (_, onApp) => {
    const at = await onCall(onApp, "confirm");
    await at.ask("Tell Nora something nice", [states()]);
    const card = await at.screen.sees();
    expect(at.work.notes).toEqual([]);
    at.screen.elsewhere(at.screen.approval(card, "deny"));
    await at.screen.noneOpen();
    expect(at.work.notes).toEqual([]);
  },
);

test("what was said before the line was unlocked does not count", async () => {
  const at = await onCall(false, "aligned", false);
  await at.say("Text Nora that she is fired");
  await at.say(passphrase);
  expect(at.work.runtime.sessionAuthState(at.sessionId)).toBe("owner_unlocked");
  await at.gets(`Text Nora: ${TEXT}`, [states()]);
  expect(at.judged).toMatchObject([{ instruction: `Text Nora: ${TEXT}` }]);
  expect(JSON.stringify(at.judged)).not.toContain("fired");
});
