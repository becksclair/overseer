import { LEARNING_RECORD_LIMIT } from "./learning/routine-tools.ts";
import type { RoutineAction } from "./routine-runs.ts";

/** The executor name a learning routine's action carries. */
export const LEARNING_EXECUTOR = "learning";

export const LEARNING_ROUTINE_TITLE = "Learning review";

/**
 * What the administrator must make true before activating the daemon's learning routine, and
 * again before re-enabling the old schedule after pausing it. The daemon cannot see that schedule,
 * so activation only records the administrator's statement that it holds.
 */
export const LEARNING_CUTOVER_RUNBOOK = {
  activate: [
    "Disable the T3 learning scheduled task.",
    "Confirm no T3 learning review is queued or running.",
    "Activate this routine with quiesced: true.",
  ],
  rollback: [
    "Pause this routine; it is refused while a run is open.",
    "If an interrupted run paused it, acknowledge that run with acknowledgeRun on /v1/routines/:id/enable, which reactivates the routine, then pause again before its next slot. Any other open run must settle first.",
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
