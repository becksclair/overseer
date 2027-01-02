import {
  LEARNING_EXECUTOR,
  learningExecutor,
  type LearningExecutorOptions,
} from "../learning-executor.ts";
import type { RoutineExecutor } from "../routine-runs.ts";
import { procedureDiscovery } from "./discovery.ts";
import {
  LearningProfileError,
  type LearningProfileErrorCode,
  resolveLearningLibrary,
  type LearningLibrary,
} from "./library.ts";
import type { ReviewPaths } from "./review.ts";

/** Fixed operator-facing messages so invalid configuration never leaks paths or settings. */
const SAFE_ERROR_MESSAGES: Record<LearningProfileErrorCode, string> = {
  invalid_profile: "Learning profile configuration is invalid; learning is disabled.",
  production_denied: "Production learning authority is unavailable; learning is disabled.",
  isolation_violation: "Learning profile isolation check failed; learning is disabled.",
};

const SAFE_DISABLED_LEDGER_MESSAGE =
  "Isolated learning cannot use a production ledger; learning is disabled.";

export type DaemonLearningConfig =
  | {
      enabled: true;
      library: Extract<LearningLibrary, { enabled: true }>;
      paths: ReviewPaths;
      offersProcedures: true;
      procedureDiscovery: ReturnType<typeof procedureDiscovery>;
    }
  | {
      enabled: false;
      library: Extract<LearningLibrary, { enabled: false }> | null;
      paths: null;
      offersProcedures: false;
      procedureDiscovery: undefined;
      disabledReason: string;
    };

export type ConfigureDaemonLearningOptions = {
  env?: NodeJS.ProcessEnv;
  /** Trusted authority flag; only `true` when `memoryProfile === "production"`. */
  productionOwner: boolean;
  runtimeLedgerPath: string;
  homeDirectory?: string;
  onError?: (message: string) => void;
};

/**
 * Resolve the daemon's learning library once and derive the shared discovery and the review's inputs
 * from the exact same paths. Any invalid or unisolated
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
      disabledReason: SAFE_DISABLED_LEDGER_MESSAGE,
    };
  }

  const paths: ReviewPaths = { workspace: library.workspace, statePath: library.statePath };
  return {
    enabled: true,
    library,
    paths,
    offersProcedures: true,
    procedureDiscovery: procedureDiscovery(paths.workspace, { countsUses: true }),
  };
}

/** The daemon's learning routine over the same paths as discovery, or none when it is disabled. */
export function daemonLearningExecutors(
  learning: DaemonLearningConfig,
  options: Omit<LearningExecutorOptions, "paths">,
): Readonly<Record<string, RoutineExecutor>> {
  if (!learning.enabled) return {};
  return { [LEARNING_EXECUTOR]: learningExecutor({ ...options, paths: learning.paths }) };
}
