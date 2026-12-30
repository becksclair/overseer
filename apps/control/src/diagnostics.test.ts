import { afterEach, expect, spyOn, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GIVE_UP_MS, until } from "@overseer/test-support";
import { FIREWORKS_PROVIDER } from "@overseer/brain-operator";
import { OwnersManager } from "@overseer/brain-operator/testing/owners-manager";
import {
  FIREWORKS_BRAIN_MODEL,
  type OperatorToolBinding,
  desktopObservation,
} from "@overseer/operator-contract";
import { CAMERA_LOG_HEADER } from "./camera-sessions.ts";
import { diagnosticsOn, note } from "./diagnostic-note.ts";
import { FIELD_CHARS, sanitize } from "./diagnostic-sanitize.ts";
import { noteBrain, notedJudgeFetch } from "./diagnostic-sources.ts";
import { withToolDiagnostics } from "./diagnostic-tools.ts";
import { type DiagnosticLog, openDiagnostics } from "./diagnostics.ts";

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).toReversed()) await cleanup();
  expect(diagnosticsOn()).toBe(false);
});

function dataFolder() {
  const root = mkdtempSync(join(tmpdir(), "overseer-diagnostics-"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

type Options = Partial<Parameters<typeof openDiagnostics>[0]>;
function openLog(root: string, options: Options = {}): DiagnosticLog {
  const log = openDiagnostics({
    ledgerPath: join(root, "overseer.sqlite"),
    environment: {},
    macApp: true,
    version: "9.9.9",
    ...options,
  })!;
  cleanups.push(() => log.close());
  return log;
}

type LogEvent = { type: string; args?: unknown; result?: unknown; count?: number };
const files = (root: string) => readdirSync(join(root, "diagnostics")).toSorted();
const raw = (root: string) =>
  files(root)
    .map((name) => readFileSync(join(root, "diagnostics", name), "utf8"))
    .join("");
async function written(root: string, log: DiagnosticLog) {
  await log.flushed();
  return raw(root)
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as LogEvent);
}
const only = (events: LogEvent[], type: string) => events.filter((event) => event.type === type);

const task = { sessionId: "voice", commandId: "command", taskId: "task" };
/** A binding that answers every call the same way. */
const binding = (answer: () => unknown): OperatorToolBinding => ({
  tools: [],
  invoke: async () => answer(),
});
const result = (data: unknown) => desktopObservation({ data, isCurrent: () => true });
const call = { toolCallId: "step" };

test("the error behind a generic provider failure is kept", async () => {
  const root = dataFolder();
  const log = openLog(root);
  const keyFile = join(root, "key");
  writeFileSync(keyFile, "fw_synthetic\n", { mode: 0o600 });
  const server = Bun.serve({
    port: 0,
    fetch: () => Response.json({ error: { message: "model is overloaded" } }, { status: 429 }),
  });
  cleanups.push(() => server.stop(true));
  const brain = new OwnersManager({
    systemPrompt: "Fixture",
    fireworksKeyFile: keyFile,
    fireworksTestBaseUrl: `http://127.0.0.1:${server.port}/v1`,
    onDiagnostic: noteBrain,
  });
  cleanups.push(() => brain.close());
  const operator = await brain.create("voice", 1, {
    instanceId: FIREWORKS_PROVIDER,
    model: FIREWORKS_BRAIN_MODEL,
    options: [{ id: "reasoningEffort", value: "high" }],
  });
  const stream = await operator.events(AbortSignal.timeout(GIVE_UP_MS));
  await operator.dispatch({ kind: "prompt", commandId: "command", text: "Hello" });
  for await (const event of stream) if (event.kind === "failed") break;
  const events = await written(root, log);
  expect(only(events, "model.response")[0]).toMatchObject({ status: 429, task: "command" });
  expect(only(events, "model.end")[0]).toMatchObject({
    stopReason: "error",
    errorMessage: expect.stringContaining("429"),
  });
  expect(only(events, "brain.run_end")[0]).toMatchObject({ outcome: "failed" });
});

test("only the owner can read the folder and its files", async () => {
  const root = dataFolder();
  mkdirSync(join(root, "diagnostics"), { mode: 0o755 });
  const log = openLog(root);
  await log.flushed();
  expect(statSync(join(root, "diagnostics")).mode & 0o777).toBe(0o700);
  expect(files(root)).toEqual([expect.stringMatching(/^diagnostics-\d{8}T\d{6}Z-\d+-0\.jsonl$/u)]);
  expect(statSync(join(root, "diagnostics", files(root)[0]!)).mode & 0o777).toBe(0o600);
});

test("a link in place of the folder is never followed", async () => {
  const root = dataFolder();
  const elsewhere = dataFolder();
  const old = join(elsewhere, "diagnostics-20200101T000000Z-1-0.jsonl");
  writeFileSync(old, "kept\n");
  utimesSync(old, 1, 1);
  symlinkSync(elsewhere, join(root, "diagnostics"));
  const reports: string[] = [];
  const log = openLog(root, { report: (message) => reports.push(message) });
  await log.flushed();
  expect(readdirSync(elsewhere)).toEqual(["diagnostics-20200101T000000Z-1-0.jsonl"]);
  expect(reports).toEqual(["The local diagnostics log could not be written (EUNSAFE)"]);
});

test("expired and surplus files go oldest first, and nothing else is touched", async () => {
  const root = dataFolder();
  const folder = join(root, "diagnostics");
  mkdirSync(folder, { mode: 0o700 });
  const day = 24 * 60 * 60_000;
  const put = (name: string, daysOld: number, size = 10) => {
    writeFileSync(join(folder, name), "x".repeat(size));
    const at = (Date.now() - daysOld * day) / 1000;
    utimesSync(join(folder, name), at, at);
  };
  put("diagnostics-20260101T000000Z-1-0.jsonl", 15);
  put("diagnostics-20260102T000000Z-1-0.jsonl", 5, 400);
  put("diagnostics-20260103T000000Z-1-0.jsonl", 4, 400);
  put("diagnostics-20260104T000000Z-1-0.jsonl", 3, 400);
  const others = ["notes.txt", "diagnostics.jsonl", "diagnostics-20260101T000000Z-1-0.jsonl.bak"];
  for (const name of others) put(name, 100, 5000);
  mkdirSync(join(folder, "diagnostics-20260105T000000Z-1-0.jsonl"));

  const log = openLog(root, { limits: { totalBytes: 1300, fileBytes: 400 } });
  await log.flushed();
  expect(files(root)).toEqual(expect.arrayContaining(others));
  expect(files(root)).not.toContain("diagnostics-20260101T000000Z-1-0.jsonl");
  expect(files(root)).not.toContain("diagnostics-20260102T000000Z-1-0.jsonl");
  expect(files(root)).toContain("diagnostics-20260103T000000Z-1-0.jsonl");
  expect(files(root)).toContain("diagnostics-20260105T000000Z-1-0.jsonl");
});

test("a full file, a new day and a removed file each start another one", async () => {
  const root = dataFolder();
  let now = Date.UTC(2026, 0, 1, 23, 59);
  const log = openLog(root, { now: () => now, limits: { fileBytes: 2000 } });
  await log.flushed();
  expect(files(root)).toHaveLength(1);
  note("big", { text: "word ".repeat(400) });
  await log.flushed();
  expect(files(root)).toHaveLength(2);
  now += 2 * 60_000;
  note("tomorrow");
  await log.flushed();
  expect(files(root)).toHaveLength(3);
  rmSync(join(root, "diagnostics", files(root).at(-1)!));
  note("after removal");
  expect(only(await written(root, log), "after removal")).toHaveLength(1);
});

test("credentials, images and sound never reach the file, and a cut value says so", () => {
  const jwt = `eyJ${"a".repeat(20)}.${"b".repeat(20)}.${"c".repeat(20)}`;
  const long = "word ".repeat(FIELD_CHARS / 5 + 100);
  const safe = sanitize(
    {
      spoken: `Use sk-proj-${"a1".repeat(12)} or Bearer ${"t".repeat(20)} or ${jwt}`,
      github: `ghp_${"A1".repeat(18)} and op://Agents/Item/field and environment-secret-value`,
      headers: { Authorization: "anything", cookie: "a=b", accept: "text" },
      nested: [{ api_key: "plain", sdp: "v=0", inputTokens: 12, accessToken: "plain" }],
      png: new Uint8Array(4096),
      picture: `data:image/png;base64,${"A".repeat(5000)}`,
      encoded: "QUJD".repeat(2000),
      long,
    },
    ["environment-secret-value"],
  ) as Record<string, any>;
  const text = JSON.stringify(safe);
  expect(text).not.toMatch(
    /sk-proj|ttttt|eyJ|ghp_|op:\/\/|environment-secret|"plain"|v=0|AAAA|QUJD/u,
  );
  expect(safe.headers).toEqual({
    Authorization: "[redacted]",
    cookie: "[redacted]",
    accept: "text",
  });
  expect(safe.nested[0].inputTokens).toBe(12);
  expect(safe.png).toBe("[omitted 4096 bytes]");
  expect(safe.long).toHaveLength(FIELD_CHARS);
  expect(safe.truncated).toEqual({ long: { length: long.length, kept: FIELD_CHARS } });
});

test.each([
  ["open https://kate:hunter22@example.test/a?x=1", "open https://[redacted]@example.test/a?x=1"],
  ["https://example.test/?a=1&access_token=hunter22&b=2", "&access_token=[redacted]&b=2"],
  ["export DB_PASSWORD=hunter22 && run", "DB_PASSWORD=[redacted] && run"],
  ["AWS_SECRET_ACCESS_KEY='hunter22 x'", "AWS_SECRET_ACCESS_KEY=[redacted]"],
  ["Password: hunter22", "Password: [redacted]"],
  ['{"api_key": "hunter22"}', '{"api_key": [redacted]}'],
  ["Cookie: a=hunter22; b=hunter22\nHost: x", "Cookie: [redacted]\nHost: x"],
  ["curl -H 'X-Api-Key: hunter22' x", "'X-Api-Key: [redacted]' x"],
  [`hf_${"hunter22".repeat(3)}`, "[redacted key]"],
  [`glpat-${"hunter22".repeat(3)}`, "[redacted key]"],
])("a secret that a screen shows is left out: %s", (text, kept) => {
  const safe = JSON.stringify(sanitize({ text, pushToken: "hunter22", pairingCode: "hunter22" }));
  expect(safe).not.toContain("hunter22");
  expect((JSON.parse(safe) as { text: string }).text).toContain(kept);
});

test("ordinary words, addresses and commands stay readable", () => {
  const text =
    'yt-dlp -I 1 "https://www.youtube.com/@OpenAI/videos?view=0" saved Title [QVjQIHkpx1I].webm, 12 tokens: 3 passwords?';
  expect(sanitize({ text, inputTokens: "12", key: "Return" })).toEqual({
    text,
    inputTokens: "12",
    key: "Return",
  });
});

test("errors keep their name, code and causes, and odd values cannot break a record", async () => {
  const root = dataFolder();
  const log = openLog(root);
  const cause = Object.assign(new TypeError("socket closed"), { code: "ECONNRESET" });
  const circular: Record<string, unknown> = { name: "loop" };
  circular.self = circular;
  note("odd", {
    error: new Error("request failed", { cause }),
    circular,
    token: desktopObservation({ data: "x", isCurrent: () => true }),
    get broken() {
      throw new Error("getter");
    },
  });
  note("odd", { error: new Error("request failed", { cause }), circular, size: 10n });
  expect(only(await written(root, log), "odd").at(-1)).toMatchObject({
    error: {
      name: "Error",
      message: "request failed",
      cause: { name: "TypeError", message: "socket closed", code: "ECONNRESET" },
    },
    circular: { name: "loop", self: "[circular]" },
    size: "10",
  });
});

const run = async (name: string, args: object, answer: () => unknown) =>
  withToolDiagnostics(binding(answer), task).invoke(name, args, call);
const field = (states: string[]) => ({ elements: [{ id: 3, role: "text", states }] });

test("standing instruction tool traces omit private arguments and saved lists", async () => {
  const root = dataFolder();
  const log = openLog(root);
  await run("add_standing_instruction", { text: "private direction" }, () => ({
    instructions: [{ text: "private direction" }],
  }));
  const events = await written(root, log);
  expect(only(events, "tool")).toHaveLength(1);
  expect(JSON.stringify(events)).not.toContain("private direction");
});

test("text for a protected field is kept as its length only", async () => {
  const root = dataFolder();
  const log = openLog(root);
  const secret = "correct horse battery";
  // The service refused it as protected.
  await run("desktop_type_text", { observation: "o", text: secret }, () =>
    result({
      kind: "refused",
      code: "ActionUnsupportedForEnvironment",
      reason: "The service could not confirm that this field is unprotected, so nothing was sent.",
    }),
  );
  // The Mac listed the target as a password field.
  await run("desktop_set_value", { observation: "o", element: 3, value: secret }, () =>
    result({ kind: "action", observation: field(["password"]) }),
  );
  // Nothing says where the text went.
  await run("desktop_type_text", { observation: "o", text: "lost words" }, () => {
    throw new Error("gone");
  }).catch(() => {});
  await run("desktop_type_text", { observation: "o", text: "lost words" }, () =>
    result({ kind: "cancelled", dispatched: true }),
  );
  // Later events cannot repeat it either.
  note("told", { content: `I typed ${secret}.` });
  // An ordinary field keeps what was typed.
  await run("desktop_set_value", { observation: "o", element: 4, value: "Hello" }, () =>
    result({ kind: "action" }),
  );

  const events = await written(root, log);
  const tools = only(events, "tool");
  expect(tools.map(({ args }) => args)).toEqual([
    { observation: "o", text: { characters: secret.length } },
    { observation: "o", element: 3, value: { characters: secret.length } },
    { observation: "o", text: { characters: "lost words".length } },
    { observation: "o", text: { characters: "lost words".length } },
    { observation: "o", element: 4, value: "Hello" },
  ]);
  expect(tools[2]).toMatchObject({ outcome: "threw", error: { message: "gone" } });
  expect(raw(root)).not.toContain(secret);
  expect(raw(root)).not.toContain("lost words");
});

test("unknown tools are kept as they are, and file handles only as stand-ins", async () => {
  const root = dataFolder();
  const log = openLog(root);
  const handle = crypto.randomUUID();
  const listing = { kind: "folder", entries: [{ name: "Report.pdf", handle }] };
  const value = result(listing);
  const wrapped = withToolDiagnostics(
    binding(() => value),
    task,
  );
  // The operator still receives the very same one-use result.
  expect(await wrapped.invoke("desktop_brand_new_read", { source: handle, find: "x" }, call)).toBe(
    value,
  );
  const [tool] = only(await written(root, log), "tool");
  const given = (tool!.args as { source: string }).source;
  expect((tool!.result as typeof listing).entries[0]!.handle as string).toBe(given);
  expect(tool).toMatchObject({
    name: "desktop_brand_new_read",
    args: { find: "x", source: expect.stringMatching(/^handle:[0-9a-f]{8}$/u) },
    outcome: "folder",
  });
  expect(raw(root)).not.toContain(handle);
});

test("a judge's question, answer and timing are kept, and it still reads its own answer", async () => {
  const root = dataFolder();
  const log = openLog(root);
  const send = notedJudgeFetch((async () =>
    Response.json({ answers: [{ choice: "casual", confidence: 0.8 }] })) as never);
  const response = await send("https://example.test", {
    method: "POST",
    headers: { authorization: "Bearer private-judge-token" },
    body: JSON.stringify({ input: [{ content: "hi" }], questions: [{ name: "register" }] }),
  });
  expect(await response.json()).toEqual({ answers: [{ choice: "casual", confidence: 0.8 }] });
  await Bun.sleep(0);
  expect(only(await written(root, log), "judge")[0]).toMatchObject({
    questions: ["register"],
    input: [{ content: "hi" }],
    status: 200,
    answer: { answers: [{ choice: "casual" }] },
  });
  expect(raw(root)).not.toContain("private-judge-token");
});

test("the log runs only in the Mac app's own daemon, or where it is asked for", async () => {
  const root = dataFolder();
  const open = async (
    environment: NodeJS.ProcessEnv,
    macApp: boolean,
    ledger = "overseer.sqlite",
  ) => {
    const log = openDiagnostics({
      ledgerPath: ledger === ":memory:" ? ledger : join(root, ledger),
      environment,
      macApp,
      version: "9.9.9",
    });
    await log?.close();
    return !!log;
  };
  expect(await open({}, true)).toBe(true);
  expect(await open({}, false)).toBe(false);
  expect(await open({ OVERSEER_DIAGNOSTICS: "0" }, true)).toBe(false);
  expect(await open({ NODE_ENV: "test" }, true)).toBe(false);
  expect(await open({ NODE_ENV: "test", OVERSEER_DIAGNOSTICS: "1" }, false)).toBe(true);
  expect(await open({ OVERSEER_DIAGNOSTICS: "1" }, true, ":memory:")).toBe(false);
});

test("turned off, nothing is written and old files still expire", async () => {
  const root = dataFolder();
  const folder = join(root, "diagnostics");
  mkdirSync(folder);
  const old = join(folder, "diagnostics-20200101T000000Z-1-0.jsonl");
  writeFileSync(old, "old\n");
  utimesSync(old, 1, 1);
  const tools = binding(() => "answer");
  const environment = { OVERSEER_DIAGNOSTICS: "0" };
  expect(
    openDiagnostics({
      ledgerPath: join(root, "overseer.sqlite"),
      environment,
      macApp: true,
      version: "1",
    }),
  ).toBeUndefined();
  expect(withToolDiagnostics(tools, task)).toBe(tools);
  await until(() => !existsSync(old), "the old file to go");
  expect(readdirSync(folder)).toEqual([]);
});

test("what waited for a full disk is spread over files of the usual size", async () => {
  const root = dataFolder();
  let now = Date.now();
  writeFileSync(join(root, "diagnostics"), "");
  const printed = spyOn(console, "error").mockImplementation(() => {});
  cleanups.push(() => printed.mockRestore());
  const log = openLog(root, { now: () => now, limits: { retryMs: 1000, fileBytes: 2000 } });
  for (let count = 0; count < 30; count++) note("waiting", { text: "é".repeat(200) });
  await log.flushed();
  rmSync(join(root, "diagnostics"));
  now += 2000;
  note("recovered");
  expect(only(await written(root, log), "waiting")).toHaveLength(30);
  for (const name of files(root))
    expect(statSync(join(root, "diagnostics", name)).size).toBeLessThanOrEqual(2000);
});

test("a disk that fails is reported once, without content, and recovers", async () => {
  const root = dataFolder();
  let now = Date.now();
  // A file where the folder belongs makes every write fail.
  writeFileSync(join(root, "diagnostics"), "");
  const printed = spyOn(console, "error").mockImplementation(() => {});
  cleanups.push(() => printed.mockRestore());
  const log = openLog(root, { now: () => now, limits: { retryMs: 1000, pendingBytes: 1500 } });
  const tools = withToolDiagnostics(
    binding(() => "answer"),
    task,
  );
  for (let count = 0; count < 20; count++)
    expect(await tools.invoke("read_something", { private: "words" }, call)).toBe("answer");
  await log.flushed();
  expect(printed.mock.calls).toEqual([
    ["The local diagnostics log could not be written (EUNSAFE)"],
  ]);

  rmSync(join(root, "diagnostics"));
  now += 2000;
  // There is no room left to keep this one, but it must still find the disk back.
  note("too much", { text: "word ".repeat(400) });
  expect(only(await written(root, log), "log.start")).toHaveLength(1);
  note("recovered");
  const events = await written(root, log);
  expect(only(events, "log.start")).toHaveLength(1);
  expect(only(events, "log.dropped")[0]!.count).toBeGreaterThan(0);
  expect(only(events, "recovered").length).toBeGreaterThan(0);
});

test("camera scene log echoed in a Brain error is scrubbed from diagnostics", () => {
  const scene = [
    CAMERA_LOG_HEADER,
    "(2 earlier entries are left out.)",
    `12 s ago: ${JSON.stringify('Private letter "for Alice" on the oak desk\\')}`,
    `2 s ago: ${JSON.stringify("A kettle sits beside the sink.")}`,
  ].join("\n");
  const clean = sanitize({
    error: new Error(`Bad request: ${scene}\nTrailing detail`),
    quoted: `Provider echoed ${JSON.stringify({ prompt: scene })} back`,
    truncatedRaw: `Bad request: ${scene.slice(0, scene.length - 12)}`,
    truncatedJson: `Provider echoed ${JSON.stringify({ prompt: scene.slice(0, scene.length - 12) })} back`,
  });
  const text = JSON.stringify(clean);
  expect(text).not.toContain("Private letter");
  expect(text).not.toContain("kettle");
  expect(text).toContain("[omitted camera log]");
  expect(text).toContain("Trailing detail");
  expect((clean as { quoted: string }).quoted).toContain('"prompt":"[omitted camera log]"');
  expect((clean as { truncatedJson: string }).truncatedJson).toContain(
    '"prompt":"[omitted camera log]"',
  );
});

test("the script of a plugin worker is only counted, as it can write out the key of a draft", async () => {
  const root = dataFolder();
  const log = openLog(root);
  noteBrain({
    type: "model.finish",
    threadId: "subagent:ag_1",
    toolCalls: [
      { id: "1", name: "codemode", arguments: { code: 'send({ proof: "abc" })' } },
      { id: "2", name: "report_result", arguments: { outcome: "answered" } },
    ],
  });
  const [finish] = only(await written(root, log), "model.finish");
  expect(finish).toMatchObject({
    toolCalls: [
      { name: "codemode", arguments: { code: { characters: 22 } } },
      { name: "report_result", arguments: { outcome: "answered" } },
    ],
  });
  expect(raw(root)).not.toContain("abc");
});
