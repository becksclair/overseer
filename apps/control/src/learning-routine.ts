import type { RoutineAction } from "./routine-runs.ts";

/** The executor name a learning routine's action carries. */
export const LEARNING_EXECUTOR = "learning";

export const LEARNING_ROUTINE_TITLE = "Learning review";

export const LEARNING_ROUTINE_ACTION: RoutineAction = { executor: LEARNING_EXECUTOR, input: null };
