import { T3McpError, type T3McpClient } from "./mcp-client.ts";
import { t3ModelSelectionSchema } from "./model-selection.ts";

/** The project and provider the owner opted in to, from daemon configuration. */
export type CodingWorkerTarget = { projectId: string; instanceId: string; model: string };

/** Everything a job's later sends and stops depend on. Any change makes replay unsafe. */
export type CodingWorkerBinding = CodingWorkerTarget & { namespace: string };

/** Running until T3 reports a settled thread with no active run. */
export type CodingWorkerState = { status: string; running: boolean; latest?: string };

export interface CodingWorkerHost {
  /** The caller's connection identity and target, while T3 offers the configured model and mode. */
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

/** Leave a thread whose settings changed to its owner in T3. */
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

  async function availableProvider(search?: string) {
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
    return capabilities.providers.find(
      (candidate) =>
        candidate?.providerInstanceId === target.instanceId &&
        candidate.canRunChildTask === true &&
        (candidate.runtimeModes === undefined ||
          (Array.isArray(candidate.runtimeModes) &&
            candidate.runtimeModes.includes(MODES.runtimeMode))),
    );
  }

  // Stock launches omit the modes. Check the actual thread, including before later mutations.
  async function readThread(threadId: string, activity = false) {
    const { thread, items } = await client.call<{
      thread?: Record<string, unknown>;
      items?: { type?: string; text?: string | null }[];
    }>(
      "t3_thread_read",
      activity ? { threadId, view: "activity", limit: 20 } : { threadId, limit: 1 },
    );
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

  async function beforeMutation(threadId: string) {
    try {
      await readThread(threadId);
    } catch (error) {
      // A lost preflight read cannot have delivered a fresh instruction. Don't queue it for replay.
      if (error instanceof T3McpError && error.kind === "ambiguous")
        throw new T3McpError(error.message, "definite", "unreachable");
      throw error;
    }
  }

  return {
    async binding() {
      if (!namespace.trim()) return;
      const matches = (entry?: Provider) =>
        Array.isArray(entry?.models) && entry.models.some((model) => model?.id === target.model);
      let entry = await availableProvider();
      if (!matches(entry) && (entry?.omittedModels ?? 0) > 0) {
        // T3 caps search text at 200 characters. Always compare the complete model id.
        entry = await availableProvider(target.model.slice(0, 200).trimEnd());
      }
      if (matches(entry)) return { ...target, namespace };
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
      await beforeMutation(threadId);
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
      await beforeMutation(threadId);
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
