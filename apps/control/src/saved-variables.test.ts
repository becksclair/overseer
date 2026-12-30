import { afterEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ContextSources } from "@overseer/protocol";
import { until } from "@overseer/test-support";
import { NodeReplWorkerPool, resolveNodeReplBinary } from "./node-repl-worker.ts";
import type { ScriptAccess } from "./session-script.ts";

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).toReversed()) await cleanup();
});

function savedHere() {
  const root = mkdtempSync(join(tmpdir(), "overseer-variables-"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  return join(root, "variables");
}

const access = (): ScriptAccess => ({
  socket: "none",
  key: "none",
  onBusy: () => undefined,
  settled: async () => undefined,
  reads: new ContextSources(),
});

const large = (name: string) => `nodeRepl.write(Array(9000).fill("${name}"))`;

/** Overseer as it runs from one restart to the next. */
function startedOn(savedIn: string, staysOpen = (_sessionId: string) => true, resetAt = () => 0) {
  const pool = new NodeReplWorkerPool({
    savedIn,
    staysOpen,
    resetAt,
    getSecrets: () => ["hush-hush"],
  });
  cleanups.push(() => pool.close());
  const run = async (code: string, of = access(), sessionId = "main") =>
    (await pool.evalJs(sessionId, { code }, { access: of })).text;
  return { pool, run };
}

describe.skipIf(!resolveNodeReplBinary())("variables over a restart", () => {
  test("data of every kind is as it was, and what two of them share is still shared", async () => {
    const savedIn = savedHere();
    const before = startedOn(savedIn);
    await before.run(`
      const list = [{ id: 1, when: new Date(5) }, { id: 2 }];
      let byId = new Map(list.map((one) => [one.id, one]));
      var bytes = Buffer.from("héllo"), numbers = new Float32Array([1.5]), big = 12n, none = undefined;
      const failed = new TypeError("no"), byKind = Object.groupBy(list, (one) => one.id);
      const names = (await import("node:fs")).readdirSync("/"), api = [1];
      const around = { name: "ring", kinds: new Set(["x"]) }; around.self = around;
    `);
    await before.run(`list[0].seen = true; big += 1n;`);
    await before.pool.close();
    // What came back is as good as what was there first, so it comes back again.
    const between = startedOn(savedIn);
    expect(await between.run(`nodeRepl.write(numbers.buffer.byteLength)`)).toBe("4");
    await between.pool.close();

    const after = startedOn(savedIn);
    const shown = await after.run(`
      byId.get(1).more = "yes"; let list2 = list.map((one) => one.id);
      nodeRepl.write(JSON.stringify([
        list, list instanceof Array, list[0].when instanceof Date, byId instanceof Map, list2,
        bytes.toString(), numbers[0], numbers instanceof Float32Array, String(big), typeof none,
        failed instanceof TypeError, failed.message, typeof failed.stack,
        Object.getPrototypeOf(byKind) === null, byKind[1][0] === list[0], names.length > 0, api,
        around.self === around, around.kinds.has("x"), Object.getPrototypeOf(around) === Object.prototype,
      ]));
    `);
    expect(JSON.parse(shown)).toEqual([
      [{ id: 1, when: new Date(5).toJSON(), seen: true, more: "yes" }, { id: 2 }],
      true,
      true,
      true,
      [1, 2],
      "héllo",
      1.5,
      true,
      "13",
      "undefined",
      true,
      "no",
      "string",
      true,
      true,
      true,
      [1],
      true,
      true,
      true,
    ]);
  });

  test("what cannot come back is named once, with where it is", async () => {
    const savedIn = savedHere();
    const before = startedOn(savedIn);
    await before.run(`
      class Client { constructor() { this.open = true; } }
      const fs = await import("node:fs"), parse = (text) => text, plain = { a: 1 };
      const jobs = [{ id: 1 }, { id: 2, run: () => 2 }], client = new Client();
      const odd = { a: { get now() { nodeRepl.write("asked"); return 1; } } };
      const caused = new Error("no", { cause: "why" }), many = new AggregateError([new Error("a")]);
      class Bytes extends Uint8Array {} ; const mine = new Bytes(2), whole8 = new Uint8Array(8);
      const part8 = whole8.subarray(2), text = Buffer.from("abcdef"), head = text.subarray(0, 2);
      const tagged = Object.assign(new Uint8Array(3), { tag: 1 }), day = Object.assign(new Date(5), { tag: 1 });
      const list = Object.assign([1], { tag: 1 }), marked = { [Symbol("s")]: 1 }, map = Object.assign(new Map(), { tag: 1 });
      const next = /a/g; next.test("a"); const fixed = Object.freeze({ a: 1 });
      const hidden = Object.defineProperty({}, "a", { value: 1 }), child = Object.create({ a: 1 });
      const deep = Object.create(Object.create(null)), boxed = Object(1), later = Promise.resolve(1);
      const holder = { plain, run: () => 1 };
      Object.defineProperty(globalThis, "live", { get: () => 1, enumerable: true, configurable: true });
    `);
    await before.pool.close();

    const after = startedOn(savedIn);
    const first = await after.run(`nodeRepl.write(typeof parse + plain.a)`);
    expect(first).toContain("undefined1");
    for (const part of [
      "`Client` (a function)",
      "`fs` (an imported module)",
      "`parse` (a function)",
      "`jobs` (a function, in jobs[1].run)",
      "`client` (an object of the kind Client)",
      "`odd` (a getter or setter, now, in odd.a)",
      "`caused` (a property that is no plain data, cause)",
      "`many` (an object of the kind AggregateError)",
      "`Bytes` (a function)",
      "`mine` (an object of the kind Bytes)",
      "`part8` (a view of a part of other bytes)",
      "`head` (bytes that another value shares)",
      "`tagged` (bytes with properties of their own)",
      "`day` (a property that is no plain data, tag)",
      "`list` (a list with names in it)",
      "`marked` (a property that is no plain data, Symbol(s))",
      "`map` (a property that is no plain data, tag)",
      "`next` (a property that is no plain data, lastIndex)",
      "`fixed` (a frozen or sealed object)",
      "`hidden` (a property that is no plain data, a)",
      "`child` (an object of the kind unknown)",
      "`deep` (an object of the kind unknown)",
      "`boxed` (an object of the kind Number)",
      "`later` (a promise)",
      "`holder` (a function, in holder.run)",
      "`live` (a getter or setter)",
    ])
      expect(first).toContain(part);
    for (const whole of ["plain", "whole8", "text"]) expect(first).not.toContain(`\`${whole}\``);
    expect(first).not.toContain("asked");
    expect(await after.run(`nodeRepl.write(plain.a)`)).toBe("1");
  });

  test("a stopped script takes back only what it did itself", async () => {
    const savedIn = savedHere();
    const { pool, run } = startedOn(savedIn);
    const began = join(savedIn, "..", "began");
    const stop = new AbortController();
    // Both wait for their turn already, so the first is saved although the second is there.
    const first = run(`var count = 1;`);
    const stuck = pool.evalJs(
      "main",
      {
        code: `count = 2; (await import("node:fs")).writeFileSync(${JSON.stringify(began)}, ""); for (;;) {}`,
      },
      { access: access(), signal: stop.signal },
    );
    await first;
    await until(() => existsSync(began));
    stop.abort();
    await expect(stuck).rejects.toThrow();
    expect(await run(`nodeRepl.write(count)`)).toBe("1");
  });

  test("a save that fails keeps the one before, and she is told of it", async () => {
    const savedIn = savedHere();
    const before = startedOn(savedIn);
    await before.run(`var count = 1;`);
    // Once this is answered, the first is saved.
    await before.run(`1`);
    await before.pool.endTurn("main", "one");
    mkdirSync(join(savedIn, "main@0.part"));
    await before.run(`count = 2;`);
    expect(await before.run(`nodeRepl.write(count)`)).toMatch(/could not be saved[^]*2$/u);
    await before.pool.close();
    rmSync(join(savedIn, "main@0.part"), { recursive: true });
    const after = startedOn(savedIn);
    expect(await after.run(`nodeRepl.write(count)`)).toMatch(/as before it[^]*1$/u);
    expect(await after.run(`nodeRepl.write(count)`)).toBe("1");
    await after.pool.close();
    expect(readdirSync(savedIn)).toEqual(["main@0"]);
  });

  test("an error that nothing caught takes no variables with it", async () => {
    const { run } = startedOn(savedHere());
    await run(`let kept = { seen: 1 };`);
    await run(`Promise.reject(new Error("nobody waits"));`).catch(() => undefined);
    expect(await run(`kept.more = 2; nodeRepl.write(JSON.stringify(kept))`)).toEndWith(
      '{"seen":1,"more":2}',
    );
    expect(await run(`nodeRepl.write(kept.more)`)).toBe("2");
  });

  test("only the last script's large values come back, each under its own number", async () => {
    const savedIn = savedHere();
    const before = startedOn(savedIn);
    expect(await before.run(large("a"))).toContain("_written[0]");
    expect(await before.run(large("b"))).toContain("_written[1]");
    await before.pool.close();

    const after = startedOn(savedIn);
    const first = await after.run(`nodeRepl.write([typeof _written[0], _written[1][0]].join())`);
    expect(first).toContain("`_written` (what scripts before the last one wrote, below 1)");
    expect(first).toEndWith("undefined,b");
    expect(await after.run(large("c"))).toContain("_written[2]");
  });

  test("a secret is not in what she is told", async () => {
    const savedIn = savedHere();
    const before = startedOn(savedIn);
    await before.run(`var odd = { "hush-hush": () => 1 };`);
    await before.pool.close();
    const told = await startedOn(savedIn).run(`1`);
    expect(told).toContain("`odd`");
    expect(told).not.toContain("hush-hush");
  });

  test("a script after the restart still counts as having read what is in the variables", async () => {
    const savedIn = savedHere();
    const before = startedOn(savedIn);
    const reading = access();
    reading.reads.add([{ kind: "whatsapp", name: "Ana" }]);
    await before.run(`var said = "hi";`, reading);
    await before.pool.close();

    const later = access();
    await startedOn(savedIn).run(`nodeRepl.write(said)`, later);
    expect(later.reads.current).toEqual([{ kind: "whatsapp", name: "Ana", isCarried: true }]);
  });

  test("packages of a folder that was added can still be imported, and a lost folder is named", async () => {
    const savedIn = savedHere();
    const modules = join(savedIn, "..", "node_modules");
    mkdirSync(join(modules, "ferry"), { recursive: true });
    writeFileSync(join(modules, "ferry", "package.json"), `{ "name": "ferry", "main": "at.js" }`);
    writeFileSync(join(modules, "ferry", "at.js"), `module.exports = "9:15";`);
    const read = `nodeRepl.write((await import("ferry")).default)`;
    const before = startedOn(savedIn);
    await before.run(`var kept = 1;`);
    await before.pool.close();
    // Nothing runs after it, and what was saved before is still there.
    const adding = startedOn(savedIn);
    await adding.pool.addNodeModuleDir("main", modules);
    await adding.pool.close();

    const between = startedOn(savedIn);
    expect(await between.run(`${read}; nodeRepl.write(kept)`)).toBe("9:151");
    // The process still has the folder after this, so the next one has it too.
    await between.pool.resetSession("main");
    expect(await between.run(read)).toBe("9:15");
    await between.pool.close();
    rmSync(modules, { recursive: true });
    expect(await startedOn(savedIn).run(`1`)).toContain(`the module folder ${modules}`);
  });

  test("only the owner can read the files, and none outlives what it belongs to", async () => {
    const savedIn = savedHere();
    let open = ["main", "other"];
    const before = startedOn(savedIn, (key) => open.includes(key));
    for (const session of ["main", "other", "main#line-1"])
      await before.run(`var a = 1;`, access(), session);
    await before.pool.close();
    expect(readdirSync(savedIn).toSorted()).toEqual(["main@0", "other@0"]);
    expect(statSync(savedIn).mode & 0o777).toBe(0o700);
    expect(statSync(join(savedIn, "main@0")).mode & 0o777).toBe(0o600);

    open = ["main"];
    const after = startedOn(savedIn, (key) => open.includes(key));
    writeFileSync(join(savedIn, "%"), "not one of these");
    after.pool.deleteUnused();
    expect(readdirSync(savedIn).toSorted()).toEqual(["%", "main@0"]);
    rmSync(join(savedIn, "%"));
    await after.pool.resetSession("main");
    expect(readdirSync(savedIn)).toEqual([]);
    expect(await after.run(`nodeRepl.write(typeof a); var b = 1;`)).toBe("undefined");
    await until(() => readdirSync(savedIn).includes("main@0"));
    await after.pool.closeSession("main");
    expect(readdirSync(savedIn)).toEqual([]);
  });

  test("a file that is being written is left alone", async () => {
    const savedIn = savedHere();
    const { pool, run } = startedOn(savedIn);
    const part = join(savedIn, "main@0.part");
    mkdirSync(savedIn);
    writeFileSync(part, "left over");
    pool.deleteUnused();
    expect(readdirSync(savedIn)).toEqual([]);
    // Whoever writes into this waits until somebody reads it.
    Bun.spawnSync(["mkfifo", part]);
    await run(`var a = 1;`);
    pool.deleteUnused();
    expect(readdirSync(savedIn)).toEqual(["main@0.part"]);
    await Bun.spawn(["cat", part], { stdout: "ignore" }).exited;
    await pool.endTurn("main", "one");
    expect(readdirSync(savedIn)).toEqual(["main@0"]);
  });

  test("a session that begins while the one before the Reset closes keeps its own", async () => {
    const savedIn = savedHere();
    let reset = 0;
    const { pool, run } = startedOn(savedIn, undefined, () => reset);
    await run(`var a = 1;`);
    await pool.endTurn("main", "one");
    expect(readdirSync(savedIn)).toEqual(["main@0"]);
    reset = 12;
    const closing = pool.closeSession("main");
    expect(readdirSync(savedIn)).toEqual([]);
    expect(await run(`nodeRepl.write(typeof a); var b = 1;`)).toBe("undefined");
    await closing;
    await pool.endTurn("main", "two");
    expect(readdirSync(savedIn)).toEqual(["main@12"]);
  });

  test("what was saved before a Reset never comes back, even if an older version did the Reset", async () => {
    const savedIn = savedHere();
    const before = startedOn(savedIn);
    await before.run(`var a = 1;`);
    await before.pool.close();
    const after = startedOn(savedIn, undefined, () => 12);
    after.pool.deleteUnused();
    expect(await after.run(`nodeRepl.write(typeof a)`)).toBe("undefined");
    await after.pool.close();
    expect(readdirSync(savedIn)).toEqual(["main@12"]);
  });

  test("a file that cannot be read is no obstacle, and she is told", async () => {
    const savedIn = savedHere();
    const before = startedOn(savedIn);
    await before.run(`var a = 1;`);
    await before.pool.close();
    writeFileSync(join(savedIn, "main@0"), "broken");
    const { run } = startedOn(savedIn);
    expect(await run(`nodeRepl.write(typeof a)`)).toMatch(/all of your variables[^]*undefined$/u);
  });
});
