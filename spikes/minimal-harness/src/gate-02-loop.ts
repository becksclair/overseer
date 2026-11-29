/**
 * Gate 0.2: core loop semantics, deterministic, on Pi's faux provider.
 *
 *   bun spikes/minimal-harness/src/gate-02-loop.ts
 *
 * Throws (exit non-zero) when any check fails. Prints a JSON evidence summary.
 */
import { Agent, type AgentEvent, type AgentMessage } from "@earendil-works/pi-agent-core";
import {
  createModels,
  fauxAssistantMessage,
  fauxProvider,
  fauxText,
  fauxToolCall,
  type AssistantMessage,
  type TranscriptContext,
} from "@earendil-works/pi-ai";
import { getCurrentSystemMessage } from "@earendil-works/pi-ai/utils/transcript";
import {
  check,
  KATE_PROMPT,
  orphanedToolCalls,
  projectEvent,
  SPIKE_TOOLS,
  type ProjectedEvent,
} from "./harness.ts";

function rig(tokensPerSecond?: number) {
  const faux = fauxProvider({ provider: `faux-${crypto.randomUUID()}`, tokensPerSecond });
  const models = createModels();
  models.setProvider(faux.provider);
  return { faux, models, model: faux.getModel() };
}

function newAgent(r: ReturnType<typeof rig>, messages?: AgentMessage[]) {
  return new Agent({
    initialState: messages
      ? { model: r.model, tools: SPIKE_TOOLS, messages }
      : { model: r.model, tools: SPIKE_TOOLS, systemPrompt: KATE_PROMPT },
    streamFn: r.models.streamSimple.bind(r.models),
  });
}

/** Behaves like a real provider: a request carrying an orphaned tool call is a 400. */
function strict(reply: (ctx: TranscriptContext) => AssistantMessage) {
  return (ctx: TranscriptContext) => {
    const orphans = orphanedToolCalls(ctx.messages as AgentMessage[]);
    if (orphans.length > 0)
      return fauxAssistantMessage("", {
        stopReason: "error",
        errorMessage: `400 orphaned tool calls: ${orphans.join(",")}`,
      });
    return reply(ctx);
  };
}

const roles = (messages: readonly AgentMessage[]) => messages.map((m) => m.role);
const systemCount = (m: readonly AgentMessage[]) => m.filter((x) => x.role === "system").length;

export async function gate02(): Promise<Record<string, unknown>> {
  let unhandled = 0;
  process.on("unhandledRejection", (reason) => {
    unhandled++;
    console.error("unhandledRejection", reason);
  });

  const evidence: Record<string, unknown> = {};

  // 1. Streaming + tool events project to Overseer operator events, including a failing tool.
  {
    const r = rig();
    const agent = newAgent(r);
    const projected: ProjectedEvent[] = [];
    agent.subscribe((event: AgentEvent) => void projected.push(...projectEvent(event)));
    r.faux.setResponses([
      fauxAssistantMessage(
        [
          fauxToolCall("lookup_fact", { topic: "pharmacy" }, { id: "call_fact" }),
          fauxToolCall("broken_tool", { topic: "taxi" }, { id: "call_broken" }),
        ],
        { stopReason: "toolUse" },
      ),
      strict((ctx) => {
        const results = ctx.messages.filter((m) => m.role === "toolResult");
        check(results.length === 2, "both tool results reach the model");
        check(
          results.some((m) => m.isError),
          "failing tool reaches the model as isError",
        );
        return fauxAssistantMessage([
          fauxText("The pharmacy closes at 20:30. Taxi booking is down."),
        ]);
      }),
    ]);
    await agent.prompt("When does the pharmacy close, and book me a taxi.");
    const kinds = projected.map((e) => (e.kind === "progress" ? `progress:${e.text}` : e.kind));
    const firstText = kinds.indexOf("assistant-text");
    check(kinds.includes("progress:Running lookup_fact"), "tool start projects to progress");
    check(kinds.includes("progress:broken_tool failed"), "tool failure projects to progress");
    const toolFinished = kinds.indexOf("progress:lookup_fact finished");
    check(toolFinished >= 0 && firstText > toolFinished, "text streams after the tool finishes");
    check(kinds.at(-1) === "completed", "run ends in completed");
    check(
      projected.filter((e) => e.kind === "assistant-text").length > 1,
      "text arrives as deltas",
    );
    evidence.projection = {
      kinds: [...new Set(kinds)],
      deltas: kinds.length - new Set(kinds).size,
    };

    // 4. Ledger-first rehydration: JSON round trip, a brand-new Agent, turn 2 uses turn 1's tool output.
    const ledger = JSON.stringify(agent.state.messages);
    const before = agent.state.messages;
    const agent2 = newAgent(r, JSON.parse(ledger) as AgentMessage[]);
    let turn2Context: TranscriptContext | undefined;
    r.faux.setResponses([
      strict((ctx) => {
        turn2Context = ctx;
        return fauxAssistantMessage([fauxText("Still 20:30.")]);
      }),
    ]);
    await agent2.prompt("Remind me, what time was that again?");
    check(turn2Context, "turn 2 reached the provider");
    const ctxMessages = turn2Context.messages as AgentMessage[];
    check(systemCount(ctxMessages) === systemCount(before), "rehydration adds no system message");
    check(
      JSON.stringify(getCurrentSystemMessage(ctxMessages)) ===
        JSON.stringify(getCurrentSystemMessage(before)),
      "replayed system prompt and tool declarations are identical",
    );
    const replayedResult = ctxMessages.find(
      (m) => m.role === "toolResult" && m.toolCallId === "call_fact",
    );
    check(
      JSON.stringify(replayedResult?.content ?? "").includes("20:30"),
      "turn 1 tool result is replayed in turn 2 context",
    );
    check(agent2.state.systemPrompt === KATE_PROMPT, "persona prompt survives rehydration");
    evidence.rehydration = {
      ledgerBytes: ledger.length,
      rolesSentOnTurn2: roles(ctxMessages),
      systemMessages: systemCount(ctxMessages),
    };
  }

  // 2. Steer while the slow tool runs: lands after the tool result, before the next model step.
  {
    const r = rig();
    const agent = newAgent(r);
    let toolDuration = 0;
    agent.subscribe((event: AgentEvent) => {
      if (event.type === "tool_execution_start" && event.toolName === "slow_check")
        setTimeout(
          () =>
            agent.steer({
              role: "user",
              content: "Actually forget the parcel, when does the pharmacy close?",
              timestamp: Date.now(),
            }),
          200,
        );
      if (event.type === "tool_execution_end") toolDuration = event.durationMs ?? 0;
    });
    let steeredContext: string[] = [];
    r.faux.setResponses([
      fauxAssistantMessage(
        [fauxToolCall("slow_check", { topic: "parcel 42" }, { id: "call_slow" })],
        {
          stopReason: "toolUse",
        },
      ),
      strict((ctx) => {
        steeredContext = roles(ctx.messages as AgentMessage[]);
        return fauxAssistantMessage([fauxText("The pharmacy closes at 20:30.")]);
      }),
    ]);
    const started = performance.now();
    await agent.prompt("Where is parcel 42?");
    const tail = steeredContext.slice(-3);
    check(
      JSON.stringify(tail) === JSON.stringify(["assistant", "toolResult", "user"]),
      `steer lands after the tool result (got ${tail.join(",")})`,
    );
    check(toolDuration >= 1400, "steer does not interrupt the running tool");
    check(r.faux.state.callCount === 2, "steer is delivered in the same run, no extra turn");
    evidence.steer = {
      contextRolesOnNextStep: steeredContext,
      toolDurationMs: Math.round(toolDuration),
      runMs: Math.round(performance.now() - started),
      interruptsRunningTool: false,
    };
  }

  // 3a. Abort mid-stream: tail is marked aborted, the agent is usable afterwards.
  {
    const r = rig(40);
    const agent = newAgent(r);
    let aborted = false;
    agent.subscribe((event: AgentEvent) => {
      if (
        !aborted &&
        event.type === "message_update" &&
        event.assistantMessageEvent.type === "text_delta"
      ) {
        aborted = true;
        agent.abort();
      }
    });
    r.faux.setResponses([
      fauxAssistantMessage([
        fauxText("Let me tell you a very long story about parcels. ".repeat(20)),
      ]),
    ]);
    await agent.prompt("Tell me a story.");
    const last = agent.state.messages.at(-1);
    check(last?.role === "assistant" && last.stopReason === "aborted", "stream abort marks tail");
    r.faux.setResponses([strict(() => fauxAssistantMessage([fauxText("Okay, short version.")]))]);
    await agent.prompt("Short version please.");
    const after = agent.state.messages.at(-1);
    check(after?.role === "assistant" && after.stopReason === "stop", "agent usable after abort");
    evidence.abortMidStream = { tailStopReason: "aborted", nextTurn: "ok" };
  }

  // 3b. Abort mid-tool: every tool call keeps a result, and a strict provider accepts the next turn.
  {
    const r = rig();
    const agent = newAgent(r);
    agent.subscribe((event: AgentEvent) => {
      if (event.type === "tool_execution_start") setTimeout(() => agent.abort(), 200);
    });
    r.faux.setResponses([
      fauxAssistantMessage(
        [fauxToolCall("slow_check", { topic: "parcel 7" }, { id: "call_cut" })],
        {
          stopReason: "toolUse",
        },
      ),
    ]);
    const started = performance.now();
    await agent.prompt("Where is parcel 7?");
    const abortMs = performance.now() - started;
    const orphans = orphanedToolCalls(agent.state.messages);
    const result = agent.state.messages.find((m) => m.role === "toolResult");
    r.faux.setResponses([strict(() => fauxAssistantMessage([fauxText("Sorry, I stopped.")]))]);
    await agent.prompt("Never mind.");
    const after = agent.state.messages.at(-1);
    check(abortMs < 1000, "abort cuts the 1.5 s tool short");
    check(orphans.length === 0, `no orphaned tool calls after abort (${orphans.join(",")})`);
    check(
      after?.role === "assistant" && after.stopReason === "stop",
      "strict provider accepts next turn",
    );
    evidence.abortMidTool = {
      abortMs: Math.round(abortMs),
      orphans: orphans.length,
      toolResultIsError: result?.role === "toolResult" ? result.isError : undefined,
      rolesAfterAbort: roles(agent.state.messages),
    };
  }

  await new Promise((resolve) => setTimeout(resolve, 50));
  check(unhandled === 0, `no unhandled rejections (saw ${unhandled})`);
  evidence.unhandledRejections = unhandled;
  return evidence;
}

if (import.meta.main) {
  console.log(JSON.stringify({ gate: "0.2", pass: true, evidence: await gate02() }, null, 2));
}
