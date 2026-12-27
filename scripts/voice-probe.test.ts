import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { misread } from "../packages/provider-openai/src/code-ear.ts";
import { sameWords, spelled } from "./performed-lines.ts";
import { codeSet } from "./spoken-code-set.ts";
import {
  digest,
  parseSpec,
  persistently,
  wordingOf,
  worthGoingOn,
  type Reading,
} from "./voice-probe.ts";

test("a seed always gives the same codes, and another one gives others", () => {
  expect(codeSet("en", 7)).toEqual(codeSet("en", 7));
  expect(codeSet("en", 8)).not.toEqual(codeSet("en", 7));
  for (const locale of ["en", "es-ES"] as const)
    for (let seed = 0; seed < 200; seed += 1) {
      const { lines, brief } = codeSet(locale, seed);
      const codes = lines.flatMap(({ says }) => says ?? []);
      expect(codes).toHaveLength(15);
      for (const code of codes.slice(0, 10)) expect(brief).toContain(code);
      // What is dictated must be the code it is checked against.
      for (const { text, code } of lines)
        if (code) expect(misread(spelled(code), text)).toEqual([]);
    }
});

test("every wrong digit of a drawn code is noticed", () => {
  for (const { says } of codeSet("en", 3).lines) {
    if (!says) continue;
    const at = says.search(/\d/u);
    const other = says.slice(0, at) + String((Number(says[at]) + 1) % 10) + says.slice(at + 1);
    expect(misread(spelled(says), spelled(says))).toEqual([]);
    expect(misread(spelled(says), spelled(other))).not.toEqual([]);
  }
});

test("a performed line may write its numbers as figures but not lose or add words", () => {
  const line = "Now the order number: seven seven six, nine five. Read that back?";
  expect(sameWords(line, "Now the order number, 776-95. Read that back?")).toBe(true);
  expect(sameWords(line, "776-95.")).toBe(false);
  expect(
    sameWords(
      "Got it. And the fridge?",
      "Got it. And the fridge? Is there anything else that I can do for you?",
    ),
  ).toBe(false);
});

const readings = (wrong: number, of: number) =>
  Array.from({ length: of }, (_, index) => ({ wrong: index < wrong }) as Reading);

test("the others are not opened after a bad first session", () => {
  expect(worthGoingOn(readings(1, 15))).toBe(true);
  expect(worthGoingOn(readings(5, 15))).toBe(false);
  expect(worthGoingOn([])).toBe(true);
});

test("wording is told apart by persona and does not change with the clock", () => {
  const before = wordingOf("kate-public", new Date("2026-12-27T02:02:59.999Z"));
  expect(wordingOf("kate-public", new Date("2026-12-27T02:03:00Z"))).toBe(before);
  expect(wordingOf("kate-public")).toBe(before);
  expect(wordingOf("marta-public")).not.toBe(before);
});

test("a spec needs a persona, a brief and lines", () => {
  const spec = {
    persona: "kate-public",
    brief: "Call.",
    lines: [{ text: "Hello?", says: "12345" }],
  };
  expect(parseSpec(spec)).toEqual(spec as never);
  for (const bad of [
    null,
    { ...spec, persona: "kate" },
    { ...spec, brief: "" },
    { ...spec, lines: [] },
    { ...spec, lines: [{ text: "" }] },
    { ...spec, lines: [{ text: "a", says: 1 }] },
  ])
    expect(() => parseSpec(bad)).toThrow("A probe");
});

test("a code whose digits cannot be checked is refused", () => {
  const spec = { persona: "kate-public", brief: "Call." };
  for (const code of ["12", "B7", "AB12"])
    for (const field of ["says", "code"])
      expect(() => parseSpec({ ...spec, lines: [{ text: "Hello?", [field]: code }] })).toThrow(
        "cannot check",
      );
});

test("a busy recogniser is asked again, but not for ever", async () => {
  let asked = 0;
  const busyFor = (times: number) => () =>
    (asked += 1) > times ? Promise.resolve("heard") : Promise.reject(new Error("HTTP 429"));
  expect(await persistently(busyFor(2), 1)).toBe("heard");
  asked = 0;
  await expect(persistently(busyFor(9), 1)).rejects.toThrow("HTTP 429");
  expect(asked).toBe(4);
});

test("codes that came out wrong before still fail when they are not paid for again", async () => {
  const home = await mkdtemp(join(tmpdir(), "voice-probe-"));
  try {
    const run = async (...counts: number[]) => {
      const rows = counts.map((wrong) => ({
        wording: wordingOf("kate-public"),
        spec: digest(codeSet("en", 7_000)),
        codes: 15,
        wrong,
        evidence: "before",
      }));
      await Bun.write(
        join(home, ".overseer/voice-probes.jsonl"),
        rows.map((row) => `${JSON.stringify(row)}\n`).join(""),
      );
      const child = Bun.spawn(["bun", join(import.meta.dir, "voice-probe.ts"), "--seed", "7"], {
        env: {
          ...process.env,
          HOME: home,
          OPENAI_API_KEY: "test",
          // Without one, `no-key.ts` takes the invented key from the script.
          OVERSEER_VOICE_PURPOSE: "this test, with an invented key",
        },
        stdout: "pipe",
      });
      expect(await new Response(child.stdout).text()).toContain(" codes before, kept in ");
      return child.exited;
    };
    expect(await run(2)).toBe(1);
    expect(await run(0, 4)).toBe(1);
    expect(await run(0)).toBe(0);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});
