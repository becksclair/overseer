import { NothingDoneError } from "@overseer/operator-contract";

/** Codes of errors from Node and Bun for a service that never got the request. */
const UNREACHED = new Set(["ECONNREFUSED", "ENOTFOUND", "EHOSTUNREACH", "ENETUNREACH"]);

/**
 * Why a tool broke off, in words that are safe to pass on. They come from the kind of error alone,
 * because its own text can hold a secret, a path or what a provider answered.
 */
function reasonOf(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null) return undefined;
  const { name, code } = error as { name?: unknown; code?: unknown };
  if (name === "TimeoutError" || code === "ETIMEDOUT") return "it took too long";
  if (typeof code !== "string") return undefined;
  if (code === "SQLITE_FULL" || code === "ENOSPC") return "the disk is full";
  if (/^SQLITE_(?:BUSY|LOCKED)/u.test(code)) return "Overseer's records were in use just then";
  if (code.startsWith("SQLITE_")) return "Overseer's records could not be read or written";
  if (UNREACHED.has(code)) return "the service could not be reached";
  if (code === "ECONNRESET") return "the connection broke off";
  return undefined;
}

const NOT_KNOWN = "It is not known whether it did anything.";
/** All that records from before this said of a failure. */
const FAILED = "The tool failed";

/** What the model is told of a tool that broke off: why, and whether it had done anything. */
export function toolFailure(error?: unknown, wasStopped = false): string {
  const didNothing = error instanceof NothingDoneError;
  const reason = wasStopped ? "it was stopped" : reasonOf(didNothing ? error.cause : error);
  return `${FAILED}${reason ? `: ${reason}` : " for an unknown reason"}. ${
    didNothing ? "Nothing was saved, sent or changed." : NOT_KNOWN
  }`;
}

/** Whether the tool that this was said of may have taken effect. */
export const mayHaveActed = (told: string) => told === FAILED || told.endsWith(NOT_KNOWN);

export const NO_SUCH_TOOL = "There is no such tool here, so nothing was done.";
export const ANSWER_LOST = "The tool ran to its end, but its answer could not be passed on.";
