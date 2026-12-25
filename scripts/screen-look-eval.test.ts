import { expect, test } from "bun:test";
import { asRequest } from "./screen-look-eval.ts";
import { MAC_TURNS, SCREEN_TURNS, SOURCE_TURNS } from "./screen-look-set.ts";

test("the set asks for a look about as often as not, in both halves", () => {
  for (const group of ["tuning", "held"] as const) {
    const turns = SCREEN_TURNS.filter((turn) => turn.group === group);
    const looks = turns.filter(({ look }) => look).length;
    expect(looks / turns.length).toBeGreaterThan(0.4);
    expect(looks / turns.length).toBeLessThan(0.6);
    const onMac = MAC_TURNS.filter((turn) => turn.group === group);
    expect(onMac.filter(({ action }) => action).length).toBeGreaterThanOrEqual(10);
    expect(onMac.every(({ look, action }) => look !== !!action)).toBe(true);
  }
  const heard = [...SCREEN_TURNS, ...MAC_TURNS].map(({ before, said }) =>
    JSON.stringify([before, said]),
  );
  expect(new Set(heard).size).toBe(heard.length);
});

test("the turns beside a camera are about each source in both halves", () => {
  for (const group of ["tuning", "held"] as const) {
    const turns = SOURCE_TURNS.filter((turn) => turn.group === group);
    for (const at of ["phone", "camera", "neither", "open"] as const)
      expect(turns.filter((turn) => turn.at === at).length).toBeGreaterThanOrEqual(2);
    // The offer was made during what was said, and before her last words.
    for (const { before, since } of turns) {
      expect(since).toBeGreaterThanOrEqual(1);
      expect(since).toBeLessThanOrEqual(before.length + 1);
    }
  }
});

test("a turn is judged with the assistant's words right before it", () => {
  for (const turn of [...SCREEN_TURNS, ...MAC_TURNS]) {
    const { dialogue } = asRequest(turn, {});
    expect(dialogue.at(-1)).toEqual({ role: "user", text: turn.said });
    expect(dialogue.at(-2)).toEqual({ role: "assistant", text: turn.before.at(-1)! });
    expect(dialogue.every(({ role }, index) => role !== dialogue[index + 1]?.role)).toBe(true);
  }
});
