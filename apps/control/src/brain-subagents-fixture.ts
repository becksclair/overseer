import type {
  OperatorAction,
  OperatorContract,
  OperatorDispatchContext,
  OperatorEvent,
  OperatorResult,
} from "@overseer/operator-contract";
import type { Sources } from "@overseer/protocol";
import type { SubagentBrainFactory } from "./brain-subagents.ts";

/** Lightweight deterministic fake Brain operator for subagent coordinator tests. */
export function makeFakeBrainFactory(
  handler: (
    agentId: string,
    prompt: string,
    turn: number,
    tools?: OperatorDispatchContext["tools"],
    /** Ends with the turn. The real loop gives it to every call of a tool. */
    signal?: AbortSignal,
  ) => Promise<string> | string,
  sources?: Sources,
): SubagentBrainFactory & {
  discarded: string[];
  created: string[];
  commandIds: string[];
  replayed: string[];
  restored: Map<string, number>;
} {
  const discarded: string[] = [];
  const created: string[] = [];
  const commandIds: string[] = [];
  const replayed: string[] = [];
  const restored = new Map<string, number>();
  return {
    discarded,
    created,
    commandIds,
    replayed,
    restored,
    async createSubagent(agentId, model, _systemPrompt, options) {
      let turn = 0;
      /**
       * Stops the turn under way. As on the real loop, none of its tools can be called any more. A
       * call that had begun goes on here unless it was given the signal, where the real loop cuts it
       * off.
       */
      let stop = new AbortController();
      let listeners: ((event: OperatorEvent) => void)[] = [];
      let closed = false;

      const emit = (event: OperatorEvent) => {
        for (const fn of listeners) fn(event);
      };

      const threadId = `subagent:${agentId}`;
      created.push(agentId);
      // Like Pi: a reopened thread restores its transcript and the command IDs it admitted, and
      // answers a repeated command ID as accepted without running it.
      const history = options?.transcripts?.load(threadId) ?? [];
      restored.set(agentId, history.filter(({ kind }) => kind === "message").length);
      const admitted = new Set(
        history.flatMap((record) => {
          const commandId = (JSON.parse(record.payload) as { commandId?: string }).commandId;
          return commandId ? [commandId] : [];
        }),
      );
      let eventSeq = 0;
      const operator: OperatorContract = {
        target: { projectId: "overseer:brain", threadId, model },
        async reconcile() {
          return undefined;
        },
        async dispatch(
          action: OperatorAction,
          context?: OperatorDispatchContext,
        ): Promise<OperatorResult> {
          if (closed) return { kind: "rejected", commandId: action.commandId, reason: "closed" };
          if (action.kind === "abort") {
            stop.abort();
            queueMicrotask(() =>
              emit({ kind: "cancelled", eventId: `ev-${++eventSeq}`, threadId }),
            );
            return { kind: "accepted", commandId: action.commandId };
          }
          if (action.kind !== "prompt") {
            return { kind: "rejected", commandId: action.commandId, reason: "unsupported" };
          }
          if (admitted.has(action.commandId)) {
            replayed.push(action.commandId);
            return { kind: "accepted", commandId: action.commandId };
          }
          admitted.add(action.commandId);
          commandIds.push(action.commandId);
          turn += 1;
          const currentTurn = turn;
          const { signal } = (stop = new AbortController());
          const given = context?.tools;
          const tools: typeof given = given && {
            ...given,
            async invoke(name, args, call) {
              signal.throwIfAborted();
              return given.invoke(name, args, call);
            },
          };
          const { commandId } = action;
          const message = { role: "user", content: action.text };
          for (const [kind, payload] of [
            ["admission", { commandId, eligible: false, message }],
            ["message", { commandId, message }],
          ] as const)
            options?.transcripts?.commit(threadId, { kind, payload: JSON.stringify(payload) });
          queueMicrotask(async () => {
            try {
              const reply = await handler(agentId, action.text, currentTurn, tools, signal);
              if (signal.aborted) return;
              options?.transcripts?.commit(threadId, {
                kind: "message",
                payload: JSON.stringify({ message: { role: "assistant", content: reply } }),
                capture: { role: "assistant", text: reply, sources: [] },
              });
              emit({
                kind: "assistant-text",
                eventId: `ev-${++eventSeq}`,
                threadId,
                messageID: `msg-${currentTurn}`,
                text: reply,
                ...(sources && { sources }),
                finalized: true,
              });
              emit({ kind: "completed", eventId: `ev-${++eventSeq}`, threadId });
            } catch (error) {
              if (signal.aborted) return;
              emit({
                kind: "failed",
                eventId: `ev-${++eventSeq}`,
                threadId,
                message: error instanceof Error ? error.message : String(error),
              });
            }
          });
          return { kind: "accepted", commandId: action.commandId };
        },
        async events(signal) {
          const queue: OperatorEvent[] = [];
          let wake: (() => void) | undefined;
          const push = (event: OperatorEvent) => {
            queue.push(event);
            wake?.();
          };
          listeners.push(push);
          signal?.addEventListener("abort", () => wake?.(), { once: true });
          return (async function* () {
            try {
              for (;;) {
                while (queue.length > 0) yield queue.shift()!;
                if (signal?.aborted) break;
                await new Promise<void>((resolve) => {
                  wake = resolve;
                });
                wake = undefined;
              }
            } finally {
              listeners = listeners.filter((l) => l !== push);
            }
          })();
        },
      };
      return operator;
    },
    async discard(operator) {
      discarded.push(operator.target.threadId);
    },
  };
}
