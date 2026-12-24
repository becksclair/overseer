import { expect, test } from "bun:test";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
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

test("a stopped batch hangs up its calls and waits for them", async () => {
  const folder = await mkdtemp(join(tmpdir(), "voice-batch-"));
  try {
    const call = join(folder, "call.ts");
    await Bun.write(
      call,
      `const end = async () => {
        await Bun.sleep(100);
        await Bun.write(${JSON.stringify(folder)} + "/" + process.argv[2] + ".ended", "");
        process.exit(1);
      };
      process.once("SIGTERM", end);
      await Bun.write(${JSON.stringify(folder)} + "/" + process.argv[2] + ".started", "");
      console.log("Both sides are talking");
      setTimeout(() => {}, 60_000);`,
    );
    const batch = Bun.spawn(
      [
        "bun",
        "-e",
        `import { runBatch } from ${JSON.stringify(join(import.meta.dir, "voice-batch.ts"))};
        await runBatch(["a", "b", "c", "d", "e"].map((name) => [name, [name]]),
          (options) => ["bun", ${JSON.stringify(call)}, ...options], ${JSON.stringify(folder)});`,
      ],
      { stdout: "ignore" },
    );
    const files = async (kind: string) =>
      (await readdir(folder)).filter((name) => name.endsWith(kind)).toSorted();
    while ((await files(".started")).length < 4) await Bun.sleep(20);
    batch.kill("SIGHUP");
    await Bun.sleep(30);
    batch.kill("SIGINT");
    await batch.exited;
    expect(await files(".ended")).toEqual(["a.ended", "b.ended", "c.ended", "d.ended"]);
    expect(await files(".started")).toHaveLength(4);
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
}, 20_000);
