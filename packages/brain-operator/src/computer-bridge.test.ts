import { afterEach, expect, test } from "bun:test";
import { z } from "zod";
import {
  desktopObservation,
  type OperatorEvent,
  type OperatorToolBinding,
} from "@overseer/operator-contract";
import { until } from "@overseer/test-support";
import {
  fixtureAnthropicCredentials,
  startAnthropicFixture,
  type SseEvent,
} from "./testing/anthropic-fixture.ts";
import { fixtureCredentials, startCodexSseFixture } from "./testing/codex-sse-fixture.ts";
import { untilTerminal } from "./testing/operator-fixture.ts";
import { OwnersManager } from "./testing/owners-manager.ts";

type Call = { name: string; args: string };
type Step = Call[] | string;

let cleanup: Array<() => unknown> = [];
afterEach(async () => {
  for (const fn of cleanup.toReversed()) await fn();
  cleanup = [];
});

const call = (name: string, args: object = {}): Call => ({ name, args: JSON.stringify(args) });

/** Claude's own form of one step. */
function claudeEvents(step: Step, whole: SseEvent[]): SseEvent[] {
  const [start] = whole;
  const [end, stop] = whole.slice(-2);
  const blocks: SseEvent[] =
    typeof step === "string"
      ? [
          ["content_block_start", { index: 0, content_block: { type: "text", text: "" } }],
          ["content_block_delta", { index: 0, delta: { type: "text_delta", text: step } }],
          ["content_block_stop", { index: 0 }],
        ]
      : step.flatMap(({ name, args }, index): SseEvent[] => [
          [
            "content_block_start",
            {
              index,
              content_block: {
                type: "tool_use",
                id: `toolu_${crypto.randomUUID()}`,
                name,
                input: {},
              },
            },
          ],
          [
            "content_block_delta",
            { index, delta: { type: "input_json_delta", partial_json: args } },
          ],
          ["content_block_stop", { index }],
        ]);
  const delta = { stop_reason: typeof step === "string" ? "end_turn" : "tool_use" };
  return [start!, ...blocks, [end![0], { ...end![1], delta }], stop!];
}

/** Each provider with its own server, and every request that it got as it was sent. */
const PROVIDERS = {
  claude: async (steps: Step[]) => {
    const server = startAnthropicFixture();
    let step = 0;
    server.editStream((whole) => claudeEvents(steps[step++] ?? "Done.", whole));
    const ambient = process.env.ANTHROPIC_API_KEY;
    delete process.env.ANTHROPIC_API_KEY;
    cleanup.push(
      () => server.stop(),
      () => {
        if (ambient !== undefined) process.env.ANTHROPIC_API_KEY = ambient;
      },
    );
    return {
      selection: {
        instanceId: "anthropic",
        model: "claude-sonnet-5-6",
        options: [{ id: "reasoningEffort", value: "medium" }],
      },
      options: {
        anthropicKeyFile: await fixtureAnthropicCredentials(),
        anthropicTestBaseUrl: server.baseUrl,
      },
      sent: () => server.requests.map((request) => JSON.stringify(request)),
      efforts: () => server.requests.map(({ effort }) => effort),
      refuse: () => server.fail(500, "{}"),
      refuseOnce: () => server.refuseOnce(529, "{}"),
      /** What the model reads, in its order. */
      order: () => [server.requests[0]!.system, server.requests[0]!.messages],
    };
  },
  plan: async (steps: Step[]) => {
    const server = startCodexSseFixture();
    let step = 0;
    server.script(() => steps[step++] ?? "Done.");
    cleanup.push(() => server.stop());
    return {
      selection: {
        instanceId: "openai-codex",
        model: "gpt-6.1-terra",
        options: [{ id: "reasoningEffort", value: "medium" }],
      },
      options: { credentialsFile: await fixtureCredentials(), baseUrl: server.baseUrl },
      sent: () => server.requests.map((request) => JSON.stringify(request)),
      efforts: () => server.requests.map(({ reasoningEffort }) => reasoningEffort),
      refuse: () => server.fail(400, "{}"),
      refuseOnce: () => server.refuseNext({ status: 503 }),
      // Codex, too, gives the tools at the head of the input.
      order: () =>
        (JSON.parse(server.requests[0]!.unspoken) as { type?: string }[]).filter(
          ({ type }) => type !== "additional_tools",
        ),
    };
  },
};

const tool = (name: string, inputSchema: z.ZodType) => ({
  name,
  description: name,
  inputSchema,
  validateRawArguments: true as const,
});

const png = (size: number) =>
  new Bun.Image(
    Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
      "base64",
    ),
  )
    .resize(size, size)
    .png()
    .bytes();

async function setup(
  provider: keyof typeof PROVIDERS,
  steps: Step[],
  {
    maxTurns,
    isCurrent = () => true,
    beforeSend = async () => true,
  }: {
    maxTurns?: number;
    isCurrent?: () => boolean;
    beforeSend?: () => Promise<boolean>;
  } = {},
) {
  const { selection, options, ...wire } = await PROVIDERS[provider](steps);
  const manager = new OwnersManager({
    systemPrompt: "Synthetic chat",
    ...options,
    ...(maxTurns && { maxTurns }),
  });
  cleanup.push(() => manager.close());
  const pictures = [await png(2), await png(3)].map((bytes) => Buffer.from(bytes));
  const shown = pictures.map((bytes) => bytes.toString("base64"));
  const calls: { name: string; args: unknown }[] = [];
  const rejected: unknown[] = [];
  const text = z.string().min(1);
  const tools: OperatorToolBinding = {
    desktop: {
      isCurrent,
      beforeSend,
      onRejected: (...args) => {
        rejected.push(args);
      },
    },
    tools: [
      tool("desktop_observe", z.strictObject({ app: text })),
      tool("desktop_type_text", z.strictObject({ observation: text, text })),
    ],
    async invoke(name, args) {
      calls.push({ name, args });
      return desktopObservation({
        png: pictures[calls.length - 1],
        data: { observation: { id: `window-${calls.length}`, ax: "Title" } },
        isCurrent,
      });
    },
  };
  const operator = await manager.create("voice", 1, selection);
  const run = async () => {
    const controller = new AbortController();
    cleanup.push(() => controller.abort());
    const events = (await operator.events(controller.signal))[Symbol.asyncIterator]();
    const result = await operator.dispatch(
      { kind: "prompt", text: "Write Done in the title.", commandId: "c1" },
      { tools },
    );
    expect(result.kind).toBe("accepted");
    return untilTerminal(events);
  };
  return { ...wire, run, calls, shown, rejected };
}

const said = (events: OperatorEvent[]) =>
  events.flatMap((event) => (event.kind === "assistant-text" ? [event.text] : [])).at(-1);

const LOOK = [call("desktop_observe", { app: "Notes" })];
const TYPE = [call("desktop_type_text", { observation: "window-1", text: "Done" })];

for (const provider of ["claude", "plan"] as const) {
  test(`${provider} works on the computer and sees only the newest picture`, async () => {
    const { run, sent, efforts, calls, shown, rejected } = await setup(provider, [
      LOOK,
      TYPE,
      "The title now reads Done.",
    ]);
    const events = await run();

    expect(events.at(-1)?.kind).toBe("completed");
    expect(said(events)).toBe("The title now reads Done.");
    expect(calls).toEqual([
      { name: "desktop_observe", args: { app: "Notes" } },
      { name: "desktop_type_text", args: { observation: "window-1", text: "Done" } },
    ]);
    expect(rejected).toEqual([]);

    const requests = sent();
    expect(requests).toHaveLength(3);
    expect(requests.map((body) => shown.map((picture) => body.includes(picture)))).toEqual([
      [false, false],
      [true, false],
      [false, true],
    ]);
    expect(requests[1]).toContain("window-1");
    expect(efforts()).toEqual(["medium", "medium", "medium"]);
    if (provider === "plan") expect(requests[1]).toContain('\\"detail\\":\\"original\\"');
    expect(JSON.stringify(events)).not.toContain(shown[0]!);
  });

  test(`${provider} can put a call right that did not fit`, async () => {
    const { run, sent, calls } = await setup(provider, [
      [call("desktop_observe", { application: "Notes" })],
      LOOK,
      "The title is there.",
    ]);
    expect((await run()).at(-1)?.kind).toBe("completed");
    expect(sent()[1]).toContain("proposalCorrection");
    expect(calls).toEqual([{ name: "desktop_observe", args: { app: "Notes" } }]);
  });

  test(`${provider} can put a call right whose arguments are not whole`, async () => {
    const { run, calls } = await setup(provider, [
      [{ name: "desktop_observe", args: '{"app":"No' }],
      LOOK,
      "The title is there.",
    ]);
    expect((await run()).at(-1)?.kind).toBe("completed");
    expect(calls).toEqual([{ name: "desktop_observe", args: { app: "Notes" } }]);
  });

  test(`${provider} is asked for plain words with its tools still known, and none to call`, async () => {
    const { run, sent, calls } = await setup(provider, [
      LOOK,
      "The priorSteps show the title.",
      "The title is there.",
    ]);
    const events = await run();
    expect(said(events)).toBe("The title is there.");
    const report = JSON.parse(sent()[2]!);
    expect(report.toolChoice).toEqual(provider === "claude" ? { type: "none" } : "none");
    expect(JSON.stringify(report.tools)).toContain("desktop_type_text");
    expect(calls).toHaveLength(1);
  });

  test(`${provider} takes no step after the work was stopped`, async () => {
    let current = true;
    const { run, sent, calls, shown } = await setup(provider, [LOOK, TYPE], {
      isCurrent: () => current,
    });
    const done = run();
    // The look has answered, and the picture of it must not go out.
    calls.push = (...added) => {
      current = false;
      return Array.prototype.push.apply(calls, added);
    };
    expect((await done).at(-1)?.kind).toBe("failed");
    expect(sent()).toHaveLength(1);
    expect(sent().join("")).not.toContain(shown[0]!);
  });

  test(`${provider} reads its instructions before anything else`, async () => {
    const { run, order } = await setup(provider, ["Nothing to do."]);
    await run();
    const [first, ...rest] = order();
    expect(JSON.stringify(first)).toContain("Synthetic chat");
    expect(JSON.stringify(rest)).not.toContain("Synthetic chat");
    expect(JSON.stringify(rest)).toContain("Write Done in the title.");
  });

  test.each([true, false])(
    `${provider} waits for the owner before it is asked again, who lets it go on: %p`,
    async (goesOn) => {
      const hold = Promise.withResolvers<boolean>();
      let asked = 0;
      const { run, sent, refuseOnce } = await setup(provider, [LOOK, "The title is there."], {
        beforeSend: async () => ++asked !== 2 || hold.promise,
      });
      refuseOnce();
      const done = run();

      // The refusal came, and the owner speaks.
      await until(() => asked === 2);
      expect(sent()).toHaveLength(1);
      hold.resolve(goesOn);
      expect((await done).at(-1)?.kind).toBe(goesOn ? "completed" : "failed");
      expect(sent()).toHaveLength(goesOn ? 3 : 1);
    },
  );

  test(`${provider} that refuses a request ends the work`, async () => {
    const { run, refuse, calls } = await setup(provider, [LOOK]);
    refuse();
    expect((await run()).at(-1)?.kind).toBe("failed");
    expect(calls).toEqual([]);
  });
}
