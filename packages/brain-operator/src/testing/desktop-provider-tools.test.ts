import { expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  lstatSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { desktopMeter, type DesktopAdapterRecord } from "./desktop-provider-meter.ts";
import { freshTestDirectory } from "./test-directory.ts";

const marker = "synthetic-unrelated";
const body = (parallel?: boolean) =>
  JSON.stringify({
    messages: [{ parallel_tool_calls: false, content: marker }],
    model: "gpt-6.1-terra",
    parallel_tool_calls: parallel,
    stream: true,
  });
const event = (calls: unknown[], choice = 0) =>
  "data: " +
  JSON.stringify({
    id: marker,
    choices: [
      { index: choice, delta: { content: marker, reasoning_content: marker, tool_calls: calls } },
    ],
  }) +
  "\r\n\r\n";
const done = "data: [DONE]\n\n";
const headers = { "content-type": "text/event-stream" };
const encode = (value: string) => new TextEncoder().encode(value);
const response = async (text: string) => new Response(text, { headers });
const call = (index: number, args: string, name?: string, id?: string) => ({
  index,
  id,
  function: { name, arguments: args },
});
async function fixture() {
  const dir = await freshTestDirectory("native-tool-meter-");
  const path = join(dir, "provider-requests.jsonl");
  const tools = join(dir, "provider-tools.jsonl");
  const meter = desktopMeter("openai", path, { syntheticTools: true });
  function rows() {
    const data = readFileSync(tools, "utf8");
    expect(data.includes(marker)).toBe(false);
    expect(lstatSync(tools).mode & 0o777).toBe(0o600);
    const ordinary = readFileSync(path, "utf8");
    expect(ordinary.includes("desktop_click")).toBe(false);
    expect(ordinary.includes("parallelToolCalls")).toBe(false);
    return data
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
  }
  return { dir, path, tools, meter, rows };
}

test("opt in only, fresh private sibling required, no read or replay of existing evidence", async () => {
  const { dir, path, tools } = await fixture();
  const plain = desktopMeter("openai", path);
  const r = await plain(body(true), () =>
    response(event([call(0, "{}", "desktop_click", "a")]) + done),
  );
  await r.text();
  expect(existsSync(tools)).toBe(false);
  expect(lstatSync(dir).mode & 0o777).toBe(0o700);
  for (const kind of ["existing", "linked", "public"]) {
    const t = await fixture();
    if (kind === "existing") writeFileSync(t.tools, marker, { mode: 0o600 });
    if (kind === "linked") symlinkSync(t.path, t.tools);
    if (kind === "public") chmodSync(t.dir, 0o755);
    expect(() => desktopMeter("openai", t.path, { syntheticTools: true })).toThrow(
      /^Desktop provider receipt unavailable$/,
    );
    let sent = false;
    await expect(
      t.meter(body(), () => {
        sent = true;
        return response(done);
      }),
    ).rejects.toThrow(/^Desktop provider receipt unavailable$/);
    expect(sent).toBe(false);
    if (kind === "existing") expect(readFileSync(t.tools, "utf8") === marker).toBe(true);
  }
});

test("split UTF-8 SSE retains interleaved calls, duplicate IDs and malformed arguments before Pi", async () => {
  const { meter, rows } = await fixture();
  const text =
    event([call(1, '{"b":', "desktop_", "same"), call(0, ' { "x": "', "desktop_click", "same")]) +
    event([call(0, 'é" } '), call(1, "}", "observe")]) +
    done;
  let record: DesktopAdapterRecord | undefined;
  const r = await meter(
    body(true),
    async () => {
      expect(rows()[0]).toMatchObject({
        index: 1,
        parallelToolCalls: true,
        partial: true,
        count: null,
        status: "unavailable",
      });
      return new Response(
        new ReadableStream({
          start(c) {
            for (const b of encode(text)) c.enqueue(Uint8Array.of(b));
            c.close();
          },
        }),
        { headers },
      );
    },
    undefined,
    (write, index) => {
      expect(index).toBe(1);
      record = write;
      write({ taskOrdinal: 2, wireStep: 4 });
    },
  );
  expect((await r.text()) === text).toBe(true);
  expect(rows()[0]).toMatchObject({
    index: 1,
    taskOrdinal: 2,
    wireStep: 4,
    parallelToolCalls: true,
    status: "completed",
    partial: false,
    count: 2,
    overflow: false,
    redacted: false,
    parsed: null,
    rejection: null,
    calls: [
      { choice: 0, index: 0, id: "same", name: "desktop_click", arguments: ' { "x": "é" } ' },
      { choice: 0, index: 1, id: "same", name: "desktop_observe", arguments: '{"b":}' },
    ],
  });
  const piCall = { name: "desktop_observe", id: "same", argumentsError: true, arguments: marker };
  record!({ parsed: [piCall] });
  record!({ rejection: "duplicate_id" });
  expect(rows()[0]).toMatchObject({
    count: 2,
    parsed: [{ id: "same", name: "desktop_observe", argumentsError: true }],
    rejection: "duplicate_id",
  });
});

test("a repeat withheld for a tool-free answer remains a rejected proposal in the raw log", async () => {
  const { meter, rows } = await fixture();
  let callback: DesktopAdapterRecord | undefined;
  const r = await meter(
    body(true),
    () => response(event([call(0, "{}", "desktop_list_windows", "held")]) + done),
    undefined,
    (record) => {
      callback = record;
    },
  );
  await r.text();
  callback!({ rejection: "repeated_step" });
  expect(rows()).toMatchObject([{ count: 1, calls: [{ id: "held" }], rejection: "repeated_step" }]);
});

test("reversed adapter updates and choice indices cannot attach to another attempt", async () => {
  const { meter, rows } = await fixture();
  const records: DesktopAdapterRecord[] = [];
  const onAttempt = (record: DesktopAdapterRecord) => {
    records.push(record);
  };
  const a = await meter(
    body(),
    () =>
      response(
        event([call(0, "{}", "a", "one")], 1) + event([call(0, "{}", "b", "two")], 0) + done,
      ),
    undefined,
    onAttempt,
  );
  const b = await meter(body(false), () => response(done), undefined, onAttempt);
  await b.text();
  records[1]!({ parsed: [], rejection: "missing_tool" });
  await a.text();
  records[0]!({ rejection: "unknown_tool" });
  expect(rows()).toMatchObject([
    {
      index: 1,
      parallelToolCalls: null,
      count: 2,
      calls: [
        { choice: 0, id: "two" },
        { choice: 1, id: "one" },
      ],
      parsed: null,
      rejection: "unknown_tool",
    },
    { index: 2, parallelToolCalls: false, count: 0, parsed: [], rejection: "missing_tool" },
  ]);
});

test("partial native events stay in memory until terminal state, cancellation and truncation stay partial", async () => {
  const { meter, rows } = await fixture();
  const part = event([call(0, '{"x":', "desktop_click", "a")]);
  const r = await meter(
    body(true),
    async () =>
      new Response(
        new ReadableStream({
          start(c) {
            c.enqueue(encode(part));
          },
        }),
        { headers },
      ),
  );
  const reader = r.body!.getReader();
  await reader.read();
  await (await meter(body(), () => response(part))).text();
  expect(rows()[0]).toMatchObject({ partial: true, calls: [], count: null });
  await reader.cancel();
  for (const [i, status] of ["cancelled", "failed"].entries()) {
    expect(rows()[i]).toMatchObject({
      status,
      partial: true,
      count: 1,
      calls: [{ arguments: '{"x":' }],
    });
  }
});

test("bounded rows fail closed on sensitive fragments and unsafe adapter input", async () => {
  const { meter, rows, tools } = await fixture();
  let record: DesktopAdapterRecord | undefined;
  const raw =
    event([call(0, '{"pass', "desktop_click", "a"), call(1, '{"text":"<thi', "test", "b")]) +
    event([call(0, 'word":"' + marker + '"}'), call(1, "nk>" + marker + '"}')]) +
    event([call(2, '{"data":"data:image/png;base64,' + marker + '"}', "test", "c")]) +
    done;
  await (
    await meter(
      body(true),
      () => response(raw),
      undefined,
      (r) => {
        record = r;
      },
    )
  ).text();
  record!({ rejection: marker as never, taskOrdinal: marker as never });
  expect(rows()[0]).toMatchObject({ redacted: true, rejection: null, taskOrdinal: null, count: 3 });
  expect(rows()[0].calls.every((c: { arguments: unknown }) => c.arguments === null)).toBe(true);
  for (const calls of [
    [call(0, marker.repeat(4000), "desktop_click", "a")],
    Array.from({ length: 250 }, (_, i) => call(i, "{}", "test", "a")),
  ]) {
    const payload = event(calls) + done;
    expect((await (await meter(body(true), () => response(payload))).text()) === payload).toBe(
      true,
    );
  }
  for (const row of rows().slice(1)) expect(row).toMatchObject({ overflow: true, partial: true });
  expect(lstatSync(tools).size).toBeLessThan(3 * 16384);
});

test("unindexed fragments are ambiguous, never merged into a valid call", async () => {
  const { meter, rows } = await fixture();
  const native = { function: { name: "desktop_click", arguments: "{}" } };
  await (await meter(body(true), () => response(event([native, native]) + done))).text();
  expect(rows()[0]).toMatchObject({
    partial: true,
    count: null,
    calls: [{ index: null }, { index: null }],
  });
});

test("Fireworks captures the wire flag and keeps missing IDs separate from the Pi decision", async () => {
  const { path, rows } = await fixture();
  const meter = desktopMeter("fireworks", path, { syntheticTools: true });
  const payload = event([call(0, "{}", "desktop_observe")]) + done;
  const wire = JSON.stringify(
    {
      model: "accounts/fireworks/routers/deepseek-v4p1-flash-1214-ultrafast",
      parallel_tool_calls: true,
      messages: [{ parallel_tool_calls: false }],
    },
    null,
    2,
  );
  const r = await meter(
    wire,
    () => response(payload),
    undefined,
    (write) => write({ parsed: [], rejection: "missing_id" }),
  );
  await r.text();
  expect(rows()[0]).toMatchObject({
    parallelToolCalls: true,
    count: 1,
    calls: [{ id: null, arguments: "{}" }],
    parsedCount: 0,
    parsed: [],
    rejection: "missing_id",
  });
});

test("refuses oversized SSE separately from a missing response and keeps response bytes", async () => {
  const { meter, rows } = await fixture();
  const oversized = event([call(0, "x".repeat(1024 * 1024), "desktop_click", "a")]) + done;
  const r = await meter(body(true), () => response(oversized));
  expect((await r.text()) === oversized).toBe(true);
  expect(rows()[0]).toMatchObject({
    overflow: true,
    partial: true,
    count: null,
    status: "unavailable",
  });
});

test("redacts nested image, prompt and private fields even with escaped keys", async () => {
  const { meter, rows } = await fixture();
  const fields = ["image", "thinking", "prompt", "response_text", "passphrase", "api\\u005fkey"];
  const payload =
    event(fields.map((key, i) => call(i, '{"' + key + '":"' + marker + '"}', "test", "a"))) + done;
  await (await meter(body(true), () => response(payload))).text();
  const row = rows()[0];
  expect(row.redacted).toBe(true);
  expect(row.calls.every((c: { arguments: unknown }) => c.arguments === null)).toBe(true);
});

test("Chat repeated identity is metadata, while changing IDs on one index are ambiguous", async () => {
  const { meter, rows } = await fixture();
  for (const id of ["wire_a", "wire_b"]) {
    const data =
      event([call(0, "x", "desktop_click", "wire_a")]) +
      event([call(0, "x", "desktop_click", id)]) +
      done;
    await (await meter(body(true), () => response(data))).text();
  }
  expect(rows()[0]).toMatchObject({
    partial: false,
    count: 1,
    calls: [{ id: "wire_a", name: "desktop_click", arguments: "xx" }],
  });
  expect(rows()[1]).toMatchObject({
    partial: true,
    count: null,
    calls: [
      { id: "wire_a", arguments: "x" },
      { id: "wire_b", arguments: "x" },
    ],
  });
});
