import { T3McpError, type T3McpClient } from "./mcp-client.ts";
import { t3ModelSelectionSchema } from "./model-selection.ts";

/** The project and provider the owner opted in to, from daemon configuration. */
export type CodingWorkerTarget = { projectId: string; instanceId: string; model: string };

/** Provider availability can change without changing the owner of an existing thread. */
export type CodingWorkerBinding = CodingWorkerTarget & { namespace: string; canSend: boolean };

/** Running until T3 reports a settled thread with no active run. */
export type CodingWorkerState = { status: string; running: boolean; latest?: string };

export interface CodingWorkerHost {
  /** The current connection and target, provided T3 still permits the requested mode. */
  binding(): Promise<CodingWorkerBinding | undefined>;
  /**
   * Launches without sending anything, and resolves only to a thread whose receipt and shell
   * match. A mismatched thread is left alone: it may not be ours.
   */
  launch(clientRequestId: string, title: string): Promise<string>;
  /** Commit the send after checking the thread. T3 deduplicates the same clientRequestId. */
  send(
    threadId: string,
    message: string,
    clientRequestId: string,
    commit?: () => void,
  ): Promise<void>;
  read(threadId: string): Promise<CodingWorkerState>;
  /** Asks T3 to stop the thread. Only a later read showing it settled proves it stopped. */
  interrupt(threadId: string, clientRequestId: string): Promise<void>;
}

/** The request may have taken effect; reconcile with the same client request id. */
export function isAmbiguousWorkerFailure(error: unknown): boolean {
  return error instanceof T3McpError && error.kind === "ambiguous";
}

/** A deleted or changed thread can no longer be managed as this job. */
export class CodingThreadChanged extends T3McpError {
  constructor() {
    super("t3_thread_read: the thread differs from the coding target", "definite");
  }
}

const MODES = { runtimeMode: "full-access", interactionMode: "default" } as const;
const MAX_LATEST_CHARS = 4_000;
const TERMINAL_STATUSES = new Set([
  "completed",
  "interrupted",
  "failed",
  "cancelled",
  "rolled_back",
]);
const RUN_STATUSES = new Set([
  "preparing",
  "queued",
  "starting",
  "running",
  "waiting",
  ...TERMINAL_STATUSES,
]);
const DELIVERIES = new Set(["started", "queued", "steered", "restarted"]);

type Provider = {
  providerInstanceId: string;
  canRunChildTask: boolean;
  runtimeModes?: string[];
  models: { id: string }[];
  omittedModels?: number;
};

function isId(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

export function codingWorkerHost(
  client: Pick<T3McpClient, "call">,
  target: CodingWorkerTarget,
  namespace: string,
): CodingWorkerHost {
  const modelSelection = { instanceId: target.instanceId, model: target.model };

  /** False permits management only. An invalid T3 mode permits no operation. */
  async function canSend(search?: string): Promise<boolean | undefined> {
    const capabilities = await client.call<{
      runtimeMode: string;
      interactionMode: string;
      providers: Provider[];
    }>("orchestrator_capabilities", search ? { search } : {});
    if (
      capabilities.runtimeMode !== MODES.runtimeMode ||
      capabilities.interactionMode !== MODES.interactionMode ||
      !Array.isArray(capabilities.providers)
    )
      return;
    // Stock computes canRunChildTask from adapter availability, installation, health and auth.
    const entry = capabilities.providers.find(
      (candidate) =>
        candidate?.providerInstanceId === target.instanceId &&
        candidate.canRunChildTask === true &&
        (candidate.runtimeModes === undefined ||
          (Array.isArray(candidate.runtimeModes) &&
            candidate.runtimeModes.includes(MODES.runtimeMode))),
    );
    if (Array.isArray(entry?.models) && entry.models.some((model) => model?.id === target.model))
      return true;
    // Stock caps search at 200 characters. Check the complete id even on a truncated catalog.
    if (search === undefined && (entry?.omittedModels ?? 0) > 0)
      return canSend(target.model.slice(0, 200).trimEnd());
    return false;
  }

  // Stock launches omit the modes. Check the actual thread, including before later mutations.
  async function readThread(threadId: string, activity = false) {
    const { thread, items } = await client
      .call<{
        thread?: Record<string, unknown>;
        items?: { type?: string; text?: string | null }[];
      }>(
        "t3_thread_read",
        activity ? { threadId, view: "activity", limit: 20 } : { threadId, limit: 1 },
      )
      .catch((error: unknown) => {
        if (!(error instanceof T3McpError)) throw error;
        if (error.code === "thread_not_found") throw new CodingThreadChanged();
        if (error.kind === "definite" && error.unavailableReason) throw error;
        // A failed read cannot send a fresh instruction or settle an earlier attempt.
        throw new T3McpError(error.message, "definite", "unreachable");
      });
    if (
      thread?.threadId !== threadId ||
      thread.projectId !== target.projectId ||
      thread.providerInstanceId !== target.instanceId ||
      thread.model !== target.model ||
      thread.runtimeMode !== MODES.runtimeMode ||
      thread.interactionMode !== MODES.interactionMode ||
      thread.archived !== false ||
      thread.readOnly === true
    )
      throw new CodingThreadChanged();
    return { thread, items };
  }

  return {
    async binding() {
      if (!namespace.trim()) return;
      const available = await canSend();
      if (available !== undefined) return { ...target, namespace, canSend: available };
    },
    async launch(clientRequestId, title) {
      const receipt = await client.call("t3_thread_launch", {
        clientRequestId,
        projectId: target.projectId,
        title,
        modelSelection,
        ...MODES,
      });
      const { threadId } = receipt;
      if (!isId(threadId))
        throw new T3McpError("t3_thread_launch: no thread in the receipt", "ambiguous");
      const selection = t3ModelSelectionSchema.safeParse(receipt.modelSelection);
      if (
        receipt.projectId !== target.projectId ||
        !selection.success ||
        selection.data.instanceId !== target.instanceId ||
        selection.data.model !== target.model ||
        receipt.runId !== null ||
        receipt.status !== null
      )
        throw new T3McpError("t3_thread_launch: the receipt differs from the request", "definite");
      const { thread } = await readThread(threadId);
      if (
        thread.status !== "idle" ||
        thread.activeRunId !== null ||
        thread.latestRunId !== null ||
        thread.runCount !== 0
      )
        throw new T3McpError("t3_thread_launch: the thread is not empty and idle", "definite");
      return threadId;
    },
    async send(threadId, message, clientRequestId, commit) {
      await readThread(threadId);
      commit?.();
      const ack = await client.call("t3_thread_send", {
        threadId,
        message,
        clientRequestId,
        mode: "auto",
      });
      // Even queued sends identify their run. An unknown reply cannot prove delivery.
      if (
        ack.threadId !== threadId ||
        !isId(ack.messageId) ||
        !isId(ack.runId) ||
        typeof ack.status !== "string" ||
        !RUN_STATUSES.has(ack.status) ||
        typeof ack.delivery !== "string" ||
        !DELIVERIES.has(ack.delivery)
      )
        throw new T3McpError("t3_thread_send: unrecognized acknowledgement", "ambiguous");
    },
    async read(threadId) {
      const { thread, items } = await readThread(threadId, true);
      // Items are chronological even when the page is the newest one.
      const latest = items?.findLast(
        (item) => item.type === "assistant_message" && typeof item.text === "string",
      )?.text;
      const status = typeof thread.status === "string" ? thread.status : "unknown";
      return {
        status,
        running:
          (status !== "idle" && !TERMINAL_STATUSES.has(status)) || thread.activeRunId !== null,
        ...(latest ? { latest: latest.slice(0, MAX_LATEST_CHARS) } : {}),
      };
    },
    async interrupt(threadId, clientRequestId) {
      await readThread(threadId);
      const ack = await client.call("t3_thread_interrupt", {
        threadId,
        clientRequestId,
        reason: "Cancelled from Overseer",
        stop: true,
      });
      const idle = ack.status === "no_active_run" && ack.runId === null;
      const requested = ack.status === "interrupt_requested" && isId(ack.runId);
      if (ack.threadId !== threadId || !(idle || requested))
        throw new T3McpError("t3_thread_interrupt: unrecognized acknowledgement", "ambiguous");
    },
  };
}
