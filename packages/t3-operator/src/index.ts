import { createHash } from "node:crypto";
import { constants, copyFile, mkdir, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, sep } from "node:path";
import {
  type OperatorCatalog,
  type OperatorDeletionResult,
  type OperatorOptionValue,
  type OperatorModelSelection,
  type OperatorTarget,
  type ProblemReportLaunch,
  modelChoice,
  operatorUnavailableReason,
} from "@overseer/operator-contract";
import { isOperatorReasoningOption, type OperatorModelChoice } from "@overseer/protocol";
import { T3McpClient, T3McpError } from "./mcp-client.ts";
import {
  findRegisteredProject,
  reportProject,
  reportWorkspaceStrategy,
  savedDefaultModel,
} from "./problem-report.ts";
import { readThreadModelSelection } from "./model-selection.ts";
import { uploadAttachments } from "./upload.ts";
import { codingWorkerHost, type CodingWorkerHost, type CodingWorkerTarget } from "./worker-host.ts";

export * from "./credential.ts";
export * from "./mcp-client.ts";
export * from "./display.ts";
export * from "./worker-host.ts";

/** A known project or workspace conflict cannot be reconciled by retrying the same binding. */
export class CodingTargetRejected extends Error {}

/** Where a moved thread continues. The copy left here keeps an out-of-date status. */
export type T3MovedTo = { environmentId: string; label: string; threadId: string };

export interface T3ReadOnlyInspector {
  /** The newest first. `titleContains` is a search that T3 does itself. */
  listThreads(input?: { limit?: number; projectId?: string; titleContains?: string }): Promise<{
    threads: Array<{
      threadId: string;
      projectId?: string;
      title: string;
      status: string;
      latestRunId?: string | null;
      pendingRequestCount?: number;
      archived?: boolean;
      settled?: boolean;
      movedTo?: T3MovedTo;
      updatedAt?: string;
    }>;
    /** Where the rest begins, if there is more. */
    nextCursor?: number | null;
  }>;
  readThreadActivity(
    threadId: string,
    limit?: number,
  ): Promise<{
    thread: {
      threadId: string;
      title: string;
      status: string;
      latestRunId?: string | null;
      activeRunId?: string | null;
      pendingBackgroundTasks?: unknown[];
      blockedOnThreadWait?: boolean;
      pendingRequestCount?: number;
      archived?: boolean;
      settled?: boolean;
      movedTo?: T3MovedTo;
      updatedAt?: string;
    };
    items: Array<{
      itemId: string;
      type: string;
      status?: string;
      title?: string | null;
      text?: string | null;
      runId?: string | null;
      updatedAt?: string;
      /** `text` is only its beginning. `readItemText` has all of it. */
      textTruncated?: boolean;
    }>;
  }>;
  /** The whole text of an item. One that lacks this has only its beginning. */
  readItemText?(threadId: string, itemId: string): Promise<string>;
  listPendingQuestions(threadId: string): Promise<{ requestIds: string[] }>;
  readPendingQuestion(
    threadId: string,
    requestId: string,
  ): Promise<{
    prompt?: string;
    questions?: Array<{ question?: string; options?: Array<{ label?: string }> }>;
  }>;
}

/** The most of one item that T3 gives at once. */
const MAX_ITEM_CHARS = 20_000;

function reason(error: unknown): string {
  if (error instanceof Error) return error.message;
  return typeof error === "string" ? error : (JSON.stringify(error) ?? "Unknown T3 error");
}

const isAmbiguous = (error: unknown) => error instanceof T3McpError && error.kind === "ambiguous";

/** Retry a request that is safe to repeat (it carries T3's idempotency key) after ambiguity. */
async function retryAmbiguous<T>(request: () => Promise<T>, attempts = 3): Promise<T> {
  let ambiguous: unknown;
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await request();
    } catch (error) {
      // A T3 that stopped answering cannot say whether the earlier attempt reached it.
      if (ambiguous !== undefined && !isAmbiguous(error) && operatorUnavailableReason(error))
        throw ambiguous;
      if (!isAmbiguous(error) || attempt >= attempts) throw error;
      ambiguous = error;
      await Bun.sleep(250 * attempt);
    }
  }
}

type ThreadShell = {
  threadId: string;
  projectId: string;
  status: string;
  latestRunId?: string | null;
  activeRunId?: string | null;
  runCount?: number;
  pendingRequestCount?: number;
  pendingBackgroundTasks?: unknown[];
  blockedOnThreadWait?: boolean;
  archived?: boolean;
  settled?: boolean;
};
const SETTLED_THREAD_STATUSES = new Set([
  "idle",
  "completed",
  "interrupted",
  "failed",
  "cancelled",
  "rolled_back",
]);
/** Whether work is still outstanding: a run, background work, a thread wait or a question. */
export function threadIsBusy(
  thread: Pick<
    ThreadShell,
    | "status"
    | "activeRunId"
    | "pendingBackgroundTasks"
    | "blockedOnThreadWait"
    | "pendingRequestCount"
  >,
): boolean {
  return (
    !SETTLED_THREAD_STATUSES.has(thread.status) ||
    !!thread.activeRunId ||
    (thread.pendingBackgroundTasks?.length ?? 0) > 0 ||
    thread.blockedOnThreadWait === true ||
    (thread.pendingRequestCount ?? 0) > 0
  );
}

const isNotFound = (error: unknown) =>
  error instanceof T3McpError && error.kind === "definite" && /not.?found/iu.test(error.message);

export type T3OperatorManagerOptions = {
  client: T3McpClient;
  projectId: string;
  onError?: (error: unknown) => void;
  /** Poll interval for deferred hang-up settles. */
  settlePollMs?: number;
};

export class T3OperatorManager {
  readonly projectId: string;
  readonly #client: T3McpClient;
  readonly #options: T3OperatorManagerOptions;
  readonly #settling = new Set<string>();

  constructor(options: T3OperatorManagerOptions) {
    if (!options.projectId) throw new Error("T3 project id is required");
    this.projectId = options.projectId;
    this.#client = options.client;
    this.#options = options;
  }

  async #shell(threadId: string): Promise<ThreadShell> {
    return (
      await this.#client.call<{ thread: ThreadShell }>("t3_thread_read", { threadId, limit: 1 })
    ).thread;
  }

  /** Resolve both workspaces under the same sign-in that will receive the job. */
  async codingWorkerHost(target: CodingWorkerTarget): Promise<CodingWorkerHost> {
    if (target.projectId === this.projectId)
      throw new CodingTargetRejected("Coding workers cannot run in the operator project");
    const client = await this.#client.bindSignIn();
    const workspace = async (projectId: string) => {
      const project = await client
        .call<{ id: string; workspaceRoot: string }>("t3_project_read", { projectId })
        .catch((error: unknown) => {
          // Stock rejects a missing project as invalid_request. An outage is still retryable.
          if (
            error instanceof T3McpError &&
            error.kind === "definite" &&
            error.code === "invalid_request"
          )
            throw new CodingTargetRejected("T3 rejected the configured project");
          throw error;
        });
      if (project.id !== projectId || !isAbsolute(project.workspaceRoot))
        throw new CodingTargetRejected("T3 returned an unexpected project");
      const directory = await realpath(project.workspaceRoot).catch(
        (error: NodeJS.ErrnoException) => {
          if (error.code === "ENOENT" || error.code === "ENOTDIR" || error.code === "ELOOP")
            throw new CodingTargetRejected("The configured project workspace no longer resolves");
          throw error;
        },
      );
      return join(directory, sep);
    };
    const [operator, coding] = await Promise.all([
      workspace(this.projectId),
      workspace(target.projectId),
    ]);
    if (operator.startsWith(coding) || coding.startsWith(operator))
      throw new CodingTargetRejected("Coding workers cannot share the operator workspace");
    const identity = createHash("sha256")
      .update(JSON.stringify([client.identity, coding]))
      .digest("hex");
    return codingWorkerHost(client, target, `stock:full-access:${identity}`);
  }

  /** Strict read-only inspection facade for T3 thread co-presence (cannot approve or mutate). */
  readOnlyInspector(): T3ReadOnlyInspector {
    return {
      listThreads: (input = {}) =>
        this.#client.call("t3_thread_list", {
          limit: Math.min(50, Math.max(1, input.limit ?? 20)),
          ...(input.projectId ? { projectId: input.projectId } : { allProjects: true }),
          ...(input.titleContains && { titleContains: input.titleContains }),
        }),
      readThreadActivity: (threadId, limit = 20) =>
        this.#client.call("t3_thread_read", {
          threadId,
          view: "activity",
          limit: Math.min(50, Math.max(1, limit)),
        }),
      readItemText: async (threadId, itemId) => {
        let text = "";
        for (let textOffset = 0; ;) {
          const { items } = await this.#client.call<{
            items?: Array<{ text?: string | null; nextTextOffset?: number }>;
          }>("t3_thread_read", {
            threadId,
            view: "activity",
            itemId,
            textOffset,
            maxCharsPerItem: MAX_ITEM_CHARS,
          });
          const [part] = items ?? [];
          text += part?.text ?? "";
          const next = part?.nextTextOffset ?? 0;
          if (next <= textOffset) return text;
          textOffset = next;
        }
      },
      listPendingQuestions: async (threadId) => {
        const res = await this.#client.call<{
          requestIds?: string[];
          requests?: Array<{ requestId?: string }>;
        }>("t3_pending_request", {
          action: "list",
          threadId,
        });
        const ids = Array.isArray(res.requestIds)
          ? res.requestIds
          : (res.requests ?? []).map((r) => r.requestId).filter((id): id is string => Boolean(id));
        return { requestIds: ids };
      },
      readPendingQuestion: (threadId, requestId) =>
        this.#client.call("t3_pending_request", {
          action: "read",
          threadId,
          requestId,
        }),
    };
  }

  /** Reads the operator project, so it throws as any call does while T3 Code does not answer. */
  async probe(): Promise<void> {
    await this.#client.call("t3_project_read", { projectId: this.projectId });
  }

  async deleteTarget(target: OperatorTarget): Promise<OperatorDeletionResult> {
    if (target.projectId !== this.projectId)
      return {
        kind: "failed",
        target,
        phase: "pre-delete",
        reason: "Recorded operator thread belongs to a different T3 project",
      };
    try {
      await retryAmbiguous(() =>
        this.#client.call("t3_thread_organize", { action: "archive", threadId: target.threadId }),
      );
    } catch (error) {
      if (!isNotFound(error))
        return {
          kind: isAmbiguous(error) ? "indeterminate" : "failed",
          target,
          phase: "delete",
          reason: reason(error),
        };
    }
    try {
      const shell = await this.#shell(target.threadId);
      return shell.archived === true
        ? { kind: "verified-absent", target }
        : { kind: "failed", target, phase: "verify", reason: "T3 thread is not archived" };
    } catch (error) {
      if (isNotFound(error)) return { kind: "verified-absent", target };
      return { kind: "indeterminate", target, phase: "verify", reason: reason(error) };
    }
  }

  settleWhenIdle(target: OperatorTarget): void {
    if (this.#settling.has(target.threadId)) return;
    this.#settling.add(target.threadId);
    const interval = this.#options.settlePollMs ?? 5_000;
    const deadline = Date.now() + 6 * 60 * 60_000;
    const attempt = async () => {
      try {
        const shell = await this.#shell(target.threadId);
        if (shell.settled || shell.archived) return this.#settling.delete(target.threadId);
        if (!threadIsBusy(shell)) {
          await this.#client.call("t3_thread_organize", {
            action: "settle",
            threadId: target.threadId,
          });
          return this.#settling.delete(target.threadId);
        }
      } catch (error) {
        if (isNotFound(error)) return this.#settling.delete(target.threadId);
        this.#options.onError?.(error);
      }
      if (Date.now() > deadline) return this.#settling.delete(target.threadId);
      setTimeout(() => void attempt(), interval).unref?.();
    };
    void attempt();
  }

  async reportDefaultModel(): Promise<OperatorModelChoice> {
    const selection = await savedDefaultModel(await reportProject(this.#client));
    if (!selection)
      throw new Error("Choose a model for this report; T3 has no default thread model");
    return modelChoice(selection);
  }

  async launchProblemReport(
    input: ProblemReportLaunch,
  ): Promise<{ threadId: string; link: string }> {
    const project = await reportProject(this.#client);
    const workspaceStrategy = await reportWorkspaceStrategy(project.workspaceRoot);
    const modelSelection = input.choice
      ? await this.#applyModelChoice(await savedDefaultModel(project), input.choice)
      : undefined;
    let message = input.message;
    const files = input.images.map(({ name, mime, dataBase64 }) => ({
      filename: name,
      mime,
      bytes: Buffer.from(dataBase64, "base64"),
    }));
    // T3 allows 120,000 characters in a first message. Keep longer sessions complete and private.
    if (message.length > 120_000) {
      files.push({
        filename: "overseer-report.txt",
        mime: "text/plain",
        bytes: Buffer.from(message),
      });
      message =
        "Read overseer-report.txt in full. It contains the report, requested workflow and session evidence.";
    }
    input.assertCurrent?.();
    const attachments = await uploadAttachments(this.#client, files);
    const result = await retryAmbiguous(async () => {
      input.assertCurrent?.();
      return this.#client.call<{ projectId: string; threadId: string; link: string }>(
        "t3_thread_launch",
        {
          clientRequestId: `overseer-report:${input.requestId}`,
          projectId: project.id,
          title: input.title,
          interactionMode: "default",
          message,
          workspaceStrategy,
          ...(modelSelection ? { modelSelection } : {}),
          ...(attachments.length ? { attachments } : {}),
        },
      );
    });
    if (result.projectId !== project.id || !result.threadId || !result.link)
      throw new Error("T3 did not return the report thread in the Overseer source project");
    return { threadId: result.threadId, link: result.link };
  }

  async #applyModelChoice(
    selection: OperatorModelSelection | undefined,
    choice: OperatorModelChoice,
  ) {
    const provider = (await this.catalog()).providers.find(
      (p) => p.instanceId === choice.instanceId,
    );
    let model = provider?.models.find((m) => m.id === choice.model);
    if (!model && provider?.omittedModels) {
      const matches = await this.catalog(choice.model);
      model = matches.providers
        .find((p) => p.instanceId === choice.instanceId)
        ?.models.find((m) => m.id === choice.model);
    }
    if (!model) throw new Error("This model is no longer available");
    const sameModel =
      choice.instanceId === selection?.instanceId && choice.model === selection?.model;
    const effort = model.options.find((option) => isOperatorReasoningOption(option.id));
    const value = effort?.values.find((candidate) => String(candidate) === choice.effort);
    if (choice.effort !== undefined && value === undefined)
      throw new Error("Unsupported reasoning effort");
    const options = (selection?.options ?? []).filter(
      (option) =>
        !isOperatorReasoningOption(option.id) &&
        (sameModel ||
          (choice.instanceId === selection?.instanceId &&
            model.options.some(
              (supported) => supported.id === option.id && supported.values.includes(option.value),
            ))),
    );
    if (effort && value !== undefined) {
      options.push({ id: effort.id, value });
    }
    return { instanceId: choice.instanceId, model: choice.model, options };
  }

  async threadModel(threadId: string, choice?: OperatorModelChoice): Promise<OperatorModelChoice> {
    let selection = await readThreadModelSelection(this.#client, threadId);
    if (choice) {
      await this.#client.call("t3_thread_configure", {
        threadId,
        modelSelection: await this.#applyModelChoice(selection, choice),
      });
      try {
        selection = await readThreadModelSelection(this.#client, threadId);
      } catch (error) {
        // T3 acknowledged the exact selection above. A failed refresh cannot undo that write.
        this.#options.onError?.(error);
        return choice;
      }
    }
    return modelChoice(selection);
  }

  async catalog(search?: string): Promise<OperatorCatalog> {
    // T3 accepts at most 200 characters, while model ids can be longer.
    const query = search?.trim().slice(0, 200).trimEnd();
    const capabilities = await this.#client.call<{
      providers?: Array<{
        providerInstanceId: string;
        displayName?: string | null;
        driverKind?: string;
        omittedModels?: number;
        models?: Array<{
          id: string;
          label?: string;
          favorite?: boolean | null;
          options?: Array<{
            id: string;
            values: OperatorOptionValue[];
            default?: OperatorOptionValue;
          }>;
        }>;
        constraints?: string[];
      }>;
    }>("orchestrator_capabilities", query ? { search: query } : {});
    return {
      providers: (capabilities.providers ?? [])
        .filter(
          (provider) =>
            !(provider.constraints ?? []).some((constraint) => /disabled/iu.test(constraint)) &&
            ((provider.models?.length ?? 0) > 0 || (provider.omittedModels ?? 0) > 0),
        )
        .map((provider) => ({
          instanceId: provider.providerInstanceId,
          displayName: provider.displayName ?? provider.providerInstanceId,
          driverKind: provider.driverKind,
          omittedModels: provider.omittedModels,
          models: (provider.models ?? []).map((model) => {
            const options = (model.options ?? []).map((option) =>
              option.default === undefined
                ? { id: option.id, values: option.values }
                : { id: option.id, values: option.values, default: option.default },
            );
            return model.favorite === true
              ? { id: model.id, label: model.label ?? model.id, favorite: true as const, options }
              : { id: model.id, label: model.label ?? model.id, options };
          }),
        })),
    };
  }
}

/** Only provision skills inside the operator workspace, even when the user shares a skills folder. */
export async function operatorSkillsDirectory(workspaceRoot: string) {
  const root = await realpath(workspaceRoot);
  if (root === (await realpath(homedir()))) return;
  let directory = root;
  for (const name of [".agents", "skills"]) {
    directory = join(directory, name);
    await mkdir(directory, { recursive: true, mode: 0o700 });
    if ((await realpath(directory)) !== directory) return;
  }
  return directory;
}

/** Seed the authoring skill for new and existing operator projects, preserving local edits. */
export async function ensureLearningSkill(
  workspaceRoot: string,
  source: URL | string = new URL("../skills/kate-learn/SKILL.md", import.meta.url),
): Promise<void> {
  const skills = await operatorSkillsDirectory(workspaceRoot);
  if (!skills) throw new Error("Learning skills require a project-local skills directory");
  const directory = join(skills, "kate-learn");
  await mkdir(directory, { recursive: true, mode: 0o700 });
  if ((await realpath(directory)) !== directory)
    throw new Error("Learning skills require a project-local kate-learn directory");
  await copyFile(source, join(directory, "SKILL.md"), constants.COPYFILE_EXCL).catch(
    (error: { code?: string }) => {
      if (error.code !== "EEXIST") throw error;
    },
  );
}

/** Find the T3 project rooted at `workspaceRoot`, creating it if absent. */
export async function ensureT3OperatorProject(
  client: T3McpClient,
  workspaceRootInput: string,
  title = "Overseer",
): Promise<string> {
  await mkdir(workspaceRootInput, { recursive: true, mode: 0o700 });
  // T3 registers the canonical folder; compare against the same form.
  const workspaceRoot = await realpath(workspaceRootInput);
  const existing = await findRegisteredProject(client, workspaceRoot);
  if (existing) return existing.id;
  const created = await client.call<{ projectId?: string; id?: string }>("t3_project_create", {
    title,
    workspaceRoot,
    createWorkspaceRootIfMissing: true,
  });
  const projectId = created.projectId ?? created.id;
  if (!projectId) throw new Error("T3 did not return the created project id");
  return projectId;
}
