import type { OperatorToolBinding } from "@overseer/operator-contract";
import { z } from "zod";
import { REQUEST_OVER } from "./brain-subagents.ts";
import { Refused } from "./closed-places.ts";
import { combineOperatorToolBindings } from "./external-phone-policy.ts";
import {
  removeAppointment,
  saveAppointment,
  type PhoneAppointments,
} from "./phone-appointments.ts";
import { runOnPhone, runOnPhoneTool } from "./phone-commands.ts";
import { saveToPhone, type SaveToPhone } from "./phone-files.ts";
import { changeReminder, changeReminderTool, deleteReminderTool } from "./reminder-changes.ts";
import type { ReminderClock } from "./reminders.ts";
import { saveReminder, saveReminderTool } from "./voice-reminders.ts";

/** What she keeps right of the owner's: their calendar, the files on their phone, their reminders. */
export const OWNERS_THINGS: ReadonlySet<string> = new Set([
  saveToPhone.name,
  runOnPhoneTool.name,
  saveAppointment.name,
  removeAppointment.name,
  saveReminderTool.name,
  changeReminderTool.name,
  deleteReminderTool.name,
]);

type Tool = OperatorToolBinding["tools"][number] & { inputSchema: z.ZodType };
/** Checks the input, and that whoever asked for it still wants it. */
const act = <T extends Tool>(
  tool: T,
  isCurrent: () => boolean,
  run: (input: z.infer<T["inputSchema"]>, signal?: AbortSignal) => unknown,
): OperatorToolBinding => ({
  tools: [tool],
  async invoke(_name, args, { signal }) {
    const input = tool.inputSchema.safeParse(args);
    if (!input.success) return { kind: "denied", reason: z.prettifyError(input.error) };
    if (signal?.aborted || !isCurrent()) return REQUEST_OVER;
    return run(input.data as z.infer<T["inputSchema"]>, signal);
  },
});

/** The owner's phone and the calendar on it, by the ways there are to them now. */
export const phoneThings = (
  isCurrent: () => boolean,
  {
    saveFiles,
    commands,
    appointments,
    deletes = true,
  }: {
    saveFiles?: ((input: SaveToPhone, signal?: AbortSignal) => Promise<unknown>) | undefined;
    commands?: ((signal?: AbortSignal) => Parameters<typeof runOnPhone>[1]) | undefined;
    appointments?: Pick<PhoneAppointments, "saveTool" | "save" | "remove"> | undefined;
    /** Whether an entry can be deleted there, and not only saved and changed. */
    deletes?: boolean;
  },
): OperatorToolBinding =>
  combineOperatorToolBindings([
    saveFiles && act(saveToPhone, isCurrent, saveFiles),
    commands &&
      act(runOnPhoneTool, isCurrent, async (input, signal) => {
        try {
          const data = await runOnPhone(input, commands(signal));
          if (signal?.aborted || !isCurrent()) return REQUEST_OVER;
          return { kind: "untrusted", source: "phone_command", data };
        } catch (error) {
          if (error instanceof Refused) return { kind: "denied", reason: error.message };
          throw error;
        }
      }),
    appointments &&
      act(appointments.saveTool(), isCurrent, (input, signal) => appointments.save(input, signal)),
    deletes
      ? appointments &&
        act(removeAppointment, isCurrent, (input, signal) => appointments.remove(input, signal))
      : undefined,
  ]);

/**
 * The owner's reminders, for work that runs by itself and deletes none. `requestId` marks those that
 * she saves.
 */
export const reminderThings = (
  isCurrent: () => boolean,
  reminders: ReminderClock,
  requestId: string,
): OperatorToolBinding => ({
  tools: [saveReminderTool, changeReminderTool],
  async invoke(name, args, { toolCallId, signal }) {
    if (signal?.aborted || !isCurrent()) return REQUEST_OVER;
    return name === changeReminderTool.name
      ? changeReminder(reminders, name, args)
      : saveReminder(reminders, args, `${requestId}:${toolCallId}`);
  },
});
