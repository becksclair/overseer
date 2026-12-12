import { isDeepStrictEqual } from "node:util";
import { T3McpError, type T3McpClient } from "./mcp-client.ts";

/** The only worker policy Overseer launches. The model never chooses or widens it. */
export const CODING_WORKER_POLICY = {
  version: 1,
  kind: "coding",
  tools: ["Read", "Edit", "Write"],
} as const;

/** The project and provider the owner opted in to, from daemon configuration. */
export type CodingWorkerTarget = { projectId: string; instanceId: string; model: string };

/** Everything a job's later sends and stops depend on. Any change makes replay unsafe. */
export type CodingWorkerBinding = CodingWorkerTarget & { namespace: string };

/** Running until T3 reports a settled thread with no active run. */
export type CodingWorkerState = { status: string; running: boolean; latest?: string };

export interface CodingWorkerHost {
  /**
   * The worker binding T3 offers this client: its opaque worker namespace, which T3 checks on
   * every send and stop, and the configured target. Undefined unless T3 advertises the coding
   * policy for the configured instance.
   */
  binding(): Promise<CodingWorkerBinding | undefined>;
  /**
   * Launches without sending anything, and resolves only to a thread whose receipt and shell
   * match. A mismatched thread is left alone: it may not be ours.
   */
  launch(clientRequestId: string, title: string): Promise<string>;
  /** T3 deduplicates by clientRequestId, so resending the same id is a safe reconcile. */
  send(threadId: string, message: string, clientRequestId: string): Promise<void>;
  read(threadId: string): Promise<CodingWorkerState>;
  /** Asks T3 to stop the thread. Only a later read showing it settled proves it stopped. */
  interrupt(threadId: string, clientRequestId: string): Promise<void>;
}

/** The request may have taken effect; reconcile with the same client request id. */
export function isAmbiguousWorkerFailure(error: unknown): boolean {
  return error instanceof T3McpError && error.kind === "ambiguous";
}

const MAX_LATEST_CHARS = 4_000;
const SETTLED_STATUSES = new Set([
  "idle",
  "completed",
  "interrupted",
  "failed",
  "cancelled",
  "rolled_back",
]);

export function codingWorkerHost(
  client: Pick<T3McpClient, "call">,
  target: CodingWorkerTarget,
): CodingWorkerHost {
  const modelSelection = { instanceId: target.instanceId, model: target.model };
  return {
    async binding() {
      const { providers, workerNamespace } = await client.call<{
        providers?: { providerInstanceId?: string; workerPolicies?: unknown[] }[];
        workerNamespace?: unknown;
      }>("orchestrator_capabilities", {});
      const supported = providers?.some(
        (provider) =>
          provider.providerInstanceId === target.instanceId &&
          provider.workerPolicies?.some((policy) =>
            isDeepStrictEqual(policy, CODING_WORKER_POLICY),
          ),
      );
      if (!supported || typeof workerNamespace !== "string" || !workerNamespace) return;
      return { ...target, namespace: workerNamespace };
    },
    async launch(clientRequestId, title) {
      const receipt = await client.call<Record<string, unknown>>("t3_worker_launch", {
        clientRequestId,
        projectId: target.projectId,
        title,
        modelSelection,
        workerPolicy: CODING_WORKER_POLICY,
      });
      const { threadId } = receipt;
      if (typeof threadId !== "string" || !threadId)
        throw new T3McpError("t3_worker_launch: no thread in the receipt", "ambiguous");
      if (
        receipt.projectId !== target.projectId ||
        !isDeepStrictEqual(receipt.modelSelection, modelSelection) ||
        receipt.runtimeMode !== "approval-required" ||
        receipt.interactionMode !== "default" ||
        !isDeepStrictEqual(receipt.workerPolicy, CODING_WORKER_POLICY) ||
        typeof receipt.resumed !== "boolean"
      )
        throw new T3McpError("t3_worker_launch: the receipt differs from the request", "definite");
      const { thread } = await client.call<{
        thread?: {
          threadId?: unknown;
          projectId?: unknown;
          archived?: unknown;
          runCount?: unknown;
        };
      }>("t3_thread_read", { threadId, limit: 1 });
      if (
        thread?.threadId !== threadId ||
        thread.projectId !== target.projectId ||
        thread.archived !== false ||
        typeof thread.runCount !== "number" ||
        (!receipt.resumed && thread.runCount !== 0)
      )
        throw new T3McpError("t3_worker_launch: the thread differs from the receipt", "definite");
      return threadId;
    },
    async send(threadId, message, clientRequestId) {
      const ack = await client.call<{
        threadId?: unknown;
        messageId?: unknown;
        runId?: unknown;
        delivery?: unknown;
      }>("t3_thread_send", {
        threadId,
        message,
        clientRequestId,
        mode: "auto",
      });
      // An acknowledgement that does not name this thread's message and run proves nothing.
      if (
        ack.threadId !== threadId ||
        typeof ack.messageId !== "string" ||
        !ack.messageId ||
        !(ack.runId === null || (typeof ack.runId === "string" && ack.runId)) ||
        typeof ack.delivery !== "string" ||
        !ack.delivery
      )
        throw new T3McpError("t3_thread_send: unrecognized acknowledgement", "ambiguous");
    },
    async read(threadId) {
      const read = await client.call<{
        thread?: {
          threadId?: unknown;
          projectId?: unknown;
          status?: unknown;
          activeRunId?: unknown;
        };
        items?: { type?: string; text?: string | null }[];
      }>("t3_thread_read", { threadId, view: "activity", limit: 20 });
      // A read that does not name this thread in this project says nothing about it, not even
      // that it stopped.
      if (read.thread?.threadId !== threadId || read.thread.projectId !== target.projectId)
        throw new T3McpError(
          "t3_thread_read: the thread differs from the one asked for",
          "definite",
        );
      // Items are chronological even when the page is the newest one.
      const latest = read.items?.findLast(
        (item) => item.type === "assistant_message" && typeof item.text === "string",
      )?.text;
      const status = typeof read.thread?.status === "string" ? read.thread.status : "unknown";
      return {
        status,
        running: !SETTLED_STATUSES.has(status) || !!read.thread?.activeRunId,
        ...(latest ? { latest: latest.slice(0, MAX_LATEST_CHARS) } : {}),
      };
    },
    async interrupt(threadId, clientRequestId) {
      await client.call("t3_thread_interrupt", {
        threadId,
        clientRequestId,
        reason: "Cancelled from Overseer",
        stop: true,
      });
    },
  };
}
