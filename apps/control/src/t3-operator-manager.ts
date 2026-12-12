import { existsSync } from "node:fs";
import { lstat, readlink, stat, symlink, unlink } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import type { OperatorModelChoice } from "@overseer/protocol";
import { dedicatedCodingHost, type WorkerConnection } from "./t3-coding-host.ts";
import {
  OperatorUnavailableError,
  operatorUnavailableReason,
  type OperatorAvailability,
  type OperatorContract,
  type OperatorDeletionResult,
  type OperatorManagerContract,
  type OperatorModelSelection,
  type OperatorTarget,
  type OperatorThreadMode,
  type ProblemReportLaunch,
} from "@overseer/operator-contract";
import {
  T3CredentialError,
  T3McpClient,
  T3OperatorManager,
  defaultT3CredentialPath,
  ensureLearningSkill,
  ensureT3OperatorProject,
  operatorSkillsDirectory,
  readT3Credential,
  t3AccessToken,
  type CodingWorkerHost,
  type CodingWorkerTarget,
  type T3ReadOnlyInspector,
} from "@overseer/t3-operator";

/** Expose the shipped skill to this project's agents while preserving user-owned skills. */
export async function provisionMusicSkill(
  workspaceRoot: string,
  source = resolve(import.meta.dir, "../../../.agents/skills/music-playback"),
  legacySource?: string,
) {
  const skills = await operatorSkillsDirectory(workspaceRoot);
  if (!skills) return;
  const installed = join(skills, "music-playback");
  const link = () =>
    symlink(source, installed, "dir").catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "EEXIST") throw error;
      return false;
    });
  if ((await link()) !== false) return;
  // Repoint stale links and the old standalone installer's absolute checkout link.
  if (!(await lstat(installed)).isSymbolicLink()) return;
  if (
    (legacySource !== undefined && (await readlink(installed)) === legacySource) ||
    !(await stat(installed).then(
      () => true,
      (error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return false;
        throw error;
      },
    ))
  ) {
    await unlink(installed).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
    });
    await link();
  }
}

/**
 * Connect overseerd to the local T3 Code server as its approved MCP client, and resolve the
 * dedicated operator project (created with its instructions on first use).
 */
export type T3OperatorSettings = {
  credentialPath?: string | undefined;
  origin?: string | undefined;
  projectId?: string | undefined;
  workspaceRoot: string;
  onError?: (error: unknown) => void;
  /** How old the last answer from T3 may be before a read of availability asks again. */
  staleAfterMs?: number | undefined;
};

/** The apps poll `/health` every 2 s, so T3 is asked at most this often while one is open. */
const AVAILABILITY_STALE_AFTER_MS = 10_000;

export async function createT3OperatorManager(
  options: T3OperatorSettings,
): Promise<T3OperatorManager> {
  return (await connectToT3(options)).manager;
}

async function connectToT3(options: T3OperatorSettings) {
  const credentialPath = options.credentialPath ?? defaultT3CredentialPath();
  const credential = await readT3Credential(credentialPath);
  if (credential.expiresAt <= Date.now())
    throw new T3CredentialError(
      `The T3 Code credential expired on ${new Date(credential.expiresAt).toISOString()}. Run \`bun run t3:sign-in\` and approve Overseer in T3 Code.`,
      "expired",
    );
  const client = new T3McpClient({
    origin: options.origin ?? credential.origin,
    accessToken: t3AccessToken(credentialPath),
    clientName: "overseerd",
  });
  let projectId: string;
  let workspaceRoot = options.workspaceRoot;
  if (options.projectId) {
    // Even with a configured project, prove T3 is up and the credential works before serving.
    const project = await client.call<{ workspaceRoot: string }>("t3_project_read", {
      projectId: options.projectId,
    });
    workspaceRoot = project.workspaceRoot;
    projectId = options.projectId;
  } else projectId = await ensureT3OperatorProject(client, options.workspaceRoot);
  const appSkills = join(dirname(process.execPath), "../Resources/overseerd/skills");
  const packaged = existsSync(appSkills);
  const installs = await Promise.allSettled([
    provisionMusicSkill(
      workspaceRoot,
      packaged ? join(appSkills, "music-playback") : undefined,
      packaged ? join(homedir(), "projects/overseer/.agents/skills/music-playback") : undefined,
    ),
    ensureLearningSkill(
      workspaceRoot,
      packaged ? join(appSkills, "kate-learn/SKILL.md") : undefined,
    ),
  ]);
  const failures = installs.filter((install) => install.status === "rejected");
  if (failures.length)
    options.onError?.(
      new AggregateError(
        failures.map((failure) => failure.reason),
        "Could not install the operator skills",
      ),
    );
  const manager = new T3OperatorManager({ client, projectId, onError: options.onError });
  return { manager, workspaceRoot };
}

/**
 * Serves before T3 Code can be reached. Each use connects if needed: it reads the credential
 * again, resolves the project and installs the skills. Concurrent uses share one attempt, a
 * failed attempt is retried by the next use, and a connected manager is kept.
 */
export class LazyT3OperatorManager implements OperatorManagerContract {
  readonly #settings: T3OperatorSettings;
  #availability: OperatorAvailability = { status: "connecting" };
  #manager: T3OperatorManager | undefined;
  #operatorRoot: string | undefined;
  #attempt: Promise<T3OperatorManager> | undefined;
  #refresh: Promise<void> | undefined;
  #answeredAt = Date.now();

  constructor(settings: T3OperatorSettings) {
    this.#settings = settings;
  }

  availabilitySnapshot(): OperatorAvailability {
    return this.#availability;
  }

  /**
   * Returns the last known state at once. A read when that state is stale asks T3 again in the
   * background, one request at a time, so the next read sees whether T3 still answers.
   */
  availability(): OperatorAvailability {
    const staleAfter = this.#settings.staleAfterMs ?? AVAILABILITY_STALE_AFTER_MS;
    if (!this.#attempt && !this.#refresh && Date.now() - this.#answeredAt >= staleAfter)
      // The outcome is recorded in the availability; the next stale read asks again.
      this.#refresh = this.probe()
        .catch(() => {})
        .finally(() => {
          this.#refresh = undefined;
        });
    return this.#availability;
  }

  /**
   * Rejects with OperatorUnavailableError, whose cause is the underlying failure, while T3 is
   * unavailable. Any other failure, such as an unknown project, is rethrown unchanged.
   */
  connect(): Promise<T3OperatorManager> {
    if (this.#manager) return Promise.resolve(this.#manager);
    this.#attempt ??= connectToT3(this.#settings)
      .then(
        ({ manager, workspaceRoot }) => {
          this.#manager = manager;
          this.#operatorRoot = workspaceRoot;
          this.#availability = { status: "available" };
          return manager;
        },
        (error: unknown) => {
          const reason = operatorUnavailableReason(error);
          if (!reason) {
            this.#availability = { status: "failed" };
            throw error;
          }
          this.#availability = { status: "unavailable", reason };
          throw new OperatorUnavailableError(reason, { cause: error });
        },
      )
      .finally(() => {
        this.#attempt = undefined;
        this.#answeredAt = Date.now();
      });
    return this.#attempt;
  }

  /** Connects, or asks a connected T3 again: a connection made earlier says nothing about now. */
  async probe(): Promise<void> {
    const connected = this.#manager;
    const manager = await this.connect();
    if (!connected) return;
    try {
      await manager.probe();
    } catch (error) {
      const reason = operatorUnavailableReason(error);
      if (!reason) throw error;
      this.#availability = { status: "unavailable", reason };
      throw new OperatorUnavailableError(reason, { cause: error });
    } finally {
      this.#answeredAt = Date.now();
    }
    this.#availability = { status: "available" };
  }

  async create(
    voiceSessionId: string,
    threadGeneration: number,
    model: OperatorModelSelection,
    runtimeMode: OperatorThreadMode,
  ): Promise<OperatorContract> {
    return (await this.connect()).create(voiceSessionId, threadGeneration, model, runtimeMode);
  }

  async bind(target: OperatorTarget): Promise<OperatorContract> {
    return (await this.connect()).bind(target);
  }

  async deleteTarget(target: OperatorTarget): Promise<OperatorDeletionResult> {
    let manager: T3OperatorManager;
    try {
      manager = await this.connect();
    } catch (error) {
      return { kind: "failed", target, phase: "pre-delete", reason: (error as Error).message };
    }
    return manager.deleteTarget(target);
  }

  async discard(operator: OperatorContract): Promise<void> {
    return (await this.connect()).discard(operator);
  }

  settleWhenIdle(target: OperatorTarget): void {
    // Best effort: a settle that cannot connect is dropped, and reported unless T3 is just down.
    this.connect().then(
      (manager) => manager.settleWhenIdle(target),
      (error: unknown) => {
        if (!(error instanceof OperatorUnavailableError)) this.#settings.onError?.(error);
      },
    );
  }

  async catalog(search?: string) {
    return (await this.connect()).catalog(search);
  }

  async threadModel(threadId: string, choice?: OperatorModelChoice) {
    return (await this.connect()).threadModel(threadId, choice);
  }

  async reportDefaultModel() {
    return (await this.connect()).reportDefaultModel();
  }

  async launchProblemReport(input: ProblemReportLaunch) {
    return (await this.connect()).launchProblemReport(input);
  }

  /** Connects on first use, so an offline T3 only makes the lane unsupported until it returns. */
  codingWorkerHost(target: CodingWorkerTarget, worker: WorkerConnection = {}): CodingWorkerHost {
    if (worker.origin !== undefined || worker.credentialPath !== undefined) {
      return dedicatedCodingHost(target, worker, this.#settings, async () => {
        // An explicitly selected operator project can live outside OVERSEER_T3_WORKSPACE.
        if (this.#settings.projectId) await this.connect();
        return this.#operatorRoot ?? this.#settings.workspaceRoot;
      });
    }
    const host = async () => (await this.connect()).codingWorkerHost(target);
    return {
      binding: async () => (await host()).binding(),
      launch: async (...args) => (await host()).launch(...args),
      send: async (...args) => (await host()).send(...args),
      read: async (...args) => (await host()).read(...args),
      interrupt: async (...args) => (await host()).interrupt(...args),
    };
  }

  readOnlyInspector(): T3ReadOnlyInspector {
    const inspector = async () => (await this.connect()).readOnlyInspector();
    return {
      listThreads: async (input) => (await inspector()).listThreads(input),
      readThreadActivity: async (threadId, limit) =>
        (await inspector()).readThreadActivity(threadId, limit),
      listPendingQuestions: async (threadId) => (await inspector()).listPendingQuestions(threadId),
      readPendingQuestion: async (threadId, requestId) =>
        (await inspector()).readPendingQuestion(threadId, requestId),
    };
  }
}
