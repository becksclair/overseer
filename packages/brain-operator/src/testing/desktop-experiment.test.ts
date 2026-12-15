import { test, expect } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { desktopExperiment } from "./desktop-experiment.ts";
import { FIREWORKS_BRAIN_MODEL } from "@overseer/operator-contract";

test("evaluation instrumentation stays absent by default and rejects a host or unknown arm", () => {
  expect(
    desktopExperiment({}, () => {
      throw new Error("not called");
    }),
  ).toBeUndefined();
  for (const arm of ["deepseek", "terra", "other"])
    expect(() => desktopExperiment({ OVERSEER_DESKTOP_EVAL_ARM: arm }, () => false)).toThrow();
  expect(() => desktopExperiment({ OVERSEER_DESKTOP_EVAL_ARM: "terra" }, () => true)).toThrow();
});

test.skipIf(process.platform !== "darwin")(
  "isolated synthetic capture binds each returned native call to the actual adapter attempt",
  async () => {
    for (const arm of ["deepseek", "terra"] as const) {
      const home = mkdtempSync("/private/tmp/ovj-");
      try {
        const data = join(home, ".overseer"),
          tmp = join(home, "tmp"),
          folder = join(tmp, "overseer-desktop-eval-private");
        for (const path of [data, tmp, folder]) mkdirSync(path, { mode: 0o700 });
        const model = arm === "terra" ? "gpt-6.1-terra" : FIREWORKS_BRAIN_MODEL;
        const env = {
          HOME: home,
          TMPDIR: tmp,
          OVERSEER_OPERATOR_DRIVER: "brain",
          OVERSEER_DATABASE: join(data, "eval.sqlite"),
          OVERSEER_BRAIN_MODEL: model,
          OVERSEER_FIREWORKS_KEY_FILE: join(data, arm + ".key"),
          OVERSEER_DESKTOP_EVAL_ARM: arm,
          OVERSEER_DESKTOP_EVAL_TRACE: join(folder, "trace.jsonl"),
        };
        for (const other of [
          { OVERSEER_DATABASE: "/tmp/other" },
          { OVERSEER_BRAIN_MODEL: "wrong" },
          { TMPDIR: "/tmp" },
          { OVERSEER_FIREWORKS_KEY_FILE: "/wrong" },
          { OVERSEER_BRAIN_BASE_URL: "https://example.test" },
        ])
          expect(() => desktopExperiment({ ...env, ...other }, () => true)).toThrow();
        const experiment = desktopExperiment(env, () => true)!;
        const one = {},
          two = {};
        const sent = JSON.stringify({
          model,
          parallel_tool_calls: true,
          reasoning_effort: "high",
          ...(arm === "terra" && { service_tier: "priority" }),
        });
        for (const [task, step] of [
          [one, 1],
          [one, 2],
          [two, 1],
        ] as const) {
          let adapter: import("./desktop-provider-meter.ts").DesktopAdapterRecord | undefined;
          const measure = experiment.forStep(task, step, (record) => {
            adapter = record;
          });
          const fn = { name: "desktop_list_windows", arguments: step === 1 ? "{" : "{}" };
          const native = {
            model,
            choices: [
              {
                index: 0,
                delta: { tool_calls: [{ index: 0, id: "wire_1", type: "function", function: fn }] },
              },
            ],
          };
          const response = await measure(
            sent,
            async () =>
              new Response("data: " + JSON.stringify(native) + "\n\ndata: [DONE]\n\n", {
                headers: { "content-type": "text/event-stream" },
              }),
          );
          await response.text();
          adapter!({
            parsed: [{ name: fn.name, id: "wire_1", argumentsError: step === 1 }],
            ...(step === 1 && { rejection: "raw_arguments" as const }),
          });
        }
        const path = join(folder, "provider-tools.jsonl");
        expect(statSync(path).mode & 0o777).toBe(0o600);
        const rows = readFileSync(path, "utf8")
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line));
        expect(
          rows.map((r) => [r.taskOrdinal, r.wireStep, r.calls[0].arguments, r.rejection]),
        ).toEqual([
          [1, 1, "{", "raw_arguments"],
          [1, 2, "{}", null],
          [2, 1, "{", "raw_arguments"],
        ]);
        expect(rows.every((r) => r.parallelToolCalls && r.count === 1 && r.parsedCount === 1)).toBe(
          true,
        );
      } finally {
        rmSync(home, { force: true, recursive: true });
      }
    }
  },
);
