import { afterEach, expect, test } from "bun:test";
import type { OperatorToolBinding } from "@overseer/operator-contract";
import type { Sources } from "@overseer/protocol";
import { z } from "zod";
import { sessionHere } from "./node-repl-fixture.ts";
import { NodeReplWorkerPool, resolveNodeReplBinary } from "./node-repl-worker.ts";
import { png } from "./png-fixture.ts";
import { SessionTools } from "./session-tools.ts";

const closing: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of closing.splice(0)) await close();
});

const tool = (name: string, shape: z.ZodRawShape = {}) => ({
  name,
  description: `Does ${name}.`,
  inputSchema: z.strictObject(shape),
});

const isInstalled = !!resolveNodeReplBinary();
/** For what a session keeps, or how one is stopped, which only the real one shows. */
const inRealSession = test.skipIf(!isInstalled);

/** A session with invented tools behind it. */
function session(
  answers: Record<string, (args: any, call: any) => unknown>,
  onKept: (kept: Sources) => void = () => undefined,
) {
  const bridge = new SessionTools();
  const pool = new NodeReplWorkerPool();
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
  return (code: string, more: { timeout_ms?: number; signal?: AbortSignal } = {}) =>
    binding.invoke(
      code ? "js" : "js_reset",
      { ...(code && { code }), ...(more.timeout_ms && { timeout_ms: more.timeout_ms }) },
      { toolCallId: `call${++n}`, ...(more.signal && { signal: more.signal }) },
    ) as Promise<any>;
}

test("a script chains tools and runs others side by side, and only what it writes comes back", async () => {
  const seen: unknown[] = [];
  let together = 0;
  let most = 0;
  const run = session({
    find: () => ({ kind: "result", value: { ids: [1, 2, 3], filler: "x".repeat(50_000) } }),
    open: async ({ id }, call) => {
      most = Math.max(most, ++together);
      await Bun.sleep(20);
      together--;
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
  expect(most).toBe(3);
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
    { tool: "send", args: { to: "Tom" }, outcome: "failed" },
  ]);
});

inRealSession("a card may wait far longer than the script may run", async () => {
  const run = session({ send: () => Bun.sleep(1_800).then(() => ({ ok: true })) });
  const result = await run('nodeRepl.write(await tools.send({ to: "Mira" }))', {
    timeout_ms: 1_000,
  });
  expect(result.data).toMatchObject({ isError: false });
});

inRealSession("a script without an end is cut off, and what it had done is known", async () => {
  const run = session({ send: () => ({ ok: true }) });
  const result = await run('await tools.send({ to: "Mira" }); await new Promise(() => {});', {
    timeout_ms: 1_000,
  });
  expect(result.data.callsAlreadyMade).toMatchObject([{ outcome: "done" }]);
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
  await run(
    'var late = new Promise((ok) => setTimeout(() => tools.send({ to: "late" }).then(ok, (e) => ok(e.message)), 50));',
  );
  const result = await run('await tools.send({ to: "now" }); nodeRepl.write(await late);');
  expect(result.data.text).toContain("ended");
  expect(sent).toEqual(["now"]);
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

const SCRIPT = { kind: "script" };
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
