import type { OperatorToolBinding } from "@overseer/operator-contract";
import { defineLocaleCatalog, type VoiceLocale } from "@overseer/protocol";
import type { Database } from "bun:sqlite";
import { z } from "zod";
import { fingerprint } from "./portable-mcp-target.ts";
import { untilAborted } from "./live-context-briefing.ts";
import {
  cleanEvent,
  createEventInputSchema,
  isStrictlyAfter,
  paCalendarCreateEventToolName,
  type PaCalendarWriteConfig,
} from "./phone-calendar-tools.ts";

const entryId = z.string().regex(/^[a-f0-9]{32}$/u);
const entry = entryId.describe(
  "An entry that you saved, also one that is kept for later, from the answer to that or from read_phone_calendar with dates.",
);
const appointment = createEventInputSchema.extend({
  calendar: z
    .string()
    .trim()
    .min(1)
    .optional()
    .describe("Name of the calendar, if the owner named one. Leave it out for their main one."),
});
export const saveAppointment = {
  name: "save_to_phone_calendar",
  description:
    "Add an appointment to the owner's own calendar, through their phone, when they ask for that or what they asked for includes it. " +
    "With entry it changes one that you saved before: pass it with its new title, start and end. Location and notes stay as they are if you leave them out. " +
    "Give start and end with the UTC offset of that day. If nobody said when it ends, decide on a usual length and say so. " +
    "It is in the calendar only if the answer says that it is saved. The answer names the calendar, so tell the owner which one it is. The phone can be locked and the app closed. Nobody is invited.",
  inputSchema: appointment.extend({ entry: entry.optional() }),
  validateRawArguments: true,
} as const;
export const removeAppointment = {
  name: "remove_from_phone_calendar",
  description:
    "Take an entry that you saved out of the owner's calendar again. You cannot remove any other. This does not cancel the appointment itself.",
  inputSchema: z.strictObject({ entry }),
  validateRawArguments: true,
} as const;

type Appointment = z.infer<typeof appointment>;
/** What a phone still has to do. Without an appointment the entry is taken out. */
type Change = {
  appointment?: Appointment;
  /** It changes an entry that has to be there. */
  isKnown?: true;
};

const calendars = z.array(z.string());
/** What a phone made of a change. */
export const appointmentAnswer = z.strictObject({
  id: entryId,
  revision: z.int().positive(),
  outcome: z.discriminatedUnion("kind", [
    z.strictObject({ kind: z.literal("saved"), calendar: z.string() }),
    z.strictObject({ kind: z.literal("removed") }),
    z.strictObject({ kind: z.literal("notAllowed") }),
    z.strictObject({ kind: z.literal("notMain"), calendars }),
    z.strictObject({ kind: z.literal("notThat"), calendars }),
    z.strictObject({ kind: z.literal("gone") }),
    z.strictObject({ kind: z.literal("failed") }),
  ]),
});
type Answered = z.infer<typeof appointmentAnswer>["outcome"];
/** `unsure` is for sharing that ended while the phone was at it. */
type Outcome = Answered | { kind: "off" | "unsure" };

/** It is kept, and the phone does it once this is over. */
const KEPT = {
  noPush: "Overseer could not wake the phone.",
  noAnswer: "The phone did not answer. It may be off or without a connection.",
  olderApp: "The Overseer app on the phone is from before it could do this and has to be updated.",
  notAllowed:
    "Android has not allowed Overseer to change the calendar yet. The owner has to open Overseer on the phone once, which asks for it.",
};
type Kept = keyof typeof KEPT;

const usable = (names: string[]) =>
  names.length
    ? `These can be used, by their name: ${names.map((name) => `"${name}"`).join(", ")}.`
    : "There is no other calendar on the phone that can be used either.";
/** Why it is not done and will not be. */
function refusal(
  outcome: Exclude<Outcome, { kind: "saved" | "removed" | "notAllowed" | "unsure" }>,
) {
  switch (outcome.kind) {
    case "notMain":
      return `The owner's main calendar cannot be written on this phone: it is read-only, hidden or not there. ${usable(outcome.calendars)}`;
    case "notThat":
      return `No single calendar with that name can be written on this phone. ${usable(outcome.calendars)}`;
    case "gone":
      return "That entry is not in the calendar any more, so there was nothing to change. Save it without entry to add it again.";
    case "off":
      return "The owner's phone does not share its calendar any more, which also stops adding to it.";
    case "failed":
      return "The calendar on the phone did not take it.";
  }
}

/** What became of a change after she had said that it is not done yet, for the owner to read. */
const LATER = defineLocaleCatalog({
  en: {
    saved: (title: string, calendar: string) => `"${title}" is now in your calendar "${calendar}".`,
    removed: "The entry that you wanted out of your calendar is now gone.",
    not: (title: string) => `"${title}" could not be saved to your calendar after all.`,
    usable: (names: string) => `Your phone can write to these: ${names}.`,
    notChanged: "An entry could not be taken out of your calendar after all.",
    unsure: (title?: string) =>
      `Your phone stopped sharing its calendar while it was at ${title ? `"${title}"` : "an entry that you wanted out of it"}, so check whether that is done.`,
  },
  "es-ES": {
    saved: (title: string, calendar: string) =>
      `«${title}» ya está en tu calendario «${calendar}».`,
    removed: "La entrada que querías quitar de tu calendario ya no está.",
    not: (title: string) => `Al final «${title}» no se ha podido guardar en tu calendario.`,
    usable: (names: string) => `Tu teléfono puede escribir en estos: ${names}.`,
    notChanged: "Al final no se ha podido quitar una entrada de tu calendario.",
    unsure: (title?: string) =>
      `Tu teléfono dejó de compartir el calendario mientras estaba con ${title ? `«${title}»` : "una entrada que querías quitar"}, así que comprueba si está hecho.`,
  },
  "it-IT": {
    saved: (title: string, calendar: string) =>
      `«${title}» adesso è nel tuo calendario «${calendar}».`,
    removed: "L’evento che volevi togliere dal tuo calendario non c’è più.",
    not: (title: string) =>
      `Alla fine non è stato possibile salvare «${title}» nel tuo calendario.`,
    usable: (names: string) => `Il tuo telefono può scrivere in questi: ${names}.`,
    notChanged: "Alla fine non è stato possibile togliere un evento dal tuo calendario.",
    unsure: (title?: string) =>
      `Il tuo telefono ha smesso di condividere il calendario mentre si occupava di ${title ? `«${title}»` : "un evento che volevi togliere"}, quindi controlla se è fatto.`,
  },
});

export function createPhoneAppointments(database: Database) {
  // `change` is null once it is done, so that nothing of the appointment stays here. A phone that
  // was `sent` it can have done it already. If it stopped sharing since, it is asked no more but can
  // still say how it went.
  database.exec(`
    CREATE TABLE IF NOT EXISTS phone_appointments (
      id TEXT PRIMARY KEY,
      device_id TEXT NOT NULL REFERENCES android_devices(device_id) ON DELETE CASCADE,
      revision INTEGER NOT NULL,
      change TEXT CHECK (change IS NULL OR json_valid(change)),
      state TEXT NOT NULL CHECK (state IN ('waiting', 'sent', 'withdrawn'))
    ) STRICT;
  `);
}

/** A phone that is no longer paired leaves nothing here. */
export function forgetPhoneAppointments(database: Database, deviceId: string) {
  database.query("DELETE FROM phone_appointments WHERE device_id = ?").run(deviceId);
}

type Phone = { id: string; token: string | null; displayName: string };
type Row = { device: string; revision: number; change: string | null; state: string };
type Waiting = { device: string; revision: number; answer: (outcome: Outcome | Kept) => void };

/**
 * Appointments that the owner's phone puts into their calendar. One that it cannot be asked for now
 * is kept, also through a restart, and done when it is back. An entry has the same ID each time it is
 * asked for, by which the phone finds it again, so it is never there twice.
 */
export class PhoneAppointments {
  readonly #waiting = new Map<string, Waiting>();
  /** Leaves the owner a message in their chat. Set by the runtime. */
  tellOwner: (text: (locale: VoiceLocale) => string, id: string) => void = () => {};
  constructor(
    private readonly database: Database,
    /** Those that share their calendar, from the one that was heard from last. */
    private readonly phones: () => readonly Phone[],
    private readonly push?: (token: string) => Promise<void>,
    /** How long a phone may take to wake up and answer. */
    private readonly patience = () => AbortSignal.timeout(15_000),
  ) {}

  /** Whether there is a phone whose calendar can be asked for this. */
  isThere() {
    return this.phones().length > 0;
  }

  /** What the phone still has to do, now that it asks. */
  open(device: string) {
    // It shares again, so nothing more comes of what it was at when it stopped.
    this.database
      .query(
        "UPDATE phone_appointments SET change = NULL WHERE device_id = ? AND state = 'withdrawn'",
      )
      .run(device);
    this.database
      .query("UPDATE phone_appointments SET state = 'sent' WHERE device_id = ?")
      .run(device);
    return this.#open(device).map(({ id, revision, change }) =>
      Object.assign({ id, revision }, JSON.parse(change) as Change),
    );
  }

  #open(device: string) {
    return this.database
      .query<{ id: string; revision: number; change: string; state: string }, [string]>(`
        SELECT id, revision, change, state FROM phone_appointments
        WHERE device_id = ? AND change IS NOT NULL ORDER BY rowid
      `)
      .all(device);
  }

  /** The app of this phone cannot do it. After an update it asks again. */
  olderApp(device: string) {
    for (const waiting of this.#waiting.values())
      if (waiting.device === device) waiting.answer("olderApp");
  }

  /** The owner stopped sharing the calendar of this phone. */
  withdrawn(device: string) {
    for (const { id, revision, state } of this.#open(device)) {
      if (state === "waiting") this.#settle(device, id, revision, { kind: "off" });
      if (state !== "sent") continue;
      this.database.query("UPDATE phone_appointments SET state = 'withdrawn' WHERE id = ?").run(id);
      this.#tell(id, revision, { kind: "unsure" });
    }
  }

  answer(device: string, { id, revision, outcome }: z.infer<typeof appointmentAnswer>) {
    if (outcome.kind !== "notAllowed") return this.#settle(device, id, revision, outcome);
    // It has not done it, so it is as if it had not heard of it yet.
    this.database
      .query(
        "UPDATE phone_appointments SET state = 'waiting' WHERE id = ? AND device_id = ? AND revision = ? AND state = 'sent'",
      )
      .run(id, device, revision);
    const waiting = this.#waiting.get(id);
    if (waiting?.device === device && waiting.revision === revision) waiting.answer("notAllowed");
  }

  #settle(
    device: string,
    id: string,
    revision: number,
    outcome: Exclude<Outcome, { kind: "notAllowed" }>,
  ) {
    const row = this.#row(id);
    if (row?.device !== device || row.revision !== revision || row.change === null) return;
    this.#tell(id, revision, outcome);
    this.database.query("UPDATE phone_appointments SET change = NULL WHERE id = ?").run(id);
  }

  #tell(id: string, revision: number, outcome: Exclude<Outcome, { kind: "notAllowed" }>) {
    const waiting = this.#waiting.get(id);
    if (waiting?.revision === revision) {
      // Whatever comes after this answer is for the owner.
      this.#waiting.delete(id);
      return waiting.answer(outcome);
    }
    // She said that it is not done yet, so the owner hears how it went.
    const { appointment: wanted } = JSON.parse(this.#row(id)!.change!) as Change;
    this.tellOwner((locale) => {
      const text = LATER[locale];
      if (outcome.kind === "saved" && wanted) return text.saved(wanted.title, outcome.calendar);
      if (outcome.kind === "removed") return text.removed;
      if (outcome.kind === "unsure") return text.unsure(wanted?.title);
      const names = "calendars" in outcome && outcome.calendars.join(", ");
      return [wanted ? text.not(wanted.title) : text.notChanged, names && text.usable(names)]
        .filter(Boolean)
        .join(" ");
    }, `phone-appointment:${id}:${revision}:${outcome.kind}`);
  }

  #row(id: string) {
    return this.database
      .query<Row, [string]>(
        "SELECT device_id AS device, revision, change, state FROM phone_appointments WHERE id = ?",
      )
      .get(id);
  }

  /** Has the phone save this entry, change it to this, or take it out if there is no appointment. */
  async #ask(id: string, change: Change, signal?: AbortSignal): Promise<Outcome | Kept> {
    const phones = this.phones();
    const before = this.#row(id);
    const phone = phones.find((one) => one.id === before?.device) ?? phones[0];
    if (!phone) return { kind: "off" };
    const revision = (before?.revision ?? 0) + 1;
    this.database
      .query(`
        INSERT INTO phone_appointments(id, device_id, revision, change, state)
        VALUES (?, ?, ?, ?, 'waiting')
        ON CONFLICT(id) DO UPDATE SET device_id = excluded.device_id,
          revision = excluded.revision, change = excluded.change, state = excluded.state
      `)
      .run(id, phone.id, revision, JSON.stringify(upon(before?.change, change)));
    if (!this.push || !phone.token) return "noPush";

    const { promise, resolve } = Promise.withResolvers<Outcome | Kept>();
    // Only the last of several requests for one entry is still to be done.
    this.#waiting.get(id)?.answer("noAnswer");
    const waiting: Waiting = { device: phone.id, revision, answer: resolve };
    this.#waiting.set(id, waiting);
    this.patience().addEventListener("abort", () => resolve("noAnswer"), { once: true });
    try {
      void this.push(phone.token).catch(() => resolve("noPush"));
      return await (signal ? untilAborted(promise, signal) : promise);
    } catch (error) {
      // Whoever asked for it has stopped that. A phone that has not heard of it is not to do it, but
      // still has to do what was kept before.
      this.database
        .query(
          "UPDATE phone_appointments SET change = ?, state = ? WHERE id = ? AND revision = ? AND state = 'waiting'",
        )
        .run(before?.change ?? null, before?.state ?? "waiting", id, revision);
      throw error;
    } finally {
      if (this.#waiting.get(id) === waiting) this.#waiting.delete(id);
    }
  }

  /** Tells her how it went. `done` is what she gets once the phone has done it. */
  async #change<T>(
    id: string,
    change: Change,
    signal: AbortSignal | undefined,
    done: (outcome: Extract<Outcome, { kind: "saved" | "removed" }>) => T,
  ) {
    let outcome;
    try {
      outcome = await this.#ask(id, change, signal);
    } catch (error) {
      if (!signal?.aborted) throw error;
      return {
        kind: "unavailable",
        reason: "This ended before the phone answered. It may have been done.",
        unconfirmed: true,
      } as const;
    }
    if (typeof outcome === "object" && outcome.kind === "unsure")
      return {
        kind: "unavailable",
        reason:
          "The owner stopped sharing the calendar while the phone was at it. It may have been done.",
        unconfirmed: true,
      } as const;
    if (typeof outcome === "string" || outcome.kind === "notAllowed") {
      const why = KEPT[typeof outcome === "string" ? outcome : "notAllowed"];
      return {
        kind: "unavailable",
        reason: `Not done yet. ${why} It is kept, and the phone does it by itself once that is over. The owner then gets a message from you in their chat about how it went. Until then say that it is not done yet.`,
        isKept: true,
        entry: id,
      } as const;
    }
    if (outcome.kind === "saved" || outcome.kind === "removed") return done(outcome);
    return {
      kind: "unavailable",
      reason: `Not done. ${refusal(outcome)}`,
      ...("calendars" in outcome && { calendars: outcome.calendars }),
    } as const;
  }

  /** What the owner asks for in their chat. */
  async save(input: z.infer<typeof saveAppointment.inputSchema>, signal?: AbortSignal) {
    const { entry: known, ...wanted } = input;
    const { title, start, end } = wanted;
    if (!isStrictlyAfter(start, end)) return denied("Not done. The end is not after the start.");
    const id = known ?? idOf(wanted);
    const change = { appointment: wanted, ...(known && { isKnown: true as const }) };
    return this.#change(id, change, signal, (outcome) => ({
      saved: true,
      entry: id,
      title,
      start,
      end,
      ...("calendar" in outcome && { calendar: outcome.calendar }),
    }));
  }

  async remove({ entry: id }: z.infer<typeof removeAppointment.inputSchema>, signal?: AbortSignal) {
    return this.#change(id, {}, signal, () => ({ removed: true, entry: id }));
  }

  /**
   * Saves what a call settled, in place of a calendar of the phone line's own. Nothing if no phone
   * shares its calendar.
   */
  bindCall(
    isAuthorized: () => boolean,
    scrub: Pick<PaCalendarWriteConfig, "asyncScrubber"> = {},
  ): OperatorToolBinding | undefined {
    if (!this.isThere()) return;
    return {
      tools: [
        {
          name: paCalendarCreateEventToolName,
          description:
            "Save a confirmed booking or appointment in the owner's own calendar, through their phone. " +
            "Include confirmation references or the venue's phone number in notes (up to 500 characters). " +
            "It is saved only if the answer says so. If the phone cannot be reached now, it is kept and saved later, which the answer says too.",
          inputSchema: appointment,
          validateRawArguments: true,
        },
      ],
      invoke: async (
        name,
        args,
        { signal, calendarEventId, calendarEntry, calendarStillAuthorized },
      ) => {
        const mayStill = () =>
          !signal?.aborted && isAuthorized() && (calendarStillAuthorized?.() ?? true);
        if (!mayStill()) return denied("Saving to the calendar is no longer authorized.");
        if (name !== paCalendarCreateEventToolName) return denied("Unknown calendar tool.");
        if (calendarEntry?.action === "remove") {
          const id = entryId.parse(calendarEventId);
          const result = await this.#change(id, {}, signal, () => ({ removed: id }));
          return "removed" in result
            ? { kind: "untrusted", source: "pa_calendar", data: result }
            : denied(result.reason);
        }
        const { success, data } = appointment.safeParse(args);
        if (!success || !isStrictlyAfter(data.start, data.end))
          return denied("Invalid calendar event.");
        const clean = await cleanEvent(data, scrub);
        if (!clean) return denied("Invalid calendar event.");
        if (!mayStill()) return denied("Saving to the calendar is no longer authorized.");
        const { location: _, notes: __, ...rest } = data;
        const wanted = { ...rest, ...clean };
        const id = calendarEventId ?? idOf(wanted);
        return this.#change(id, { appointment: wanted }, signal, (outcome) => ({
          kind: "untrusted",
          source: "pa_calendar",
          data: {
            eventId: id,
            ...("calendar" in outcome && { calendarName: outcome.calendar }),
            start: data.start,
            end: data.end,
          },
        }));
      },
    };
  }
}

/** What is left to do if this is asked for while the phone still has to do something else. */
function upon(earlier: string | null | undefined, change: Change): Change {
  const { appointment: open, isKnown } = JSON.parse(earlier ?? "{}") as Change;
  if (!open || !change.appointment || !change.isKnown) return change;
  // An entry that the phone may not have added yet cannot be missing there.
  return { appointment: { ...open, ...change.appointment }, ...(isKnown && { isKnown }) };
}

const denied = (reason: string) => ({ kind: "denied", reason }) as const;
/** The same for one appointment however often it is asked for. */
const idOf = ({ title, start, end }: Appointment) =>
  fingerprint(["phone appointment", title.toLowerCase(), Date.parse(start), Date.parse(end)]).slice(
    0,
    32,
  );
