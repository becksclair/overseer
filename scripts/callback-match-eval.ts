/**
 * Has the real model tell which waiting errand a caller rings back about, on the invented calls of
 * `callback-match-set.ts`. `reader-eval.ts` says how.
 *
 * Usage: OVERSEER_VOICE_PURPOSE=... OVERSEER_BRAIN_MODEL=gpt-6.1-terra
 *        bun scripts/callback-match-eval.ts [--runs 1] [--only it:] [--every 12]
 */
import { createCallBackReader } from "../apps/control/src/callback-reader.ts";
import { CALL_BACKS } from "./callback-match-set.ts";
import { evalReader } from "./reader-eval.ts";

if (import.meta.main)
  await evalReader(import.meta.path, {
    cases: CALL_BACKS,
    read: (reader, { errands, turns }) =>
      createCallBackReader(reader)(
        { callClock: "Wednesday, 30 December 2026 at 10:00, UTC+01:00", errands, turns },
        "eval",
      ),
    fault: (answer, { wanted }) =>
      answer === wanted ? undefined : `${String(answer)}, not ${String(wanted)}`,
  });
