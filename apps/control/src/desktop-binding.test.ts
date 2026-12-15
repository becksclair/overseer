import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BrainOperatorManager, FIREWORKS_PROVIDER } from "@overseer/brain-operator";
import { startCompletionsFixture } from "@overseer/brain-operator/testing/completions";
import { FIREWORKS_BRAIN_MODEL, type OperatorEvent } from "@overseer/operator-contract";
import { bindDesktop } from "./desktop-binding.ts";
import { parseSkyDesktopCall, skyDesktopTools } from "./sky-desktop-tools.ts";
import type { SkyDesktop } from "./sky-desktop.ts";

const cleanups: (() => void | Promise<void>)[] = [];
const previousTrace = process.env.OVERSEER_DESKTOP_EVAL_TRACE;
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).toReversed()) await cleanup();
  if (previousTrace === undefined) delete process.env.OVERSEER_DESKTOP_EVAL_TRACE;
  else process.env.OVERSEER_DESKTOP_EVAL_TRACE = previousTrace;
});

/** The real binding, tool schemas and Brain against a loopback model. Nothing native is reached. */
async function setup(toolCall: string, args: object) {
  const profile = mkdtempSync(join(tmpdir(), "overseer-desktop-eval-"));
  cleanups.push(() => rmSync(profile, { recursive: true, force: true }));
  const trace = join(profile, "trace.jsonl");
  process.env.OVERSEER_DESKTOP_EVAL_TRACE = trace;
  const keyFile = join(profile, "key");
  writeFileSync(keyFile, "fw_synthetic\n", { mode: 0o600 });

  const fixture = startCompletionsFixture();
  cleanups.push(() => fixture.stop());
  fixture.inspect(() => {
    const first = fixture.requests.length === 1;
    fixture.end(first ? { toolCall, toolArguments: JSON.stringify(args) } : {});
    fixture.answer(() => (first ? "" : "The list is ready."));
  });
  const manager = new BrainOperatorManager({
    systemPrompt: "Desktop fixture",
    fireworksKeyFile: keyFile,
    fireworksTestBaseUrl: fixture.baseUrl,
  });
  cleanups.push(() => manager.close());
  const operator = await manager.create("session", 1, {
    instanceId: FIREWORKS_PROVIDER,
    model: FIREWORKS_BRAIN_MODEL,
    options: [{ id: "reasoningEffort", value: "high" }],
  });

  const calls: unknown[] = [];
  const native: SkyDesktop = {
    tools: skyDesktopTools,
    async invoke(name, received) {
      calls.push(parseSkyDesktopCall(name, received));
      return { kind: "windows", windows: [], omitted: 0 };
    },
    isLatest: () => true,
    dispose() {},
  };
  const stop = new AbortController();
  cleanups.push(() => stop.abort());
  const tools = bindDesktop(
    native,
    {
      id: "private-run",
      mode: "on",
      signal: stop.signal,
      current: () => true,
      ready: async () => true,
      dispatchable: () => true,
      preview: () => undefined,
      finish() {},
      cancel() {},
    },
    { readOnly: true, admitted: Promise.resolve(true), current: () => true, progress() {} },
  );

  const events: OperatorEvent[] = [];
  const stream = await operator.events(AbortSignal.any([stop.signal, AbortSignal.timeout(5000)]));
  const sent = await operator.dispatch(
    { kind: "prompt", commandId: "look", text: "Which windows are open?" },
    { tools },
  );
  expect(sent.kind).toBe("accepted");
  for await (const event of stream) {
    events.push(event);
    if (["completed", "failed", "cancelled"].includes(event.kind)) break;
  }
  const text = existsSync(trace) ? readFileSync(trace, "utf8") : "";
  const rows = text
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
  return { calls, events, rows, text, fixture };
}

test.each([
  [{}, undefined],
  [{ app: null }, undefined],
  [{ app: "" }, undefined],
  [{ app: " \n" }, undefined],
  [{ app: "Finder" }, "Finder"],
  [{ app: " Finder " }, " Finder "],
  [{ app: "null" }, "null"],
  [{ app: "all" }, "all"],
])("the Brain lists windows for %j", async (args, app) => {
  const { calls, events, rows, text } = await setup("desktop_list_windows", args);
  expect(calls).toEqual([{ name: "desktop_list_windows", args: { app } }]);
  expect(events.at(-1)?.kind).toBe("completed");
  expect(rows.filter(({ kind }) => kind === "failure")).toEqual([]);
  expect(text).not.toContain("Finder");
});

test.each([
  ["desktop_list_windows", { app: 42 }],
  ["desktop_list_windows", { app: "private-".repeat(26) }],
  ["desktop_list_windows", { app: null, extra: "private-extra" }],
  // Dropping this filter would observe the focused window instead.
  ["desktop_observe", { app: null }],
  ["desktop_observe", { app: "" }],
])("the Brain records only the stage when %s rejects %j", async (name, args) => {
  const { calls, events, rows, text, fixture } = await setup(name, args);
  expect(calls).toEqual([]);
  expect(events.at(-1)?.kind).toBe("failed");
  expect(fixture.requests).toHaveLength(1);
  const failures = rows.filter(({ kind }) => kind === "failure");
  expect(failures).toEqual([
    {
      atMs: expect.any(Number),
      kind: "failure",
      status: "failed",
      operation: "raw_arguments",
      id: expect.stringMatching(/^[a-f0-9]{20}$/),
    },
  ]);
  expect(text).not.toContain("private");
});

test("only the list tool accepts an empty filter, and its schema stays closed", () => {
  const schemas = Object.fromEntries(skyDesktopTools.map((tool) => [tool.name, tool.inputSchema]));
  const schema = schemas.desktop_list_windows!.toJSONSchema({ io: "input" });
  expect(schema).toMatchObject({
    type: "object",
    additionalProperties: false,
    properties: {
      app: {
        description: "Omit to list all windows. Otherwise use part of an app name or bundle ID.",
        anyOf: [{ type: "string", maxLength: 200 }, { type: "null" }],
      },
    },
  });
  expect(schema.required ?? []).toEqual([]);
  for (const { name } of skyDesktopTools)
    if (name !== "desktop_list_windows")
      expect(parseSkyDesktopCall(name, { app: null })).toBeUndefined();
});
