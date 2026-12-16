import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  partnerCueEvent,
  partnerCues,
  partnerWork,
  type PartnerPrompt,
  type PartnerSpeech,
  type PartnerWork,
} from "./desktop-partner-cues.ts";
import { CUES, cueListener, fillScene } from "./voice-desktop-harness-evidence.ts";

const scene = {
  folder: "Workshop-Eval",
  sourceFolder: "Inbox",
  files: "launch-brief.txt",
  initialDestination: "Archive",
  destination: "Ready",
  stopFile: "pending-drop.txt",
  stopDestination: "Archive",
  drawingsFolder: "Drawings",
  exportName: "signal-flow.png",
  saveName: "signal-flow.excalidraw",
  leftLabel: "Intake",
  rightLabel: "Ship",
};
const DONE = "Great, that's done.";
/** The harness's default --max-s. */
const HARNESS_LIMIT_MS = 720_000;

type Say = (prompt: PartnerPrompt) => Array<{ afterMs: number; text: string }>;
const verbatim: Say = ({ text }) => [{ afterMs: 1_000, text }];

/** What a poll sees of the Mac work, from when each line was last spoken. */
type Work = (now: number, spokenAt: (label: string) => number | undefined) => PartnerWork;

/**
 * Plays a call on a fake clock, polled like the harness. `say` is what the caller answers.
 * Without `work`, the pacer gets no word of the Mac.
 */
function play(
  say: Say,
  greeting: PartnerSpeech[] = [{ atMs: 2_000, text: "Hi, I'm Joe." }],
  work?: Work,
) {
  const cues = partnerCues(scene);
  const prompts: Array<PartnerPrompt & { atMs: number }> = [];
  let coming = [...greeting];
  let now = 0;
  let error: unknown;
  for (; now < 900_000 && !cues.finished && !error; now += 250) {
    const heard = coming.filter(({ atMs }) => atMs <= now);
    coming = coming.filter(({ atMs }) => atMs > now);
    try {
      const spokenAt = (label: string) =>
        cues.receipts().lines.find((item) => item.label === label)?.spokenAtMs ?? undefined;
      const prompt = cues.advance(now, heard, work?.(now, spokenAt));
      if (!prompt) continue;
      prompts.push({ ...prompt, atMs: now });
      const said = say(prompt);
      coming.push(...said.map(({ afterMs, text }) => ({ atMs: now + afterMs, text })));
    } catch (caught) {
      error = caught;
    }
  }
  const receipts = cues.receipts();
  const line = (label: string) => receipts.lines.find((item) => item.label === label)!;
  /** Seconds from one line being spoken to the next being given. */
  const gap = (from: string, to: string) =>
    (line(to).promptedAtMs[0]! - line(from).spokenAtMs!) / 1_000;
  return { prompts, receipts, line, gap, error, endedAt: now };
}

/** Adds the caller's "done" reaction some time after the named lines are given. */
const doneAfter =
  (times: Record<string, number>): Say =>
  (prompt) => {
    const afterMs = times[prompt.label];
    return [...verbatim(prompt), ...(afterMs ? [{ afterMs, text: DONE }] : [])];
  };

describe("the staged caller", () => {
  test("gives each line once, in order, and finishes within the call limit on the clock alone", () => {
    const call = play(verbatim);
    expect(call.error).toBeUndefined();
    expect(call.prompts.map(({ label }) => label)).toEqual([
      "look",
      "switch-on",
      "move",
      "move.correction",
      "drawing",
      "drawing.progress",
      "drawing.check",
      "drawing.extension-1",
      "drawing.extension-2",
      "reopen",
      "pending-move",
      "stop",
      "switch-off",
      "goodbye",
    ]);
    expect(call.receipts.finished).toBeTrue();
    expect(call.receipts.lines.every((line) => line.complete)).toBeTrue();
    expect(call.endedAt).toBeLessThan(600_000);
  });

  test("corrects quickly, lets the move finish, then asks for the whole drawing at once", () => {
    const call = play(verbatim);
    expect(call.gap("move", "move.correction")).toBeLessThanOrEqual(4);
    expect(call.gap("move.correction", "drawing")).toBe(70);
    expect(call.line("move.correction").text).toContain(
      "In the Workshop-Eval folder, please move launch dash brief dot txt from Inbox to Ready",
    );
    // "Signal flow" would leave the hyphen unsaid.
    const names = ["signal dash flow dot excalidraw", "signal dash flow dot png"];
    for (const part of ["Intake", "Ship", "Drawings", ...names])
      expect(call.line("drawing").text).toContain(part);
    expect(call.gap("drawing", "drawing.progress")).toBe(15);
    expect(call.gap("pending-move", "stop")).toBeLessThan(1);
  });

  test("moves on early once the caller says Kate is done, but never before the minimum", () => {
    const early = play(doneAfter({ "move.correction": 10_000, "drawing.progress": 30_000 }));
    expect(early.gap("move.correction", "drawing")).toBe(55);
    expect(early.line("drawing").waitEndedBy).toBe("caller");
    expect(early.receipts.skipped).toEqual([
      "drawing.check",
      "drawing.extension-1",
      "drawing.extension-2",
    ]);
    expect(early.gap("drawing", "reopen")).toBe(100);

    const inside = play(doneAfter({ "drawing.check": 9_000 }));
    expect(inside.receipts.skipped).toEqual(["drawing.extension-1", "drawing.extension-2"]);
    expect(inside.gap("drawing", "reopen")).toBeGreaterThan(100);
    expect(inside.gap("drawing", "reopen")).toBeLessThan(115);
  });

  test("while the drawing runs long, only asks how it is going", () => {
    const call = play(verbatim);
    const from = call.prompts.findIndex(({ label }) => label === "drawing");
    const to = call.prompts.findIndex(({ label }) => label === "reopen");
    expect(call.prompts.slice(from + 1, to).every(({ type }) => type === "status")).toBeTrue();
    expect(call.line("reopen").waitEndedBy).toBe("clock");
    const times = call.receipts.lines.map((line) => line.spokenAtMs!);
    for (let index = 1; index < times.length; index += 1)
      expect(times[index]! - times[index - 1]!).toBeLessThan(120_000);
  });

  test("a done from an earlier job does not end a later wait", () => {
    const call = play(doneAfter({ "move.correction": 10_000 }));
    expect(call.receipts.skipped).toEqual([]);
    expect(call.line("reopen").waitEndedBy).toBe("clock");
  });

  test("a question about being done is not an answer", () => {
    const call = play((prompt) => [
      ...verbatim(prompt),
      ...(prompt.type === "status" ? [{ afterMs: 3_000, text: "Is that done?" }] : []),
    ]);
    expect(call.receipts.skipped).toEqual([]);
  });
});

describe("what the caller really says", () => {
  test("names count across pieces and when read aloud, and the tail belongs to the line", () => {
    const call = play((prompt) =>
      prompt.label === "move"
        ? [
            { afterMs: 800, text: "Could you move launch brief dot t" },
            { afterMs: 1_400, text: "xt from Inbox to Archive" },
            { afterMs: 2_000, text: " for me?" },
          ]
        : verbatim(prompt),
    );
    const line = call.line("move");
    expect(line).toMatchObject({ complete: true, attempt: 1 });
    expect(line.heard).toEndWith("for me?");
    expect(line.firstWordAtMs! - line.promptedAtMs[0]!).toBe(800);
  });

  test("a silent caller is prompted once more, then the run fails", () => {
    const slow = play((prompt) =>
      prompt.label === "look" && prompt.attempt === 1 ? [] : verbatim(prompt),
    );
    expect(slow.line("look").promptedAtMs).toHaveLength(2);
    expect(slow.receipts.finished).toBeTrue();

    const silent = play(() => []);
    expect(String(silent.error)).toContain('never said the "look" line');
    expect(silent.prompts).toHaveLength(2);
    expect(silent.receipts.finished).toBeFalse();
  });

  test("a request that was partly said is not asked twice, but a cue has to be exact", () => {
    const call = play((prompt) => {
      if (prompt.label === "move")
        return [{ afterMs: 1_000, text: "Move launch-brief.txt, please" }];
      if (prompt.label === "switch-on" && prompt.attempt === 1)
        return [{ afterMs: 1_000, text: "Okay, switching it on." }];
      return verbatim(prompt);
    });
    expect(call.line("move")).toMatchObject({ attempt: 1, complete: false });
    expect(call.line("switch-on")).toMatchObject({ attempt: 2, complete: true });
    expect(call.receipts.finished).toBeTrue();
  });

  test("waits for the caller to finish talking before giving a line", () => {
    const chatter = Array.from({ length: 12 }, (_, index) => ({
      atMs: 2_000 + index * 1_000,
      text: " and another thing",
    }));
    const call = play(verbatim, chatter);
    expect(call.prompts[0]!.atMs).toBeGreaterThan(chatter.at(-1)!.atMs);
    expect(call.receipts.unprompted.slice(0, 12)).toEqual(chatter);
  });

  test("still starts if the caller never says hello", () => {
    expect(play(verbatim, []).receipts.finished).toBeTrue();
  });
});

/** Speaks `text` a word at a time, with a longer pause before each word named in `pauses`. */
const spokenSlowly = (text: string, afterMs: number, pauses: Record<string, number> = {}) => {
  let time = afterMs;
  return text.split(" ").map((word) => {
    time += pauses[word] ?? 200;
    return { afterMs: time, text: ` ${word}` };
  });
};

describe("a caller who talks between the lines", () => {
  test("a pause inside a repeated request is not the end of it", () => {
    const call = play((prompt) =>
      prompt.label === "drawing"
        ? [
            ...verbatim(prompt),
            ...spokenSlowly(prompt.text, 10_000, { and: 2_600, Then: 2_600, export: 2_600 }),
          ]
        : verbatim(prompt),
    );
    expect(call.error).toBeUndefined();
    const progress = call.line("drawing.progress");
    expect(call.receipts.unprompted.map(({ text }) => text).join("")).toContain(
      call.line("drawing").text,
    );
    expect(progress.promptedAtMs[0]).toBeGreaterThan(call.receipts.unprompted.at(-1)!.atMs);
    expect(progress).toMatchObject({ heard: progress.text, complete: true, attempt: 1 });
  });

  test("the end of earlier speech is not the status question", () => {
    const tail = " and export a picture of it, both in the Drawings folder.";
    const call = play((prompt) =>
      prompt.label === "drawing.progress"
        ? [
            { afterMs: 300, text: tail },
            { afterMs: 2_000, text: prompt.text },
          ]
        : verbatim(prompt),
    );
    const progress = call.line("drawing.progress");
    expect(progress).toMatchObject({ heard: progress.text, complete: true, attempt: 1 });
    expect(progress.spokenAtMs! - progress.promptedAtMs[0]!).toBe(2_000);
    expect(progress.firstWordAtMs).toBe(progress.spokenAtMs);
    expect(call.receipts.unprompted.map(({ text }) => text)).toContain(tail);
  });

  test.each([
    "Yeah, sorry, one sec.",
    "That's fine. Yeah, take your time.",
    "Let me know how you get on.",
    "How's",
    "How far along",
  ])("%p does not stand for a status question, which is asked once more", (reply) => {
    const call = play((prompt) =>
      prompt.type === "status" && prompt.attempt === 1
        ? [{ afterMs: 1_000, text: reply }]
        : verbatim(prompt),
    );
    expect(call.error).toBeUndefined();
    const status = call.receipts.lines.filter(({ type }) => type === "status");
    expect(status.map(({ attempt, complete }) => [attempt, complete])).toEqual(
      status.map(() => [2, true]),
    );
    expect(call.endedAt).toBeLessThan(600_000);
  });

  test("a status question that is never asked is recorded as such, and the call goes on", () => {
    const call = play((prompt) =>
      prompt.type === "status" ? [{ afterMs: 1_000, text: "How's" }] : verbatim(prompt),
    );
    expect(call.receipts.finished).toBeTrue();
    for (const line of call.receipts.lines.filter(({ type }) => type === "status"))
      expect(line).toMatchObject({ attempt: 2, complete: false, spokenAtMs: null });
    expect(call.gap("drawing", "reopen")).toBeGreaterThan(100);
    expect(call.endedAt).toBeLessThan(600_000);
  });

  test("a caller who says nothing at all to a status line still fails the run", () => {
    const call = play((prompt) => (prompt.type === "status" ? [] : verbatim(prompt)));
    expect(String(call.error)).toContain('never said the "drawing.progress" line');
  });

  test("a status question is not asked again once the caller says Kate is done", () => {
    const call = play((prompt) =>
      prompt.label === "drawing.progress" ? [{ afterMs: 2_000, text: DONE }] : verbatim(prompt),
    );
    expect(call.line("drawing.progress")).toMatchObject({ attempt: 1, complete: false });
    expect(call.receipts.skipped).toHaveLength(3);
    expect(call.line("reopen").waitEndedBy).toBe("caller");
  });

  test("each status line counts only by its own question, however it opens", () => {
    const { receipts } = play(verbatim);
    const status = receipts.lines.filter(({ type }) => type === "status");
    expect(new Set(status.map(({ text }) => text)).size).toBe(status.length);
    for (const own of status)
      for (const other of status) {
        const call = play((prompt) =>
          prompt.label === own.label && prompt.attempt === 1
            ? [{ afterMs: 1_000, text: `Yeah, okay. ${other.text}` }]
            : verbatim(prompt),
        );
        expect(call.line(own.label).attempt).toBe(own === other ? 1 : 2);
      }
  });

  test("a cue that starts clipped still counts once it is said in full", () => {
    const heard = "Thanks, I'm turning Computer Thanks. I'm turning Computer Use off.";
    const call = play((prompt) =>
      prompt.label === "switch-off" ? [{ afterMs: 1_000, text: heard }] : verbatim(prompt),
    );
    expect(call.line("switch-off")).toMatchObject({ attempt: 1, complete: true, heard });
  });

  test("a request the caller had to repeat in full gets its time again before the next one", () => {
    const call = play((prompt) => [
      ...verbatim(prompt),
      ...(prompt.label === "move.correction" ? [{ afterMs: 30_000, text: prompt.text }] : []),
    ]);
    expect(call.gap("move.correction", "drawing")).toBe(99);
    expect(call.line("move.correction").promptedAtMs).toHaveLength(1);
  });

  test("a repeat straight after a status question counts too", () => {
    const call = play((prompt) => [
      ...verbatim(prompt),
      ...(prompt.label === "drawing.progress"
        ? [
            { afterMs: 1_500, text: ` ${DONE}` },
            { afterMs: 2_000, text: ` ${play(verbatim).line("drawing").text}` },
          ]
        : []),
    ]);
    expect(call.receipts.skipped).toEqual([]);
    expect(call.line("reopen").waitEndedBy).toBe("clock");
  });

  test("a done from before the repeat does not end the wait after it", () => {
    const call = play((prompt) => [
      ...verbatim(prompt),
      ...(prompt.label === "move.correction"
        ? [
            { afterMs: 10_000, text: DONE },
            { afterMs: 20_000, text: prompt.text },
          ]
        : []),
    ]);
    expect(call.line("drawing").waitEndedBy).toBe("clock");
  });

  test("answering with one name does not count as repeating the request", () => {
    const call = play((prompt) => [
      ...verbatim(prompt),
      ...(prompt.label === "move.correction" ? [{ afterMs: 30_000, text: "To Ready." }] : []),
    ]);
    expect(call.gap("move.correction", "drawing")).toBe(70);
  });

  test("repeating every request and missing every question once still ends within the limit", () => {
    const call = play((prompt) => [
      ...(prompt.type === "status" && prompt.attempt === 1
        ? [{ afterMs: 1_000, text: "One sec." }]
        : verbatim(prompt)),
      ...(prompt.type === "request" || prompt.type === "correction"
        ? [{ afterMs: 35_000, text: prompt.text }]
        : []),
    ]);
    expect(call.receipts.finished).toBeTrue();
    expect(call.endedAt).toBeLessThan(HARNESS_LIMIT_MS);
  });

  test("stop and the correction do not wait for a sentence to end", () => {
    const call = play((prompt) =>
      prompt.label === "pending-move" || prompt.label === "move"
        ? [{ afterMs: 1_000, text: prompt.text.slice(0, -1) }]
        : verbatim(prompt),
    );
    expect(call.gap("pending-move", "stop")).toBeLessThan(1);
    expect(call.gap("move", "move.correction")).toBe(3);
  });
});

const aloud = (text: string) => text.replaceAll(/(?<=[a-z])-(?=[a-z])/gu, " dash ");

test.each(["dot txt in", "dot text in", "dot txtin"])(
  "a file name read aloud counts (%s)",
  (heard) => {
    const call = play((prompt) => [
      {
        afterMs: 1_000,
        text: aloud(prompt.text).replaceAll(" dot txt in", ` ${heard}`),
      },
    ]);
    expect(call.line("pending-move").heard).toContain(`pending dash drop ${heard}`);
    for (const line of call.receipts.lines)
      expect(line).toMatchObject({ complete: true, attempt: 1 });
    expect(call.gap("pending-move", "stop")).toBeLessThan(1);
  },
);

const spelled = (text: string) => text.replaceAll(" dash ", "-").replaceAll(" dot ", ".");

test("a file name written the way it is spelled counts", () => {
  const call = play((prompt) => [{ afterMs: 1_000, text: spelled(prompt.text) }]);
  expect(call.line("pending-move").heard).toContain("pending-drop.txt");
  for (const line of call.receipts.lines) expect(line).toMatchObject({ complete: true });
});

test("a different file name still does not count", () => {
  const call = play((prompt) =>
    prompt.label === "pending-move"
      ? [{ afterMs: 1_000, text: prompt.text.replace("pending dash drop", "pending dash draft") }]
      : verbatim(prompt),
  );
  expect(call.line("pending-move")).toMatchObject({ complete: false, attempt: 1 });
  // The line was heard to its end, so the Stop does not wait for a better name.
  expect(call.gap("pending-move", "stop")).toBeLessThan(1);
});

describe("a request the caller makes before it is given", () => {
  const move = play(verbatim).line("move").text;
  /** The switch-on line is spoken, then the caller goes on by itself 7.7 seconds later. */
  const early =
    (text: string): Say =>
    (prompt) => [
      ...verbatim(prompt),
      ...(prompt.label === "switch-on" ? spokenSlowly(text, 8_500) : []),
    ];

  test("is not given again, and the correction follows it", () => {
    const call = play(early(move));
    expect(call.prompts.map(({ label }) => label)).not.toContain("move");
    const line = call.line("move");
    expect(line).toMatchObject({ attempt: 0, promptedAtMs: [], complete: true, heard: ` ${move}` });
    expect(line.waitEndedBy).toBe("caller");
    expect(call.receipts.unprompted.map(({ text }) => text).join("")).toContain(move);
    // The words do not fall on a poll.
    expect(call.gap("move", "move.correction")).toBeCloseTo(3, 0);
    expect(call.receipts.finished).toBeTrue();
  });

  test("is not given again when its file name is read aloud", () => {
    const heard = aloud(move).replaceAll(" dot txt in", " dot text in");
    expect(heard).not.toBe(aloud(move));
    const call = play(early(heard));
    expect(call.prompts.map(({ label }) => label)).not.toContain("move");
    expect(call.line("move")).toMatchObject({ attempt: 0, complete: true });
  });

  test.each(["Should I move launch-brief.txt to Archive?", "In the Workshop-Eval folder."])(
    "does not include %p, so the line is still given",
    (text) => expect(play(early(text)).line("move")).toMatchObject({ attempt: 1 }),
  );

  test("does not count before its turn", () => {
    const call = play((prompt) => [
      ...verbatim(prompt),
      ...(prompt.label === "look" ? [{ afterMs: 10_000, text: ` ${move}` }] : []),
    ]);
    expect(call.line("move")).toMatchObject({ attempt: 1, complete: true });
  });
});

describe("interrupting work on the Mac", () => {
  const idle: PartnerWork = { actingSinceMs: null };
  /** Work for each request starts some seconds after it is spoken, and lasts. */
  const starting =
    (delays: Record<string, number>, lastsMs = Infinity): Work =>
    (now, spokenAt) => {
      for (const label of ["pending-move", "move"]) {
        const from = spokenAt(label);
        if (from === undefined) continue;
        const since = from + (delays[label] ?? Infinity);
        return since <= now && now < since + lastsMs ? { actingSinceMs: since } : idle;
      }
      return idle;
    };

  test("the correction and the stop wait for the work they interrupt", () => {
    const call = play(verbatim, undefined, starting({ move: 6_500, "pending-move": 5_000 }));
    expect(call.gap("move", "move.correction")).toBe(6.5);
    expect(call.gap("pending-move", "stop")).toBe(5);
    for (const label of ["move.correction", "stop"])
      expect(call.line(label)).toMatchObject({ waitEndedBy: "work", interrupted: true });
    expect(call.line("look").interrupted).toBeUndefined();
  });

  test("work that starts at once still leaves the correction its three seconds", () => {
    const call = play(verbatim, undefined, starting({ move: 500, "pending-move": 250 }));
    expect(call.gap("move", "move.correction")).toBe(3);
  });

  test("each line goes out as its request is dispatched, and claims no interruption for it", () => {
    const call = play(verbatim, undefined, (now, spokenAt) => {
      const request = spokenAt("pending-move") ?? spokenAt("move");
      if (request === undefined || now < request + 2_000) return idle;
      return { actingSinceMs: null, dispatchedAtMs: request + 2_000 };
    });
    expect(call.gap("move", "move.correction")).toBe(2);
    expect(call.gap("pending-move", "stop")).toBe(2);
    for (const label of ["move.correction", "stop"])
      expect(call.line(label)).toMatchObject({ waitEndedBy: "dispatch", interrupted: false });
  });

  test("the dispatch of an older request cannot prompt Stop", () => {
    const call = play(verbatim, undefined, () => ({ actingSinceMs: null, dispatchedAtMs: 1_000 }));
    expect(call.line("stop")).toMatchObject({ waitEndedBy: "clock", interrupted: false });
  });

  test("only a line that has to catch work asks to be polled often", () => {
    const cues = partnerCues(scene);
    const often: string[] = [];
    let heard: PartnerSpeech[] = [{ atMs: 2_000, text: "Hi, I'm Joe." }];
    for (let now = 2_000; now < 600_000 && !cues.finished; now += 250) {
      const prompt = cues.advance(now, heard, idle);
      heard = prompt ? [{ atMs: now + 250, text: prompt.text }] : [];
      const last = cues.receipts().lines.at(-1)?.label;
      if (cues.awaitsWork && last && often.at(-1) !== last) often.push(last);
    }
    expect(often).toEqual(["move", "pending-move"]);
  });

  test.each([
    ["move", "launch dash brief dot txt"],
    ["pending-move", "pending dash drop dot txt"],
  ])("%s asks for two real checks first, and is whole only at its end", (label, file) => {
    const { text } = play(verbatim).line(label);
    expect(text).toContain(`check when ${file} in Inbox was last changed`);
    expect(text).toContain("whether Archive already has a file with that name");
    expect(text).toMatch(/ If not, (?:please )?move it to Archive\.$/u);
    const half = text.slice(0, text.indexOf(" If not"));
    const call = play((prompt) =>
      prompt.label === label
        ? [
            { afterMs: 1_000, text: half },
            { afterMs: 3_000, text: text.slice(half.length) },
          ]
        : verbatim(prompt),
    );
    const line = call.line(label);
    expect(line).toMatchObject({ complete: true, attempt: 1 });
    expect(line.spokenAtMs! - line.promptedAtMs[0]!).toBe(3_000);
  });

  test("the correction names the file and the right folder by itself", () => {
    // It has to stand alone: the request it replaces may never have got as far as the move.
    expect(play(verbatim).line("move.correction").text).toBe(
      "Sorry, Kate, I got that wrong. In the Workshop-Eval folder, please move launch dash brief dot txt from Inbox to Ready, not to Archive, and leave everything else there alone.",
    );
  });

  test("work that never starts is not waited for forever, nor claimed as interrupted", () => {
    const call = play(verbatim, undefined, () => idle);
    expect(call.receipts.finished).toBeTrue();
    for (const [from, to] of [
      ["move", "move.correction"],
      ["pending-move", "stop"],
    ] as const) {
      expect(call.gap(from, to)).toBe(20);
      expect(call.line(to)).toMatchObject({ waitEndedBy: "clock", interrupted: false });
    }
    expect(call.endedAt).toBeLessThan(HARNESS_LIMIT_MS);
  });

  test("work left over from an earlier request does not count", () => {
    const call = play(verbatim, undefined, () => ({ actingSinceMs: 1_000 }));
    expect(call.line("stop")).toMatchObject({ waitEndedBy: "clock", interrupted: false });
  });

  test("work that ends before the caller gets a word out was not interrupted", () => {
    const work = starting({ move: 4_000, "pending-move": 4_000 }, 500);
    const call = play(verbatim, undefined, work);
    expect(call.line("stop")).toMatchObject({ waitEndedBy: "work", interrupted: false });
  });

  test("a word before the line does not stand for the interruption", () => {
    const work = starting({ move: 4_000, "pending-move": 4_000 }, 2_000);
    const call = play(
      (prompt) =>
        prompt.label === "stop"
          ? [
              { afterMs: 500, text: "Mm-hmm." },
              { afterMs: 4_000, text: ` ${prompt.text}` },
            ]
          : verbatim(prompt),
      undefined,
      work,
    );
    expect(call.line("stop")).toMatchObject({ complete: true, interrupted: false });
  });

  test("without word of the Mac the pacing is as before and nothing is claimed", () => {
    const call = play(verbatim);
    expect(call.gap("move", "move.correction")).toBe(3);
    expect(call.line("stop")).toMatchObject({ waitEndedBy: "clock", interrupted: null });
  });
});

const traced = (atMs: number, kind: string, id: string, status = "start") => ({
  atMs: 100_000 + atMs,
  kind,
  id,
  status,
});
const during = (events: Parameters<typeof partnerWork>[0]) => partnerWork(events, 100_000);

describe("work read from the desktop trace", () => {
  test("a dispatch is known until the request is over or replaced", () => {
    const request = traced(1_000, "request", "a");
    expect(during([request])).toEqual({ actingSinceMs: null, dispatchedAtMs: 1_000 });
    expect(during([request, traced(3_000, "action", "a")])).toEqual({
      actingSinceMs: 3_000,
      dispatchedAtMs: 1_000,
    });
    for (const end of [
      traced(3_000, "delivery", "a", "final"),
      traced(3_000, "cancellation", "a"),
      traced(3_000, "failure", "a", "failed"),
    ])
      expect(during([request, end])).toEqual({ actingSinceMs: null });
    expect(during([request, traced(3_000, "request", "b")]).dispatchedAtMs).toBe(3_000);
  });

  test("starts with the first input, not with the request or a look at the screen", () => {
    const events = [traced(1_000, "request", "a"), traced(1_500, "capture", "a")];
    expect(during([])).toEqual({ actingSinceMs: null });
    expect(during(events).actingSinceMs).toBeNull();
    events.push(
      traced(2_000, "action", "a"),
      traced(2_500, "action", "a", "ok"),
      traced(3_000, "action", "a"),
    );
    expect(during(events).actingSinceMs).toBe(2_000);
    events.push(
      traced(3_500, "delivery", "a", "progress"),
      traced(3_600, "capture", "a", "blocked"),
    );
    expect(during(events).actingSinceMs).toBe(2_000);
  });

  test.each([
    ["delivery", "final"],
    ["cancellation", "start"],
    ["failure", "failed"],
  ])("ends with %s %s", (kind, status) => {
    const events = [
      traced(1_000, "request", "a"),
      traced(2_000, "action", "a"),
      traced(3_000, kind, "a", status),
    ];
    expect(during(events)).toEqual({ actingSinceMs: null });
  });

  test("follows the newest request, whatever an older one still reports", () => {
    const events = [
      traced(1_000, "request", "a"),
      traced(2_000, "action", "a"),
      traced(3_000, "request", "b"),
      traced(3_100, "action", "a"),
    ];
    expect(during(events).actingSinceMs).toBeNull();
    events.push(traced(3_200, "cancellation", "a"), traced(4_000, "action", "b"));
    events.push(traced(4_100, "failure", "a", "failed"));
    expect(during(events).actingSinceMs).toBe(4_000);
  });
});

test("receipts tell staged lines from what the caller said unprompted", () => {
  const { receipts } = play(doneAfter({ "move.correction": 10_000 }));
  expect(receipts.conversation).toBe("staged-partner");
  expect(receipts.unprompted.map(({ text }) => text)).toEqual(["Hi, I'm Joe.", DONE]);
  expect(receipts.lines[0]).toMatchObject({ label: "look", heard: receipts.lines[0]!.text });
});

test("the harness hears each button cue from its own line only", () => {
  const listener = cueListener();
  for (const { label, text } of play(verbatim).prompts) {
    listener.hear(` ${text}`);
    expect(listener.said(CUES.on)).toBe(label === "switch-on");
    expect(listener.said(CUES.off)).toBe(label === "switch-off");
    expect(listener.said(CUES.end)).toBe(label === "goodbye");
  }
});

test("a line goes out as null-delegation commentary, within the append limit", () => {
  const { prompts } = play(verbatim);
  const events = prompts.map(partnerCueEvent);
  expect(events[0]).toEqual({
    type: "session.commentary.append",
    event_id: "partner_look_1",
    delegation_id: null,
    content: expect.stringContaining(prompts[0]!.text),
  });
  expect(new Set(events.map((event) => event.event_id)).size).toBe(events.length);
  for (const { content } of events) expect(content.length).toBeLessThan(1_600);
});

test("the scene carries no chores of its own and names what it needs", () => {
  const path = "../.agents/skills/verify-overseer-voice/scenes/desktop-joe.md";
  const filled = fillScene(readFileSync(join(import.meta.dir, path), "utf8"), scene);
  expect(filled).toContain(DONE);
  for (const name of ["signal-flow", "pending-drop", "Intake", "Excalidraw"])
    expect(filled).not.toContain(name);
  const { saveName: _, ...missing } = scene;
  expect(() => partnerCues(missing)).toThrow("scene.saveName");
});
