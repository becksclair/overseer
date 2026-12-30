import { expect, test } from "bun:test";
import buffer from "node:buffer";
import { inspect } from "node:util";
import { sessionWriter } from "./session-script.ts";

const inspectAll = (value: unknown) => {
  const usual = buffer.INSPECT_MAX_BYTES;
  buffer.INSPECT_MAX_BYTES = Infinity;
  try {
    return inspect(value, { depth: Infinity, maxArrayLength: Infinity, maxStringLength: Infinity });
  } finally {
    buffer.INSPECT_MAX_BYTES = usual;
  }
};
const { Whole, writer } = sessionWriter(6_000, 20_000, inspect, inspectAll);

/** What a script that writes this value shows. */
function shown(value: unknown) {
  const texts: string[] = [];
  const written: unknown[] = [];
  const write = (one: unknown) => void texts.push(typeof one === "string" ? one : inspect(one));
  writer({ write }, written)(value);
  return { text: texts.join(""), written };
}
/** The look alone, without the line that says what it is. */
const look = (value: unknown) => {
  const { text, written } = shown(value);
  expect(text).toStartWith("[A look at a ");
  expect(written).toEqual([value]);
  expect(text.length).toBeLessThan(8_000);
  return text.slice(text.indexOf("\n") + 1).trimEnd();
};
const whole = (value: unknown) => shown(new Whole(value)).text;

const fields = (count: number, size: number) =>
  Object.fromEntries(Array.from({ length: count }, (_, i) => [`k${i}`, "x".repeat(size)]));

const long = (count: number, name: number, size: number) =>
  Object.fromEntries(
    Array.from({ length: count }, (_, i) => [`${i}`.padEnd(name, "k"), "Y".repeat(size)]),
  );

test("an object with many fields shows as many as there is room for", () => {
  const few = JSON.parse(look(fields(200, 60)));
  expect(Object.keys(few).length).toBeGreaterThan(80);
  const count = 200 - (Object.keys(few).length - 1);
  expect(few["…"]).toBe(`${count} of 200 fields not shown`);
});

test("bytes say what they are and how many there are", () => {
  expect(look(Buffer.alloc(5_000, 7))).toMatch(/^<Buffer 07 07.* 4950 more bytes>$/);
  expect(look(new Uint8Array(5_000))).toMatch(/^Uint8Array\(5000\) \[[^]*4900 more items/);
  expect(look({ name: "photo", bytes: Buffer.alloc(5_000, 7) })).toContain("4950 more bytes");
  expect(whole(Buffer.alloc(100, 7))).toBe(`<Buffer${" 07".repeat(100)}>`);
});

test("an error keeps its message, and a map its entries", () => {
  const error = Object.assign(new Error("secret boom"), { big: "x".repeat(7_000) });
  expect(look(error)).toContain("Error: secret boom");
  expect(look({ ok: false, error })).toContain("Error: secret boom");
  expect(whole(error)).toContain("x".repeat(7_000));
  const map = new Map(Array.from({ length: 2_000 }, (_, i) => [`key${i}`, i]));
  expect(look(map)).toStartWith("Map(2000) {\n  'key0' => 0,");
  expect(whole(map)).toContain("'key1999' => 1999");
});

test("what JSON would lose or cannot hold is there", () => {
  const circle: Record<string, unknown> = { name: "ring", text: "x".repeat(7_000) };
  circle["self"] = circle;
  expect(whole(circle)).toContain("[Circular *1]");
  expect(look(circle)).toContain("ring");
  expect(whole({ gone: undefined, much: 10n, none: Number.NaN })).toBe(
    "{ gone: undefined, much: 10n, none: NaN }",
  );
  expect(whole(undefined)).toBe("undefined");
  expect(whole({ when: new Date(5) })).toBe('{"when":"1970-01-01T00:00:00.005Z"}');
});

test("a list that contains itself, and one that is nested very deeply, can be looked at", () => {
  const ring: unknown[] = [];
  ring.push(ring, "x".repeat(7_000));
  expect(look(ring)).toStartWith('["[Circular]",');
  let deep: unknown = "x".repeat(7_000);
  for (let i = 0; i < 20_000; i++) deep = i % 2 ? [deep] : { deep };
  look(deep);
});

test("long names of fields leave no more room than there is", () => {
  expect(look(long(200, 50, 2_000)).length).toBeLessThan(7_000);
  expect(look(long(1, 50, 20_000)).match(/Y/g)!.length).toBeLessThan(6_000);
  expect(look(long(2, 9_000, 10))).toBe('{"…":"2 of 2 fields not shown"}');
});

test("small values deep inside stay as they are", () => {
  let deep: unknown = { none: null, long: 123_456_789_012_345, text: "x".repeat(9_000) };
  for (let i = 0; i < 12; i++) deep = [deep, null];
  const text = look(deep);
  expect(text).not.toContain("{}");
  expect(
    look({ a: Array.from({ length: 50 }, () => [null, 123_456_789_012_345, "y".repeat(400)]) }),
  ).toContain("[null,123456789012345,");
});

test("each count of what is left out is right", () => {
  const lines = look({ text: "\n".repeat(4_500) });
  const [, left] = /\[… (-?\d+) characters not shown …\]/.exec(lines)!;
  expect(JSON.parse(lines).text.match(/\n/g).length + Number(left)).toBe(4_500);

  expect(look(["a".repeat(7_000)])).not.toContain("entries not shown");
  expect(look(["a".repeat(7_000), "ok"])).not.toContain("entries not shown");
  const none = look(Array(10_000).fill(undefined));
  const [, missing] = /\[… (\d+) of 10000 entries not shown …\]/.exec(none)!;
  expect(none.match(/undefined/g)!.length + Number(missing)).toBe(10_000);
});

test("no character is cut in half", () => {
  const text = look("🦊".repeat(15_000));
  expect(text).not.toMatch(/\p{Surrogate}/u);
});
