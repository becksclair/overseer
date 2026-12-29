import type { OperatorModelSelection, OperatorOptionValue } from "@overseer/operator-contract";
import { T3McpError, type T3McpClient } from "./mcp-client.ts";
import { t3ModelSelectionSchema } from "./model-selection.ts";

/** The project and provider the owner opted in to, from daemon configuration. */
export type CodingWorkerTarget = {
  projectId: string;
  instanceId: string;
  model: string;
  reasoningEffort?: "high";
};

/** Provider availability can change without changing the owner of an existing thread. */
export type CodingWorkerBinding = CodingWorkerTarget & { namespace: string; canSend: boolean };

export type CodingQuestion = {
  requestId: string;
  prompt?: string;
  questions?: Array<{
    id?: string;
    header?: string;
    question?: string;
    options?: Array<{ label: string; description?: string; value?: string; preview?: string }>;
    multiSelect?: boolean;
    minSelections?: number;
    allowCustomAnswer?: boolean;
  }>;
};
/** By the ID of the question. A list for one that takes several choices. */
export type CodingAnswers = Record<string, string | string[]>;

export async function pendingQuestionIds(client: Pick<T3McpClient, "call">, threadId: string) {
  const { requestIds, requests } = await client.call<{ requestIds?: unknown; requests?: unknown }>(
    "t3_pending_request",
    { action: "list", threadId },
  );
  const ids: unknown =
    requestIds ?? (Array.isArray(requests) ? requests.map((r) => r?.requestId) : undefined);
  // A question that is missing from the list counts as answered, so the list has to be whole.
  if (!Array.isArray(ids) || !ids.every(isId))
    throw new T3McpError("t3_pending_request: unrecognized list", "ambiguous");
  return ids;
}

/** A question can still be pending when the thread is not "waiting", such as with a message queued. */
const mayAsk = ({ status, pendingRequestCount }: Record<string, unknown>) =>
  status === "waiting" || (typeof pendingRequestCount === "number" && pendingRequestCount > 0);

/** Running until T3 reports a settled thread with no active run. */
export type CodingWorkerState = {
  status: string;
  running: boolean;
  latest?: string;
  /** All that are pending, also after the run. Left out if T3 does not say which are. */
  questions?: CodingQuestion[];
  /** The last run of the thread, if it had one. */
  runId?: string;
};

export type InterruptOnly = {
  runId: string;
  /** Runs once nothing but the request itself is left to do. */
  commit: () => void;
};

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
  /** `authorized` is asked last, just before the answer goes out. */
  answer?(
    threadId: string,
    requestId: string,
    answers: CodingAnswers,
    authorized: () => boolean,
  ): Promise<boolean>;
  /**
   * Asks T3 to stop the thread. Only a later read showing it settled proves it stopped. With
   * `only`, nothing is asked if that run is over or the owner has written to the thread themselves,
   * in T3 Code.
   */
  interrupt(threadId: string, clientRequestId: string, only?: InterruptOnly): Promise<void>;
}

/** The request may have taken effect; reconcile with the same client request id. */
export function isAmbiguousWorkerFailure(error: unknown): boolean {
  return error instanceof T3McpError && error.kind === "ambiguous";
}

/** A deleted, moved or changed thread can no longer be managed as this job. */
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
  models: { id: string; options?: { id: string; values: OperatorOptionValue[] }[] }[];
  omittedModels?: number;
};

function isId(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function readFailure(error: unknown): never {
  if (!(error instanceof T3McpError)) throw error;
  if (error.code === "thread_not_found") throw new CodingThreadChanged();
  if (error.kind === "definite" && error.unavailableReason) throw error;
  // A failed read cannot send a fresh instruction or settle an earlier attempt.
  throw new T3McpError(error.message, "definite", "unreachable");
}

export function codingWorkerHost(
  client: Pick<T3McpClient, "call">,
  target: CodingWorkerTarget,
  namespace: string,
): CodingWorkerHost {
  const { instanceId, model, reasoningEffort } = target;
  let launchOptions: OperatorModelSelection["options"] | undefined;

  function requireSupportedEffort() {
    if (reasoningEffort !== undefined && !launchOptions)
      throw new T3McpError("T3 does not offer the configured coding effort", "definite");
  }

  function matchesTarget(selection: unknown) {
    const parsed = t3ModelSelectionSchema.safeParse(selection);
    if (!parsed.success || parsed.data.instanceId !== instanceId || parsed.data.model !== model)
      return false;
    if (reasoningEffort === undefined) return true;
    // Even when the catalog is offline, management still requires the owner's exact effort.
    const efforts = parsed.data.options.filter(({ id }) => id === "reasoningEffort");
    if (efforts.length !== 1 || efforts[0]?.value !== reasoningEffort) return false;
    const tiers = parsed.data.options.filter(({ id }) => id === "serviceTier");
    if (!tiers.length) return !launchOptions?.some(({ id }) => id === "serviceTier");
    return tiers.length === 1 && tiers[0]?.value === "default";
  }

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
        candidate?.providerInstanceId === instanceId &&
        candidate.canRunChildTask === true &&
        (candidate.runtimeModes === undefined ||
          (Array.isArray(candidate.runtimeModes) &&
            candidate.runtimeModes.includes(MODES.runtimeMode))),
    );
    const selected = Array.isArray(entry?.models) && entry.models.find((m) => m?.id === model);
    if (selected) {
      if (reasoningEffort === undefined) return true;
      const descriptors = selected.options;
      if (!Array.isArray(descriptors)) return false;
      const supports = (id: string, value: string) => {
        const matches = descriptors.filter((option) => option?.id === id);
        const values = matches[0]?.values;
        return matches.length === 1 && Array.isArray(values) && values.includes(value);
      };
      if (!supports("reasoningEffort", reasoningEffort)) return false;
      launchOptions = [{ id: "reasoningEffort", value: reasoningEffort }];
      if (supports("serviceTier", "default"))
        launchOptions.push({ id: "serviceTier", value: "default" });
      return true;
    }
    // Stock caps search at 200 characters. Check the complete id even on a truncated catalog.
    if (search === undefined && (entry?.omittedModels ?? 0) > 0)
      return canSend(model.slice(0, 200).trimEnd());
    return false;
  }

  // Stock launches omit the modes. Check the actual thread, including before later mutations.
  async function readThread(threadId: string, activity = false) {
    const { thread, items } = await client
      .call<{
        thread?: Record<string, unknown>;
        items?: { type?: string; runId?: string | null; text?: string | null }[];
      }>(
        "t3_thread_read",
        activity ? { threadId, view: "activity", limit: 20 } : { threadId, limit: 1 },
      )
      .catch(readFailure);
    if (
      thread?.threadId !== threadId ||
      thread.projectId !== target.projectId ||
      thread.providerInstanceId !== instanceId ||
      thread.model !== model ||
      thread.runtimeMode !== MODES.runtimeMode ||
      thread.interactionMode !== MODES.interactionMode ||
      thread.archived !== false ||
      thread.readOnly === true ||
      // The work continues on another machine, so this copy's status proves nothing about it.
      thread.movedTo !== undefined
    )
      throw new CodingThreadChanged();
    if (reasoningEffort !== undefined) {
      // Stock thread reads omit options. With only a thread id, configure is read-only.
      const config = await client.call("t3_thread_configure", { threadId }).catch(readFailure);
      if (
        config.threadId !== threadId ||
        config.runtimeMode !== MODES.runtimeMode ||
        config.interactionMode !== MODES.interactionMode ||
        !matchesTarget(config.modelSelection)
      )
        throw new CodingThreadChanged();
    }
    return { thread, items };
  }

  async function question(threadId: string, requestId: string) {
    const reply = await client.call<CodingQuestion>("t3_pending_request", {
      action: "read",
      threadId,
      requestId,
    });
    if (reply.requestId !== undefined && reply.requestId !== requestId)
      throw new CodingThreadChanged();
    return { ...reply, requestId };
  }

  /** Nothing if T3 does not say which are pending. How the run stands can be told all the same. */
  async function pendingQuestions(thread: Record<string, unknown>, threadId: string) {
    if (!mayAsk(thread)) return thread.pendingRequestCount === 0 ? [] : undefined;
    try {
      const ids = await pendingQuestionIds(client, threadId);
      return await Promise.all(ids.map((id) => question(threadId, id)));
    } catch (error) {
      if (!isAmbiguousWorkerFailure(error)) throw error;
    }
  }

  /** Whether the owner has written to a thread themselves. What Overseer sends is from an agent. */
  async function readMessages(threadId: string, isNewestOnly = false) {
    let beforePosition: number | undefined;
    for (;;) {
      const { thread, items, earlierPosition } = await client
        .call<{
          thread?: Record<string, unknown>;
          items?: { type?: string; createdBy?: string }[];
          earlierPosition?: number | null;
        }>("t3_thread_read", {
          threadId,
          view: "messages",
          limit: 100,
          maxCharsPerItem: 1,
          ...(beforePosition !== undefined && { beforePosition }),
        })
        .catch(readFailure);
      const hasOwner = !!items?.some(
        (item) => item.type === "user_message" && item.createdBy === "user",
      );
      if (
        hasOwner ||
        isNewestOnly ||
        !items?.length ||
        typeof earlierPosition !== "number" ||
        // The next page has to be an earlier one.
        earlierPosition >= (beforePosition ?? Infinity)
      )
        return { thread, hasOwner };
      beforePosition = earlierPosition;
    }
  }

  return {
    async binding() {
      launchOptions = undefined;
      if (!namespace.trim()) return;
      const available = await canSend();
      if (available !== undefined) return { ...target, namespace, canSend: available };
    },
    async launch(clientRequestId, title) {
      requireSupportedEffort();
      const receipt = await client.call("t3_thread_launch", {
        clientRequestId,
        projectId: target.projectId,
        title,
        modelSelection: { instanceId, model, ...(launchOptions && { options: launchOptions }) },
        ...MODES,
      });
      const { threadId } = receipt;
      if (!isId(threadId))
        throw new T3McpError("t3_thread_launch: no thread in the receipt", "ambiguous");
      if (
        receipt.projectId !== target.projectId ||
        !matchesTarget(receipt.modelSelection) ||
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
      requireSupportedEffort();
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
        (item) =>
          item.type === "assistant_message" &&
          isId(item.runId) &&
          item.runId === thread.latestRunId &&
          typeof item.text === "string",
      )?.text;
      const status = typeof thread.status === "string" ? thread.status : "unknown";
      const questions = await pendingQuestions(thread, threadId);
      return {
        status,
        ...(questions && { questions }),
        running:
          (status !== "idle" && !TERMINAL_STATUSES.has(status)) || thread.activeRunId !== null,
        ...(latest && {
          latest:
            latest.length > MAX_LATEST_CHARS
              ? `${latest.slice(0, MAX_LATEST_CHARS)}…\n\nThis is only the beginning. The rest is in T3 Code.`
              : latest,
        }),
        ...(isId(thread.latestRunId) && { runId: thread.latestRunId }),
      };
    },
    async answer(threadId, requestId, answers, authorized) {
      const { thread } = await readThread(threadId);
      if (!mayAsk(thread) || !(await pendingQuestionIds(client, threadId)).includes(requestId))
        return false;
      const { questions } = await question(threadId, requestId);
      if (
        !questions?.length ||
        questions.length !== Object.keys(answers).length ||
        !questions.every(({ id }) => isId(id) && Object.hasOwn(answers, id)) ||
        !authorized()
      )
        return false;
      await client.call("t3_pending_request", { action: "respond", threadId, requestId, answers });
      return true;
    },
    async interrupt(threadId, clientRequestId, only) {
      if (only && (await readMessages(threadId)).hasOwner) return;
      await readThread(threadId);
      if (only) {
        // T3 stops whatever runs when it gets the request, even if that names an earlier run.
        const { thread, hasOwner } = await readMessages(threadId, true);
        if (hasOwner || thread?.activeRunId === null || thread?.latestRunId !== only.runId) return;
        only.commit();
      }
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
