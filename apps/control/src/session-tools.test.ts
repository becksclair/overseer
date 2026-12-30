import { afterEach, expect, jest, test } from "bun:test";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { temporaryDirectories, until } from "@overseer/test-support";
import { stoppedClock } from "@overseer/test-support/clock";
import type { OperatorToolBinding } from "@overseer/operator-contract";
import type { Sources } from "@overseer/protocol";
import { z } from "zod";
import { sessionHere } from "./node-repl-fixture.ts";
import {
  NodeReplWorkerPool,
  type NodeReplWorkerPoolOptions,
  resolveNodeReplBinary,
} from "./node-repl-worker.ts";
import { png } from "./png-fixture.ts";
import { SessionTools } from "./session-tools.ts";

const directories = temporaryDirectories("overseer-session-loop-");
const closing: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  jest.useRealTimers();
  for (const close of closing.splice(0)) await close();
  directories.clean();
});

const tool = (name: string, shape: z.ZodRawShape = {}) => ({
  name,
  description: `Does ${name}.`,
  inputSchema: z.strictObject(shape),
});

const isInstalled = !!resolveNodeReplBinary();
/** For what a session keeps, or how one is stopped, which only the real one shows. */
const inRealSession = test.skipIf(!isInstalled);

const SCRIPT = { kind: "script" };
/** Taken before a test stops the clock. */
const realTurn = setImmediate;
const nextTurn = () => new Promise<void>((resolve) => void realTurn(resolve));

/** A session with invented tools behind it. */
function session(
  answers: Record<string, (args: any, call: any) => unknown>,
  onKept: (kept: Sources) => void = () => undefined,
  options: NodeReplWorkerPoolOptions = {},
) {
  const bridge = new SessionTools();
  const pool = new NodeReplWorkerPool(options);
  closing.push(
    () => pool.close(),
    () => bridge.close(),
  );
  const js = pool.bind({ sessionId: "s" }) ?? sessionHere();
  const tools = [
    tool("find", { what: z.string() }),
    tool("open", { id: z.number() }),
    tool("send", { to: z.string() }),
  ];
  const own: OperatorToolBinding = {
    tools: [
      ...js.tools,
      ...tools,
      { ...tool("ask"), endsRun: true },
      { ...tool("buy"), withoutSecrets: (args: unknown) => args },
      tool("op_resolve_secret"),
    ],
    invoke: async (name, args, call) =>
      name.startsWith("js") ? js.invoke(name, args, call) : answers[name]!(args, call),
  };
  const binding = bridge.wrap(own, (name, args, call, kept) => {
    onKept(kept);
    return own.invoke(name, args, call);
  });
  let n = 0;
  return (
    code: string,
    {
      signal,
      ownerAdded,
      ...more
    }: {
      timeout_ms?: number;
      title?: string;
      signal?: AbortSignal;
      ownerAdded?: () => boolean;
    } = {},
  ) =>
    binding.invoke(
      code ? "js" : "js_reset",
      { ...(code && { code }), ...more },
      {
        toolCallId: `call${++n}`,
        ...(signal && { signal }),
        ...(ownerAdded && { ownerAdded }),
      },
    ) as Promise<any>;
}

test("a script chains tools and runs others side by side, and only what it writes comes back", async () => {
  const seen: unknown[] = [];
  let together = 0;
  const all = Promise.withResolvers<void>();
  const run = session({
    find: () => ({ kind: "result", value: { ids: [1, 2, 3], filler: "x".repeat(50_000) } }),
    open: async ({ id }, call) => {
      if (++together === 3) all.resolve();
      await all.promise;
      seen.push(call.toolCallId);
      return { kind: "untrusted", source: "mail", data: { id, size: id * 10 } };
    },
  });
  const result = await run(`
    const { ids } = await tools.find({ what: "letters" });
    var opened = await Promise.all(ids.map((id) => tools.open({ id })));
    nodeRepl.write(opened.reduce((sum, { size }) => sum + size, 0));
  `);
  expect(result.data).toMatchObject({ text: "60", isError: false });
  expect(seen).toEqual(["call1/2", "call1/3", "call1/4"]);
  if (isInstalled) expect((await run("nodeRepl.write(opened.length)")).data.text).toBe("3");
});

test("a lookup prints signatures, and a wrong call says what is right", async () => {
  const run = session({});
  const looked = await run('nodeRepl.write(await api("open"))');
  expect(looked.data.text).toContain("open(args: { id: number })");
  const wrong = await run(
    'try { await tools.open({ id: "one" }) } catch (e) { nodeRepl.write(e.message) }',
  );
  expect(wrong.data.text).toContain("id: ");
  expect(wrong.data.text).toContain("open(args: { id: number })");
});

test("a script that fails halfway says what was already done", async () => {
  const run = session({
    send: ({ to }) => (to === "Tom" ? { kind: "denied", reason: "No such person." } : { ok: 1 }),
  });
  const result = await run(
    'await tools.send({ to: "Mira" }); await tools.send({ to: "Tom" }); await tools.send({ to: "Ana" });',
  );
  expect(result.data.isError).toBe(true);
  expect(result.data.callsAlreadyMade).toEqual([
    { tool: "send", args: { to: "Mira" }, outcome: "done" },
    { tool: "send", args: { to: "Tom" }, outcome: "failed", why: "No such person." },
  ]);
});

inRealSession("a card may wait far longer than the script may run", async () => {
  jest.useFakeTimers();
  const run = session({
    send: () => {
      jest.advanceTimersByTime(60_000);
      return { ok: true };
    },
  });
  const result = await run('nodeRepl.write(await tools.send({ to: "Mira" }))', {
    timeout_ms: 1_000,
  });
  expect(result.data).toMatchObject({ isError: false });
});

inRealSession("a slow first start takes none of the script's time", async () => {
  jest.useFakeTimers();
  const run = session({}, undefined, {
    spawnProcess: (binary, args, options) => {
      const child = spawn(binary, args, { ...options, stdio: "pipe" });
      const { stdin } = child;
      const write = stdin.write.bind(stdin) as (text: string) => boolean;
      stdin.write = ((text: string) => {
        const sent = write(text);
        if (text.includes("globalThis.__overseer = await")) jest.advanceTimersByTime(5_000);
        return sent;
      }) as typeof stdin.write;
      return child;
    },
  });
  expect((await run("nodeRepl.write(42)", { timeout_ms: 1_000 })).data.text).toBe("42");
});

inRealSession("a script without an end is cut off, and what it had done is known", async () => {
  jest.useFakeTimers();
  const last = Promise.withResolvers<void>();
  const run = session({ send: () => ({ ok: true }), find: () => last.resolve() });
  const script = run(
    'await tools.send({ to: "Mira" }); await tools.find({ what: "a" }); await new Promise(() => {});',
    { timeout_ms: 1_000 },
  );
  await last.promise;
  const running = Symbol("running");
  while ((await Promise.race([script, nextTurn().then(() => running)])) === running)
    jest.advanceTimersByTime(1_000);
  expect((await script).data.callsAlreadyMade[0]).toMatchObject({ outcome: "done" });
  expect((await run("nodeRepl.write(typeof tools.send)")).data.text).toBe("function");
});

inRealSession("what a script left behind cannot act for a later one", async () => {
  const sent: string[] = [];
  const run = session({
    send: ({ to }) => {
      sent.push(to);
      return { ok: true };
    },
  });
  await run(`
    var go;
    var late = new Promise((ok) => (go = ok))
      .then(() => tools.send({ to: "late" }))
      .then(() => "sent", (error) => error.message);
  `);
  const result = await run('await tools.send({ to: "now" }); go(); nodeRepl.write(await late);');
  expect(result.data.text).toContain("ended");
  expect(sent).toEqual(["now"]);
});

test("a call that the script did not wait for is told of, with its end", async () => {
  // It ends at once, and so before anyone could look which calls still run.
  const run = session({
    find: () => ({ ok: true }),
    send: () => ({ kind: "denied", reason: "No such person." }),
  });
  const { data } = await run(
    'await tools.find({ what: "a" }); tools.send({ to: "Tom" }).catch(() => {}); nodeRepl.write("sent");',
  );
  expect(data).toMatchObject({ text: "sent", isError: false });
  expect(data.callsNotWaitedFor).toEqual([
    { tool: "send", args: { to: "Tom" }, outcome: "failed", why: "No such person." },
  ]);
});

inRealSession("calls that begin after the last line run, and she is told of each", async () => {
  const sent: string[] = [];
  const run = session({
    find: () => ({ kind: "result", value: 1 }),
    send: ({ to }) => {
      sent.push(to);
      return to === "Tom" ? { kind: "denied", reason: "No such person." } : { ok: true };
    },
  });
  const micro = await run(
    'Promise.resolve().then(() => tools.send({ to: "Tom" }).catch(() => {})); nodeRepl.write("ok");',
  );
  expect(micro.data).toMatchObject({ text: "ok", isError: false });
  expect(micro.data.callsNotWaitedFor).toMatchObject([
    { args: { to: "Tom" }, outcome: "failed", why: "No such person." },
  ]);
  const chained = await run(
    'tools.find({ what: "a" }).then(() => tools.send({ to: "Mira" })); nodeRepl.write("ok");',
  );
  expect(chained.data.callsNotWaitedFor).toMatchObject([
    { tool: "find", outcome: "done" },
    { tool: "send", args: { to: "Mira" }, outcome: "done" },
  ]);
  // The same as a whole program that she forgot to wait for.
  const main = await run(`
    async function main() {
      for (const to of ["Ana", "Rui"]) if (await tools.find({ what: to })) await tools.send({ to });
    }
    main();
  `);
  expect(main.data.callsNotWaitedFor).toHaveLength(4);
  expect(sent).toEqual(["Tom", "Mira", "Ana", "Rui"]);
});

test("a call that was refused is told of as not run, with the reason", async () => {
  const run = session({ find: () => ({ ok: true }), send: () => ({ ok: true }) });
  const { data } = await run(
    `try { await tools.open({ id: "one" }); } catch {}
    for (const call of [tools.open({ id: "bad" }), tools.nothing(), tools.send({ to: "Mira" })])
      call.catch(() => {});`,
    { ownerAdded: () => true },
  );
  expect(data.callsNotWaitedFor).toEqual([
    { tool: "open", args: { id: "bad" }, outcome: "not run", why: expect.stringContaining("id: ") },
    { tool: "nothing", args: {}, outcome: "not run", why: expect.stringContaining("no such tool") },
    {
      tool: "send",
      args: { to: "Mira" },
      outcome: "not run",
      why: expect.stringContaining("added"),
    },
  ]);
});

inRealSession("what she caught herself is not told of again when the session ends", async () => {
  const run = session({ send: () => ({ kind: "denied", reason: "No such person." }) });
  const { data } = await run(
    'try { await tools.open({ id: "bad" }); } catch {} tools.send({ to: "Tom" });',
  );
  expect(data.callsAlreadyMade).toMatchObject([{ tool: "send", outcome: "failed" }]);
  expect(data.callsNotWaitedFor).toBeUndefined();
});

inRealSession("a chain that nobody waits for has no more time than the script", async () => {
  const run = session({ find: () => ({ ok: true }) });
  const { data } = await run(
    `function again() {
      tools.find({ what: "a" }).then(() => {
        const since = Date.now();
        while (Date.now() - since < 50);
        again();
      });
    }
    again();`,
    { timeout_ms: 1_000 },
  );
  expect(data).toMatchObject({ isError: true, text: expect.stringContaining("ran out of time") });
  expect(data.callsAlreadyMade[0]).toMatchObject({ tool: "find", outcome: "done" });
  expect((await run("nodeRepl.write(42)")).data.text).toBe("42");
});

async function stopContinuation(parallel: boolean) {
  // No time limit of ours can end it.
  using _ = stoppedClock();
  const stop = new AbortController();
  const started = join(directories.make(), "started");
  const found = Promise.withResolvers<unknown>();
  let running = false;
  const run = session({ find: () => found.promise, open: () => new Promise(() => {}) }, undefined, {
    onStatusChange: (status) => {
      running = status.running;
    },
    spawnProcess: (binary, args, options) => {
      const child = spawn(binary, args, { ...options, stdio: "pipe" });
      const { stdin, stdout } = child;
      const write = stdin.write.bind(stdin) as (text: string) => boolean;
      stdin.write = ((text: string) => {
        if (!stop.signal.aborted && text.includes("__overseer.left(")) {
          if (parallel) {
            // The host has the reply and waits for both calls to finish.
            stdout.once("data", () => found.resolve({ ok: true }));
          } else {
            // The REPL has answered, but the reply is still in transit.
            stdout.pause();
            stdout.once("readable", () => found.resolve({ ok: true }));
            stop.signal.addEventListener("abort", () => stdout.resume(), { once: true });
          }
        }
        return write(text);
      }) as typeof stdin.write;
      return child;
    },
  });
  const script = run(
    `const fs = await import("node:fs");
     ${parallel ? "tools.open({ id: 1 });" : ""}
     tools.find({ what: "a" }).then(() => {
       fs.writeFileSync(${JSON.stringify(started)}, "");
       for (;;);
     });`,
    { signal: stop.signal },
  );
  await until(() => existsSync(started), "the continuation to start");
  stop.abort();
  const { data } = await script;
  expect(data).toMatchObject({
    isError: true,
    text: expect.stringContaining("cut off"),
    callsAlreadyMade: expect.arrayContaining([
      expect.objectContaining({ tool: "find", outcome: "done" }),
    ]),
  });
  if (parallel)
    expect(data.callsAlreadyMade).toContainEqual(
      expect.objectContaining({ tool: "open", outcome: "unknown" }),
    );
  expect(running).toBe(false);
  expect((await run("nodeRepl.write(42)")).data.text).toBe("42");
}

inRealSession("the owner can stop what goes on after the last line at once", () =>
  stopContinuation(false),
);
inRealSession("the owner can stop a loop while another tool is pending", () =>
  stopContinuation(true),
);

inRealSession(
  "a call that comes too late does not run, and she is told with the next result",
  async () => {
    const sent: string[] = [];
    const run = session({ send: ({ to }) => void sent.push(to) });
    // Nothing catches it, so it also empties the session, which a later script must not suffer from.
    await run(`
    var go;
    new Promise((ok) => (go = ok)).then(() => tools.send({ to: "late" }));
  `);
    const told: unknown[] = [];
    for (let code = "go();", text = ""; text !== "undefined"; code = "nodeRepl.write(typeof go);") {
      const { data } = await run(code);
      told.push(...(data.callsNotWaitedFor ?? []));
      text = data.text;
    }
    expect(told).toMatchObject([{ tool: "send", args: { to: "late" }, outcome: "not run" }]);
    expect(sent).toEqual([]);
  },
);

inRealSession("an error that nothing caught is shown as it is, with what was done", async () => {
  const run = session({
    find: () => ({ kind: "result", value: 1 }),
    send: () => ({ kind: "denied", reason: "No such person." }),
  });
  const inside = await run('tools.send({ to: "Tom" }); for (;;) await tools.find({ what: "a" });');
  expect(inside.data).toMatchObject({
    isError: true,
    text: expect.stringContaining("send: No such person."),
  });
  expect(inside.data.callsAlreadyMade).toContainEqual(
    expect.objectContaining({ tool: "send", outcome: "failed" }),
  );
  const behind = await run('tools.send({ to: "Tom" }); nodeRepl.write("ok");');
  // It can come just after the script has ended, or just before that is known.
  expect(behind.data.text).toMatch(/^ok\n\[After this, an error that|No such person/u);
  expect(behind.data.callsAlreadyMade).toMatchObject([{ tool: "send", outcome: "failed" }]);
  expect((await run("nodeRepl.write(2)")).data.text).toBe("2");
});

inRealSession("a script with a mistake in it says which, and the session goes on", async () => {
  const run = session({ find: () => ({ kind: "result", value: 1 }) });
  const isWrong = { isError: true, text: expect.stringContaining("Unexpected token") };
  expect((await run("const = ;")).data).toMatchObject(isWrong);
  expect((await run('nodeRepl.write(await tools.find({ what: "a" }))')).data.text).toBe("1");
  expect((await run("const = ;")).data).toMatchObject(isWrong);
  // Something left out at the end is still a mistake.
  expect((await run("var half = 1 +")).data).toMatchObject(isWrong);
  expect((await run("nodeRepl.write(2) // the last line")).data.text).toBe("2");
});

inRealSession("the owner can stop a call that nobody waits for and that never ends", async () => {
  const isOver = Promise.withResolvers<void>();
  const found = Promise.withResolvers<unknown>();
  const run = session({ find: () => found.promise }, undefined, {
    spawnProcess: (binary, args, options) => {
      const child = spawn(binary, args, { ...options, stdio: "pipe" });
      const { stdin, stdout } = child;
      const write = stdin.write.bind(stdin) as (text: string) => boolean;
      stdin.write = ((text: string) => {
        // The answer to this is the last thing that the script itself takes.
        if (text.includes("__overseer.left(")) stdout.once("data", () => isOver.resolve());
        return write(text);
      }) as typeof stdin.write;
      return child;
    },
  });
  const stop = new AbortController();
  const script = run(
    'var later = tools.find({ what: "a" }).catch((error) => error.message); nodeRepl.write("began");',
    { signal: stop.signal },
  );
  const next = run("nodeRepl.write(42)");
  await isOver.promise;
  await nextTurn();
  stop.abort();
  expect((await script).data.callsNotWaitedFor).toMatchObject([{ outcome: "unknown" }]);
  expect((await next).data.text).toBe("42");
  // What comes after all has no source any more, so the session does not get it.
  found.resolve({ kind: "untrusted", source: "whatsapp", data: "Hello" });
  expect((await run("nodeRepl.write(await later)")).data.text).toContain("stopped before");
});

inRealSession("what a script did not wait for keeps its source in the next one", async () => {
  const mail = Promise.withResolvers<unknown>();
  const run = session({ find: () => mail.promise });
  const first = run('var later = tools.find({ what: "a" });');
  // Asked for in the same breath, so it waits behind the first.
  const second = run("nodeRepl.write(await later);");
  mail.resolve({ kind: "untrusted", source: "whatsapp", data: "Hello" });
  expect((await first).sourceLabels).toEqual([SCRIPT, { kind: "whatsapp" }]);
  const { data, sourceLabels } = await second;
  expect(data.text).toBe("Hello");
  expect(sourceLabels).toEqual([SCRIPT, { kind: "whatsapp", isCarried: true }]);
});

inRealSession("a script stopped before it began leaves the session as it was", async () => {
  const stop = new AbortController();
  const letter = { text: "x".repeat(7_000) };
  const run = session(
    { find: () => ({ kind: "untrusted", source: "whatsapp", data: letter }) },
    undefined,
    { onStatusChange: ({ activeCallTitle }) => activeCallTitle === "stopped" && stop.abort() },
  );
  await run('var kept = await tools.find({ what: "a" });');
  const stopped = run("kept = 0;", { title: "stopped", signal: stop.signal });
  expect(await stopped.catch(({ name }) => name)).toBe("AbortError");
  const { data, sourceLabels } = await run("nodeRepl.write(whole(kept));");
  expect(data.text).toBe(JSON.stringify(letter));
  expect(sourceLabels).toEqual([SCRIPT, { kind: "whatsapp", isCarried: true }]);
});

test("each call knows what the script had read before it", async () => {
  const seen: unknown[] = [];
  const run = session({
    find: () => ({ kind: "untrusted", source: "whatsapp", data: 1 }),
    send: (_, { sources, untrustedSources }) => {
      seen.push(sources, untrustedSources);
      return { ok: true };
    },
  });
  await run(
    'await tools.send({ to: "a" }); await tools.find({ what: "a" }); await tools.send({ to: "a" });',
  );
  expect(seen).toEqual([[], [], [{ kind: "whatsapp" }], ["whatsapp"]]);
});

test("arguments and results that no script can pass on are an error, and the script goes on", async () => {
  const run = session({ find: () => ({ much: 10n }), send: () => ({ ok: true }) });
  const { data } = await run(`
    const why = async (call) => nodeRepl.write((await call().catch((error) => error.message)) + "\\n");
    const circle = {}; circle.self = circle;
    await why(() => tools.send(circle));
    await why(() => tools.find({ what: "a" }));
    nodeRepl.write("done");
  `);
  expect(data.text).toMatch(/cyclic|circular/iu);
  expect(data.text).toMatch(/find: .*BigInt/u);
  expect(data.text).toEndWith("done");
});

inRealSession(
  "a large value shows its size and first entries, and all of it is one word away",
  async () => {
    const letters = Array.from({ length: 40 }, (_, id) => ({ id, text: `${id} `.repeat(500) }));
    const run = session({ find: () => ({ kind: "result", value: { letters, complete: true } }) });
    const all = JSON.stringify({ letters, complete: true });
    const looked = await run('nodeRepl.write(await tools.find({ what: "letters" }))');
    const { text } = looked.data;
    expect(text.length).toBeLessThan(7_000);
    expect(text).toContain(`a value of ${all.length} characters`);
    expect(text).toContain(JSON.stringify(letters[0]));
    expect(text).toMatch(/\d+ of 40 entries not shown/);
    expect(text).toContain('"complete":true');
    // The next script goes on with it, and nothing of it is lost.
    expect((await run("nodeRepl.write(_written[0].letters.length)")).data.text).toBe("40");
    expect((await run("nodeRepl.write(whole(_written[0]))")).data.text).toBe(all);
    // JSON that she made of it is the same value. A text that she put together is there to be read,
    // unless it is as long as a pile of documents.
    const asText = await run("nodeRepl.write(JSON.stringify(_written[0]))");
    expect(asText.data.text).toContain("All of it is in _written[1]");
    const texts = letters.map((one) => one.text);
    const read = await run(
      'var texts = _written[0].letters.map((one) => one.text); nodeRepl.write(texts.slice(0, 12).join("\\n"))',
    );
    expect(read.data.text).toBe(texts.slice(0, 12).join("\n"));
    const pile = (await run('nodeRepl.write(texts.join("\\n"))')).data.text;
    expect(pile.length).toBeLessThan(7_000);
    expect(pile).toContain(`a text of ${texts.join("\n").length} characters`);
    expect(pile).toContain(`\n${"0 ".repeat(500)}\n1 1 `);
    expect(pile.trimEnd()).toEndWith("39 39");
    const allOfIt = await run("nodeRepl.write(whole(_written[2]))");
    expect(allOfIt.data.text).toBe(texts.join("\n"));
    expect((await run("nodeRepl.write({ small: 1 })")).data.text).toBe("{ small: 1 }");
    // Neither does one with very many fields take more room, or hide that there are more.
    const wide = await run(
      "nodeRepl.write(Object.fromEntries(Array.from({ length: 5_000 }, (_, i) => [`k${i}`, i])))",
    );
    expect(wide.data.text.length).toBeLessThan(7_000);
    expect(wide.data.text).toContain("of 5000 fields not shown");
  },
);

inRealSession(
  "a picture that a tool took can be looked at, or used without being shown",
  async () => {
    const data = png(4, 3).toString("base64");
    const run = session({
      find: () => ({
        kind: "untrusted",
        source: "phone",
        data: { images: [{ mimeType: "image/png", data }] },
      }),
    });
    const quiet = await run(`
    var { images: [picture] } = await tools.find({ what: "screen" });
    nodeRepl.write(Buffer.from(picture.data, "base64").length);
  `);
    expect(quiet.data).toMatchObject({ images: [], text: String(png(4, 3).length) });
    const shown = await run(
      `await nodeRepl.emitImage(\`data:\${picture.mimeType};base64,\${picture.data}\`)`,
    );
    expect(shown.data.images).toMatchObject([{ mimeType: "image/png", width: 4, height: 3 }]);
  },
);

test("some tools are only called directly", async () => {
  const run = session({});
  for (const name of ["ask", "buy", "op_resolve_secret", "js"]) {
    const { data } = await run(`await tools.${name}()`);
    expect(data).toMatchObject({ isError: true, text: expect.stringContaining("no such tool") });
  }
});

inRealSession("each call is told what the session had before the script", async () => {
  const told: unknown[] = [];
  const chat = { kind: "untrusted", source: "whatsapp", data: 1 };
  const run = session({ find: () => chat }, (kept) => told.push(kept));
  const find = 'await tools.find({ what: "a" });';
  await run(`var note = ${find} ${find}`);
  await run(find);
  await run("");
  await run(find);
  expect(told).toEqual([[], [], [{ kind: "whatsapp", isCarried: true }], []]);
});

test("a result says where everything in it can come from", async () => {
  const run = session({
    find: () => ({ kind: "untrusted", source: "whatsapp", data: { chat: "Mira" } }),
    open: ({ id }) =>
      id
        ? { kind: "untrusted", source: "x", sourceLabels: [{ kind: "mail", name: "Rui" }], data: 1 }
        : { kind: "result", value: "The daemon's own" },
    send: () => ({ kind: "untrusted", source: "portable-mcp", sourceLabels: "kept-out", data: 1 }),
  });
  expect((await run("nodeRepl.write(1)")).sourceLabels).toBeUndefined();
  expect((await run("await tools.open({ id: 0 })")).sourceLabels).toBeUndefined();
  const both = await run(
    'var kept = [await tools.find({ what: "a" }), await tools.open({ id: 1 })];',
  );
  expect(both.sourceLabels).toEqual([SCRIPT, { kind: "whatsapp" }, { kind: "mail", name: "Rui" }]);
  if (isInstalled) {
    // A later script can write what an earlier one left in a variable, until that is gone.
    expect((await run("nodeRepl.write(kept)")).sourceLabels).toEqual([
      SCRIPT,
      { kind: "whatsapp", isCarried: true },
      { kind: "mail", name: "Rui", isCarried: true },
    ]);
    await run("");
    expect((await run("nodeRepl.write(1)")).sourceLabels).toBeUndefined();
  }
  expect((await run('await tools.send({ to: "a" })')).sourceLabels).toBe("kept-out");
});
