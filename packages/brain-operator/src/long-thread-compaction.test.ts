import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { until } from "@overseer/test-support";
import { stoppedClock } from "@overseer/test-support/clock";
import type { OperatorToolBinding } from "@overseer/operator-contract";
import { z } from "zod";
import { extractiveCompactionSummary, nextPart, transcriptLines } from "./compaction.ts";
import { BRAIN_PROVIDER, type BrainTranscriptRecord, type CompactionConfig } from "./index.ts";
import { OwnersManager } from "./testing/owners-manager.ts";
import { fixtureCredentials, startCodexSseFixture } from "./testing/codex-sse-fixture.ts";
import { untilTerminal } from "./testing/operator-fixture.ts";

const TO_SUMMARIZE = "Conversation turns to summarize:";
const isSummary = (text: string) => text.includes(TO_SUMMARIZE);

let cleanup: Array<() => unknown> = [];
afterEach(async () => {
  for (const end of cleanup.splice(0)) await end();
});

/** Words that carry no fact, `chars` long. */
const filler = (chars: number) =>
  "The garden was quiet again today. ".repeat(chars / 34 + 1).slice(0, chars);

/** One thread. A long prompt starts a compaction, because the fixture reports hardly any tokens. */
async function thread(
  compaction: CompactionConfig = { compactAtTokens: 30_000, keepRecentTokens: 10 },
) {
  const fixture = startCodexSseFixture();
  const records: BrainTranscriptRecord[] = [];
  const credentialsFile = await fixtureCredentials(true);
  const open = () => {
    const manager = new OwnersManager({
      credentialsFile,
      systemPrompt: "You are a test brain.",
      baseUrl: fixture.baseUrl,
      transcripts: {
        load: () => structuredClone(records),
        commit: (_, record) => void records.push(structuredClone(record)),
      },
      compaction,
    });
    cleanup.unshift(() => manager.close());
    return manager;
  };
  cleanup.push(() => fixture.stop());
  let manager = open();
  const model = { instanceId: BRAIN_PROVIDER, model: "gpt-6.1-terra", options: [] };
  let operator = await manager.create("long", 1, model, "full-access");

  const say = async (text: string, tools?: OperatorToolBinding) => {
    const end = new AbortController();
    const events = (await operator.events(end.signal))[Symbol.asyncIterator]();
    const commandId = crypto.randomUUID();
    const action = { kind: "prompt" as const, text, commandId };
    expect((await operator.dispatch(action, tools && { tools })).kind).toBe("accepted");
    return {
      commandId,
      ended: untilTerminal(events).then((seen) => (end.abort(), seen.at(-1)?.kind)),
    };
  };
  return {
    fixture,
    say,
    /** One turn from beginning to end. */
    turn: async (text: string, tools?: OperatorToolBinding) => {
      expect(await (await say(text, tools)).ended).toBe("completed");
    },
    stop: () => operator.dispatch({ kind: "abort", commandId: crypto.randomUUID() }),
    restart: async () => {
      const { target } = operator;
      await manager.close();
      manager = open();
      operator = await manager.bind(target);
    },
    /** What each request for a summary asked, oldest first. */
    asked: () => fixture.requests.map((request) => request.lastUserText).filter(isSummary),
    summaries: () =>
      records.flatMap((record) =>
        record.kind === "compaction" ? [JSON.parse(record.payload).summary as string] : [],
      ),
  };
}

const LONG = filler(130_000);

describe("what the model that summarizes is given", () => {
  test("everything the owner said, however long the thread and the message", async () => {
    const { fixture, turn, asked } = await thread();
    fixture.answer((text) => (isSummary(text) ? "A summary." : "Noted."));
    const long = `${filler(5_000)} The gate code is 4711. ${filler(5_000)} The spare key is with Mira.`;

    await turn(filler(110_000));
    await turn(long);
    await turn("The ferry leaves at 06:40.");
    await turn(LONG);

    expect(asked()).toHaveLength(1);
    expect(asked()[0]).toContain("The gate code is 4711.");
    expect(asked()[0]).toContain("The spare key is with Mira.");
    expect(asked()[0]).toContain("The ferry leaves at 06:40.");
  });

  test("a prefix larger than its context window in parts, each with the summary so far", async () => {
    const { fixture, turn, asked, summaries } = await thread();
    let parts = 0;
    fixture.answer((text) => (isSummary(text) ? `Summary ${++parts}.` : "Noted."));

    await turn(`Berths: 12. ${filler(700_000)} Berths: 13. ${filler(700_000)} Berths: 14.`);
    await turn(LONG);

    expect(asked()).toHaveLength(2);
    expect(asked()[0]).toContain("Berths: 12.");
    expect(asked()[0]).toContain("Berths: 13.");
    expect(asked()[1]).toStartWith(`Previous summary:\nSummary 1.\n\n${TO_SUMMARIZE}`);
    expect(asked()[1]).toContain("Berths: 14.");
    expect(summaries()).toEqual(["Summary 2."]);
  });

  test("smaller parts when the provider counts more tokens than estimated", async () => {
    const { fixture, turn, asked, summaries } = await thread();
    fixture.fail(
      400,
      JSON.stringify({ error: { message: "context_length_exceeded" } }),
      (text) => isSummary(text) && text.length > 300_000,
    );
    fixture.answer((text) => (isSummary(text) ? "A summary." : "Noted."));

    await turn(`${filler(390_000)} The ferry leaves at 06:40.`);
    await turn(LONG);

    expect(asked().map((text) => text.length > 300_000)).toEqual([true, false, false]);
    expect(asked().at(-1)).toContain("The ferry leaves at 06:40.");
    expect(summaries()).toEqual(["A summary."]);
  });

  test("nothing more when ChatGPT runs out of room in the summary itself", async () => {
    const { fixture, turn, asked, summaries } = await thread();
    await turn(filler(390_000));
    fixture.refuseNext({ hasBegun: true, error: { code: "context_length_exceeded" } });
    await turn(LONG);

    expect(asked()).toHaveLength(1);
    // The messages themselves, shortened, stand in for it.
    expect(summaries()).toHaveLength(1);
  });

  test("the beginning and the end of a long result, with the pointer that opens all of it", async () => {
    const { fixture, turn, asked } = await thread();
    fixture.answer((text) => (isSummary(text) ? "A summary." : "Noted."));
    fixture.answerTools("Read.");
    const body = `First line. ${filler(9_000)} Last line.`;
    const tools: OperatorToolBinding = {
      tools: ["read_note", "peek_context"].map((name) => ({
        name,
        description: name,
        inputSchema: z.looseObject({}),
      })),
      invoke: async () => ({ kind: "ok", data: { body } }),
    };

    await turn("call:read_note {}", tools);
    await turn(LONG, tools);

    const [text] = asked();
    expect(text).toContain("First line.");
    expect(text).toContain("Last line.");
    const pointerId = /\d+ characters left out here, full text: (ptr_tool_[0-9a-f]+)\]/.exec(
      text!,
    )?.[1];
    expect(pointerId).toBeDefined();

    await turn(`call:peek_context {"pointerId":"${pointerId}"}`, tools);
    expect(fixture.requests.at(-1)!.toolOutputs.at(-1)).toContain(body);
  });
});

describe("a model that does not answer", () => {
  test("once is asked again", async () => {
    const { fixture, turn, asked, summaries } = await thread();
    fixture.answer((text) => {
      if (!isSummary(text)) return "Noted.";
      return asked().length === 1 ? "" : "A summary.";
    });

    await turn("The ferry leaves at 06:40.");
    await turn(LONG);

    expect(asked()).toHaveLength(2);
    expect(summaries()).toEqual(["A summary."]);
  });

  test("once for each part is asked again each time", async () => {
    const { fixture, turn, asked, summaries } = await thread();
    fixture.answer((text) => {
      if (!isSummary(text)) return "Noted.";
      return asked().length % 2 ? "" : `Summary ${asked().length / 2}.`;
    });

    await turn(filler(1_400_000));
    await turn(LONG);

    expect(asked()).toHaveLength(4);
    expect(summaries()).toEqual(["Summary 2."]);
  });

  test("for the second part leaves the summary of the first and the newest words", async () => {
    const { fixture, turn, summaries } = await thread();
    fixture.answer((text) => {
      if (!isSummary(text)) return "Noted.";
      return text.startsWith("Previous summary:") ? "" : "The gate code is 4711.";
    });

    await turn(filler(1_400_000));
    await turn("The ferry leaves at 06:40.");
    await turn(LONG);

    expect(summaries()).toHaveLength(1);
    expect(summaries()[0]).toContain("The gate code is 4711.");
    expect(summaries()[0]).toContain("The ferry leaves at 06:40.");
    expect(summaries()[0]).toContain("characters left out here");
  });

  test("leaves the previous summary whole, time after time", async () => {
    const { fixture, turn, summaries } = await thread({
      compactAtTokens: 30_000,
      keepRecentTokens: 7_500,
    });
    const first = `${filler(3_600)} The spare key is with Mira.`;
    fixture.answer((text) => {
      if (!isSummary(text)) return "Noted.";
      return text.startsWith("Previous summary:") ? "" : first;
    });

    await turn("Hello.");
    for (let i = 0; i < 4; i++) await turn(`${LONG} Round ${i}.`);

    expect(summaries()).toHaveLength(4);
    expect(summaries().at(-1)).toContain(first);
    expect(summaries().at(-1)).toContain("Round 2.");
  });

  test("in time leaves the turn to go on without it", async () => {
    const { fixture, turn, say, summaries } = await thread({
      compactAtTokens: 30_000,
      keepRecentTokens: 10,
      limitMs: 100,
    });
    fixture.answer(() => "Noted.");
    await turn("The ferry leaves at 06:40.");

    using timers = stoppedClock();
    fixture.pause({ count: 1 });
    const { ended } = await say(LONG);
    await timers.until(() => fixture.requests.at(-1)?.lastUserText.includes(TO_SUMMARIZE));
    expect(await timers.through(ended)).toBe("completed");
    expect(summaries()).toEqual([expect.stringContaining("The ferry leaves at 06:40.")]);
  });
});

describe("until the new summary is complete, the messages stay", () => {
  test("when the owner stops the turn that waits for it", async () => {
    const { fixture, turn, say, stop, asked, summaries } = await thread();
    fixture.answer((text) => (isSummary(text) ? "A summary." : "Noted."));
    await turn("The ferry leaves at 06:40.");

    fixture.pause({ count: 1 });
    const { ended } = await say(LONG);
    await fixture.paused();
    await stop();
    expect(await ended).toBe("cancelled");
    expect(summaries()).toEqual([]);

    fixture.resume();
    await turn(LONG);
    expect(asked().at(-1)).toContain("The ferry leaves at 06:40.");
    expect(summaries()).toEqual(["A summary."]);
  });

  test("when a restart comes between two parts", async () => {
    const { fixture, turn, say, restart, asked, summaries } = await thread();
    fixture.answer((text) => (isSummary(text) ? "A summary." : "Noted."));
    await turn(`Berths: 12. ${filler(1_400_000)} Berths: 14.`);

    fixture.pause({ after: 1, count: 1 });
    await say(LONG);
    await fixture.paused();
    expect(asked()).toHaveLength(2);
    await restart();
    expect(summaries()).toEqual([]);

    fixture.resume();
    await turn(LONG);
    expect(asked()[2]).toContain("Berths: 12.");
    expect(asked()[3]).toContain("Berths: 14.");
  });

  test("when it was prepared in the background and failed", async () => {
    const { fixture, turn, asked, summaries } = await thread({
      compactAtTokens: 30_000,
      backgroundTriggerTokens: 0,
      keepRecentTokens: 10,
    });
    let isDown = true;
    fixture.answer((text) => (isSummary(text) ? (isDown ? "" : "A summary.") : "Noted."));
    await turn("The ferry leaves at 06:40.");
    await turn("Thanks.");
    await until(() => asked().length === 1);
    await turn("Bye.");
    await until(() => asked().length === 2);

    isDown = false;
    await turn(LONG);
    expect(summaries()).toEqual(["A summary."]);
  });
});

/** Too long together with what `writing` begins with, and short enough without it. */
const LATER = filler(70_000);

/** A thread whose summary in the background waits before its end, as do `count` answers from it. */
async function writing({ count = 1, limitMs = 299_999, first = "The first summary." } = {}) {
  const limits = spyOn(AbortSignal, "timeout");
  cleanup.push(() => limits.mockRestore());
  const opened = await thread({
    compactAtTokens: 30_000,
    backgroundTriggerTokens: 10_000,
    keepRecentTokens: 10,
    limitMs,
  });
  const { fixture, turn, asked } = opened;
  fixture.countTokens();
  fixture.answer((text) => {
    if (!isSummary(text)) return "Noted.";
    return asked().length === 1 ? first : "Another summary.";
  });
  await turn("Hello.");
  fixture.pause({ after: 1, count });
  await turn(`The ferry leaves at 06:40. ${filler(60_000)}`);
  await fixture.paused();
  expect(asked()).toHaveLength(1);
  return {
    ...opened,
    /** Resolves once a turn waits for that summary, with a time limit of its own. */
    waited: () =>
      until(() => limits.mock.calls.filter(([ms]) => ms === limitMs).length === 2 || undefined),
  };
}

describe("a limit that is reached while a summary is being written in the background", () => {
  test("waits for that one", async () => {
    const { fixture, say, summaries, waited } = await writing();
    const { ended } = await say(LATER);
    await waited();
    fixture.resume();
    expect(await ended).toBe("completed");
    expect(summaries()).toEqual(["The first summary."]);
    // Its own request comes right after the one for the summary.
    expect(fixture.requests.slice(2, 4).map((request) => isSummary(request.lastUserText))).toEqual([
      true,
      false,
    ]);
    expect(fixture.requests[3]!.dialogue.join("\n")).toContain("The first summary.");
  });

  test("goes on without a summary if none is written in time", async () => {
    using timers = stoppedClock();
    const { fixture, say, summaries } = await writing({ count: Infinity, limitMs: 100 });
    const { ended } = await say(LATER);
    // Nothing is answered until the turn goes on, however many summaries were asked for by then.
    await timers.until(() => summaries().length === 1);
    fixture.resume();
    expect(await timers.through(ended)).toBe("completed");
    expect(summaries()).toEqual([expect.stringContaining("The ferry leaves at 06:40.")]);
  });

  test("asks for another if that one fails", async () => {
    const { fixture, say, summaries, waited } = await writing({ first: "" });
    const { ended } = await say(LATER);
    await waited();
    fixture.resume();
    expect(await ended).toBe("completed");
    expect(summaries()).toEqual(["Another summary."]);
  });

  test("ends when the owner stops the turn, and the messages stay", async () => {
    const { fixture, turn, say, stop, asked, summaries, waited } = await writing({ first: "" });
    const { ended } = await say(LATER);
    await waited();
    await stop();
    expect(await ended).toBe("cancelled");
    expect(summaries()).toEqual([]);

    fixture.resume();
    await turn(LATER);
    expect(asked().at(-1)).toContain("The ferry leaves at 06:40.");
    expect(summaries()).toEqual(["Another summary."]);
  });
});

describe("nextPart", () => {
  const messages = [
    { role: "user", content: `${"Eins zwei drei. ".repeat(400)}Ende 😀` },
    { role: "assistant", content: [{ type: "text", text: "漢字".repeat(900) }] },
    { role: "user", content: "Newest." },
  ];

  test.each([20, 100, 1_000, 100_000])("reads everything once, %p tokens at a time", (tokens) => {
    const lines = transcriptLines(messages);
    const parts: string[] = [];
    for (let place = { index: 0, offset: 0 }; place.index < lines.length;) {
      const { text, next } = nextPart(lines, place, tokens);
      expect(Buffer.byteLength(text)).toBeLessThanOrEqual(tokens * 3);
      expect(Buffer.from(text).toString()).toBe(text);
      parts.push(text);
      place = next;
    }
    const read = parts.join("\n").replaceAll(/ \[continues\]\n\[continued\] /g, "");
    expect(read).toBe(lines.join("\n"));
  });

  test("breaks a long message between two sentences", () => {
    const lines = transcriptLines(messages);
    const { text } = nextPart(lines, { index: 0, offset: 0 }, 100);
    expect(text).toEndWith("drei.  [continues]");
  });
});

describe("extractiveCompactionSummary", () => {
  test("keeps the newest messages and says which are missing", () => {
    const at = Date.parse("2026-03-01T08:00:00Z");
    const messages = Array.from({ length: 200 }, (_, i) => ({
      role: "user",
      content: `Entry ${i}. ${filler(90)}`,
      timestamp: at + i * 60_000,
    }));
    const summary = extractiveCompactionSummary(messages, "Before.");

    expect(summary).toStartWith("Earlier summary: Before.");
    expect(summary).toContain("Entry 199.");
    expect(summary).not.toContain("Entry 0.");
    const missing = /Missing here: (\d+) older messages, from (\S+) to (\S+)\./.exec(summary)!;
    expect(missing[2]).toBe("2026-03-01T08:00:00.000Z");
    expect(missing[3]).toBe(new Date(at + (Number(missing[1]) - 1) * 60_000).toISOString());
    expect(summary).toContain(`Entry ${missing[1]}.`);
    expect(summary.length).toBeLessThan(4_300);
  });
});
