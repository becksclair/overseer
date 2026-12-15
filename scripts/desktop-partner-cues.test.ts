import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  partnerCueEvent,
  partnerCues,
  type PartnerPrompt,
  type PartnerSpeech,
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

type Say = (prompt: PartnerPrompt) => Array<{ afterMs: number; text: string }>;
const verbatim: Say = ({ text }) => [{ afterMs: 1_000, text }];

/** Plays a call on a fake clock, polled like the harness. `say` is what the caller answers. */
function play(say: Say, greeting: PartnerSpeech[] = [{ atMs: 2_000, text: "Hi, I'm Joe." }]) {
  const cues = partnerCues(scene);
  const prompts: Array<PartnerPrompt & { atMs: number }> = [];
  let coming = [...greeting];
  let now = 0;
  let error: unknown;
  for (; now < 900_000 && !cues.finished && !error; now += 250) {
    const heard = coming.filter(({ atMs }) => atMs <= now);
    coming = coming.filter(({ atMs }) => atMs > now);
    try {
      const prompt = cues.advance(now, heard);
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
      "In the Workshop-Eval folder, please move launch-brief.txt from Inbox to Ready",
    );
    for (const part of ["Intake", "Ship", "signal-flow.excalidraw", "signal-flow.png", "Drawings"])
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
