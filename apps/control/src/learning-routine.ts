import { LEARNING_RECORD_LIMIT } from "./learning/routine-tools.ts";
import type { RoutineAction } from "./routine-runs.ts";

/** The executor name a learning routine's action carries. */
export const LEARNING_EXECUTOR = "learning";

export const LEARNING_ROUTINE_TITLE = "Learning review";

const learningPathChecks = [
  "Verify the installed T3 reader and daemon use the same absolute workspace, ledger and checkpoint paths. Separate checkpoints can repeat reviews.",
  "Installer flags --workspace and --database override environment settings. The T3 task's environment overrides each saved path independently. The bundled daemon fills unset paths from ~/.overseer/daemon.env.",
  "Match OVERSEER_T3_WORKSPACE (default ~/.overseer/operator). OVERSEER_T3_PROJECT_ID alone cannot locate a custom workspace for offline learning.",
  "Match OVERSEER_DATABASE to the live ledger. The project default is .overseer/overseer.sqlite under OVERSEER_PROJECT_DIR (default ~/projects/overseer). With neither override, the bundled Mac app prefers its Application Support ledger over an existing project ledger.",
  "Check OVERSEER_LEARNING_STATE in both environments. It defaults to .overseer-learning/reviewed.sqlite under the reader's original install workspace or the daemon's current workspace.",
  "Keep both schedules paused until any mismatch is resolved. Do not reset, delete or guess how to merge checkpoints.",
] as const;

/**
 * What the administrator must make true before activating the daemon's learning routine, and
 * again before re-enabling the old schedule after pausing it. The daemon cannot see that schedule,
 * so activation only records the administrator's statement that it holds.
 */
export const LEARNING_CUTOVER_RUNBOOK = {
  activate: [
    "Disable the T3 learning scheduled task.",
    "Confirm no T3 learning review is queued or running.",
    ...learningPathChecks,
    "Activate this routine with quiesced: true.",
  ],
  rollback: [
    "Pause this routine; it is refused while a run is open.",
    "If an interrupted run paused it, pass that run as acknowledgeRun to the pause. This closes the run as failed and leaves the routine paused, without reactivating it. Any other open run must settle first.",
    ...learningPathChecks,
    "Re-enable the T3 learning scheduled task only after pause succeeds. A stopped daemon is not a paused routine: on restart it runs one catch-up review.",
  ],
} as const;

/** The learning routine's action: at most `limit` records per run, up to the hard maximum. */
export function learningRoutineAction(limit: unknown): RoutineAction {
  if (limit === undefined) return { executor: LEARNING_EXECUTOR, input: null };
  if (
    typeof limit !== "number" ||
    !Number.isInteger(limit) ||
    limit < 1 ||
    limit > LEARNING_RECORD_LIMIT
  )
    throw new Error(`limit must be an integer from 1 to ${LEARNING_RECORD_LIMIT}`);
  return { executor: LEARNING_EXECUTOR, input: { limit } };
}
