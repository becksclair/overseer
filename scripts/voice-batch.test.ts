import { expect, test } from "bun:test";
import { parseCalls, placeBatch } from "./voice-batch.ts";

const calls: [string, string[]][] = ["a", "b", "c", "d", "e", "f"].map((label) => [label, []]);

test("nothing else is dialled when the first call never works", async () => {
  const placed: string[] = [];
  const results = await placeBatch(calls, (label) => {
    placed.push(label);
    return { works: Promise.resolve(false), done: Promise.resolve(false) };
  });
  expect(placed).toEqual(["a"]);
  expect([...results.values()]).toEqual([false, ...Array(5).fill(undefined)]);
});

test("the others start as soon as the first call works, four at a time", async () => {
  const works = Promise.withResolvers<boolean>();
  const ends = new Map<string, (good: boolean) => void>();
  const running = placeBatch(calls, (label) => {
    const done = Promise.withResolvers<boolean>();
    ends.set(label, done.resolve);
    return { works: works.promise, done: done.promise };
  });
  await Bun.sleep(1);
  expect([...ends.keys()]).toEqual(["a"]);
  works.resolve(true);
  await Bun.sleep(1);
  expect([...ends.keys()]).toEqual(["a", "b", "c", "d"]);
  ends.get("b")!(false);
  await Bun.sleep(1);
  expect([...ends.keys()]).toEqual(["a", "b", "c", "d", "e"]);
  ends.get("a")!(true);
  await Bun.sleep(1);
  for (const end of ends.values()) end(true);
  const results = await running;
  expect(results.get("b")).toBe(false);
  expect([...results.values()].filter(Boolean)).toHaveLength(5);
});

test("a file of calls names each one and gives its options", () => {
  expect(parseCalls({ joe: ["--partner", "scene.md"] })).toEqual([
    ["joe", ["--partner", "scene.md"]],
  ]);
  for (const bad of [{}, [], { "a/b": [] }, { joe: "--partner" }, { joe: [1] }])
    expect(() => parseCalls(bad)).toThrow("The file is");
});
