/**
 * Has the real model tell which appointment stands while somebody is on the line, on the invented
 * calls of `appointment-set.ts`. `reader-eval.ts` says how.
 *
 * Usage: OVERSEER_VOICE_PURPOSE=... OVERSEER_BRAIN_MODEL=gpt-6.1-terra
 *        bun scripts/appointment-eval.ts [--runs 1] [--only it:] [--every 12]
 */
import {
  type AppointmentReading,
  createAppointmentReader,
} from "../apps/control/src/booking-reader.ts";
import { APPOINTMENTS, appointmentFault, CALL_CLOCK } from "./appointment-set.ts";
import { evalReader } from "./reader-eval.ts";

if (import.meta.main)
  await evalReader(import.meta.path, {
    cases: APPOINTMENTS,
    read: (reader, { turns }) =>
      createAppointmentReader(reader)({ callClock: CALL_CLOCK, turns }, "eval"),
    fault: (answer, one) => appointmentFault(answer as AppointmentReading | undefined, one),
  });
