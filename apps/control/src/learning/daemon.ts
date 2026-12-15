import type { Database } from "bun:sqlite";
import type { OperatorModelSelection } from "@overseer/operator-contract";
import {
  LEARNING_EXECUTOR,
  learningExecutor,
  type LearningExecutorOptions,
} from "../learning-executor.ts";
import type { RoutineExecutor } from "../routine-runs.ts";
import type { RoutineOwner, RoutineTranscriptStore } from "../routine-transcripts.ts";
import { procedureDiscovery } from "./discovery.ts";
import {
  LearningProfileError,
  type LearningProfileErrorCode,
  resolveLearningLibrary,
  type LearningLibrary,
} from "./library.ts";
import type { NativeReviewPaths } from "./native-review.ts";
import { learningRoutineTools } from "./routine-tools.ts";

/** Fixed operator-facing messages so invalid configuration never leaks paths or settings. */
const SAFE_ERROR_MESSAGES: Record<LearningProfileErrorCode, string> = {
  invalid_profile: "Learning profile configuration is invalid; learning is disabled.",
  production_denied: "Production learning authority is unavailable; learning is disabled.",
  isolation_violation: "Learning profile isolation check failed; learning is disabled.",
};

const SAFE_DISABLED_LEDGER_MESSAGE =
  "Isolated learning cannot use a production ledger; learning is disabled.";

export type DaemonNativeLearning = {
  paths: NativeReviewPaths;
  signal: AbortSignal;
};

export type DaemonLearningConfig =
  | {
      enabled: true;
      library: Extract<LearningLibrary, { enabled: true }>;
      paths: NativeReviewPaths;
      offersProcedures: true;
      procedureDiscovery: ReturnType<typeof procedureDiscovery>;
      nativeLearning: DaemonNativeLearning;
    }
  | {
      enabled: false;
      library: Extract<LearningLibrary, { enabled: false }> | null;
      paths: null;
      offersProcedures: false;
      procedureDiscovery: undefined;
      nativeLearning: undefined;
      disabledReason: string;
    };

export type ConfigureDaemonLearningOptions = {
  env?: NodeJS.ProcessEnv;
  /** Trusted authority flag; only `true` when `memoryProfile === "production"`. */
  productionOwner: boolean;
  runtimeLedgerPath: string;
  signal: AbortSignal;
  homeDirectory?: string;
  onError?: (message: string) => void;
};

/**
 * Resolve the daemon's learning library once and derive the shared discovery, foreground native
 * learning, and scheduled review inputs from the exact same paths. Any invalid or unisolated
 * configuration fails closed with learning disabled and zero fallback to production.
 */
export function configureDaemonLearning(
  options: ConfigureDaemonLearningOptions,
): DaemonLearningConfig {
  let library: LearningLibrary;
  try {
    library = resolveLearningLibrary({
      env: options.env,
      productionOwner: options.productionOwner,
      runtimeLedgerPath: options.runtimeLedgerPath,
      homeDirectory: options.homeDirectory,
    });
  } catch (error) {
    if (!(error instanceof LearningProfileError)) throw error;
    const message = SAFE_ERROR_MESSAGES[error.code];
    options.onError?.(message);
    return {
      enabled: false,
      library: null,
      paths: null,
      offersProcedures: false,
      procedureDiscovery: undefined,
      nativeLearning: undefined,
      disabledReason: message,
    };
  }

  if (!library.enabled) {
    return {
      enabled: false,
      library,
      paths: null,
      offersProcedures: false,
      procedureDiscovery: undefined,
      nativeLearning: undefined,
      disabledReason: SAFE_DISABLED_LEDGER_MESSAGE,
    };
  }

  const paths: NativeReviewPaths = {
    workspace: library.workspace,
    ledgerPath: library.ledgerPath,
    statePath: library.statePath,
  };
  return {
    enabled: true,
    library,
    paths,
    offersProcedures: true,
    procedureDiscovery: procedureDiscovery(paths.workspace),
    nativeLearning: { paths, signal: options.signal },
  };
}

export type DaemonLearningExecutorOptions = {
  brain: LearningExecutorOptions["brain"];
  model: OperatorModelSelection;
  database: Database;
  transcripts: Pick<RoutineTranscriptStore, "records"> &
    Partial<Pick<RoutineTranscriptStore, "transcripts">>;
  owner: RoutineOwner;
};

/**
 * Build the daemon's learning routine executor using the exact same resolved paths and shutdown
 * signal as foreground discovery and native learning. Returns an empty map when disabled so a
 * disabled profile can never run a native or legacy review.
 */
export function daemonLearningExecutors(
  learning: DaemonLearningConfig,
  options: DaemonLearningExecutorOptions,
): Readonly<Record<string, RoutineExecutor>> {
  if (!learning.enabled) return {};
  return {
    [LEARNING_EXECUTOR]: learningExecutor({
      brain: options.brain,
      model: options.model,
      tools: learningRoutineTools(learning.paths),
      database: options.database,
      transcripts: options.transcripts,
      owner: options.owner,
      nativePaths: learning.paths,
      signal: learning.nativeLearning.signal,
    }),
  };
}
