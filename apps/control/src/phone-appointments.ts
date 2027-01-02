import type { OperatorToolBinding } from "@overseer/operator-contract";
import { defineLocaleCatalog, type VoiceLocale } from "@overseer/protocol";
import type { Database } from "bun:sqlite";
import { z } from "zod";
import { fingerprint } from "./portable-mcp-target.ts";
import { untilAborted } from "./live-context-briefing.ts";
import { eventOn, OLDER_APP, writableCalendars } from "./phone-readings.ts";
import {
  cleanEvent,
  createEventInputSchema,
  isStrictlyAfter,
  paCalendarCreateEventToolName,
  type PaCalendarWriteConfig,
} from "./phone-calendar-tools.ts";

const entryId = z.string().regex(/^[a-f0-9]{32}$/u);
/** One of the calendar of a phone, with the day that is meant, or one that a phone still has to do. */
const event = z
  .string()
  .regex(/^(?:[a-f0-9]{32}|\d+@-?\d+@[a-f0-9]{8})$/u)
  .describe("Its event from read_phone_calendar with dates, or from an earlier answer.");
const which = z
  .enum(["this", "later", "all"])
  .optional()
  .describe(
    "If it repeats: only this day, this day and all later ones, or all. Ask the owner only if they left it open.",
  );
const calendarName = z.string().trim().min(1);
const quoted = (names: string[]) => names.map((name) => `"${name}"`).join(", ");
/** What she chooses a calendar by, with those that there are to choose from. */
const whichCalendar = (names: string[]) =>
  names.length > 1
    ? `The calendar where it belongs, by what it is and what you know of the owner and of these: ${quoted(names)}.`
    : "Name of the calendar. Without one, the answer says if there are several to choose from.";
const appointment = createEventInputSchema.extend({ calendar: calendarName.optional() });
const time = z.union([z.iso.datetime({ offset: true }), z.iso.date()]).optional();
export const saveAppointment = {
  name: "save_to_phone_calendar",
  description:
    "Add an event to the owner's calendar, or change any event in it that the owner wants changed, whoever made it. " +
    "Those that you added say madeByYou in read_phone_calendar. " +
    "To change, move or rename one, pass its event and only what becomes different. With another calendar, it moves there. " +
    "It is in the calendar only if the answer says saved. Tell the owner what the answer says is there now, with the calendar. You invite nobody with it.",
  inputSchema: z.strictObject({
    event: event.optional(),
    which,
    title: z.string().trim().min(1).optional(),
    start: time.describe("With the UTC offset of that day, or only the date for an all-day event."),
    end: time.describe(
      "Like start. For an all-day event its last day. Without it a new event lasts an hour or that one day, and a changed one as long as before.",
    ),
    location: z.string().trim().optional(),
    notes: z.string().trim().optional().describe("Replaces the notes that it has."),
    repeat: z
      .string()
      .trim()
      .regex(/^(?:|(?:[A-Z]+=[^;=\s]+;)*FREQ=[A-Z]+(?:;[A-Z]+=[^;=\s]+)*)$/u)
      .optional()
      .describe(
        'How it repeats, as an RFC 5545 rule such as FREQ=WEEKLY;BYDAY=TU;COUNT=10. "" ends that.',
      ),
    reminders: z
      .array(z.int().nonnegative())
      .optional()
      .describe(
        "Minutes before the start, for an all-day event before its midnight. They replace those that it has. A new event without any gives no reminder.",
      ),
    calendar: calendarName.optional(),
    timeZone: createEventInputSchema.shape.timeZone,
  }),
  validateRawArguments: true,
} as const;
export const removeAppointment = {
  name: "remove_from_phone_calendar",
  description:
    "Take any event out of the owner's calendar that the owner wants out, whoever made it. It is gone only if the answer says removed. This does not call off what was agreed with a business or a person.",
  inputSchema: z.strictObject({ event, which }),
  validateRawArguments: true,
} as const;

type Wanted = Omit<z.infer<typeof saveAppointment.inputSchema>, "event" | "which">;
/** What a phone still has to do. Without an appointment the event is taken out. */
type Change = {
  appointment?: Wanted;
  /** The one of the calendar that it changes. */
  event?: string | undefined;
  which?: z.infer<typeof which>;
  /** It changes one that was added with this ID and has to be there. */
  isKnown?: true;
  /** It was saved on its phone before, so that is where it stays. The phone is not told. */
  isSaved?: true;
};

const calendars = z.array(z.string());
/** An event as it is in the calendar, in the words that a change of it is asked for with. */
const stored = z.strictObject({
  event: z.string(),
  title: z.string(),
  start: z.string(),
  end: z.string(),
  calendar: z.string().optional(),
  location: z.string().optional(),
  notes: z.string().optional(),
  repeats: z.string().optional(),
  reminders: z.array(z.int()),
  /** Whose it is, if they do not let their guests change it. */
  organizer: z.string().optional(),
});
/** What a phone made of a change. */
export const appointmentAnswer = z.strictObject({
  id: entryId,
  revision: z.int().positive(),
  outcome: z.discriminatedUnion("kind", [
    z.strictObject({
      kind: z.literal("saved"),
      calendar: z.string(),
      now: stored,
      was: stored.optional(),
      /** An event of the series that this day has left, if it is one of its own since. */
      series: z.string().optional(),
    }),
    z.strictObject({ kind: z.literal("removed"), was: stored.optional() }),
    z.strictObject({ kind: z.literal("notAllowed") }),
    z.strictObject({ kind: z.literal("notMain"), calendars }),
    z.strictObject({ kind: z.literal("notThat"), calendars }),
    z.strictObject({ kind: z.literal("readOnly"), calendar: z.string() }),
    z.strictObject({ kind: z.literal("repeats") }),
    z.strictObject({ kind: z.literal("needsRepeat"), repeats: z.string() }),
    z.strictObject({ kind: z.literal("notAfter") }),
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
  olderApp: OLDER_APP,
  notAllowed:
    "Android has not allowed Overseer to change the calendar yet. The owner has to open Overseer on the phone and tap Allow if it asks. If that does not do it, they allow it under Settings, During calls, Calendar permission.",
};
type Kept = keyof typeof KEPT;

const usable = (names: string[]) =>
  names.length
    ? `These can be used, by their name: ${quoted(names)}.`
    : "There is no other calendar on the phone that can be used either.";
/** Why it is not done and will not be. */
function refusal(
  outcome: Exclude<Outcome, { kind: "saved" | "removed" | "notAllowed" | "unsure" }>,
) {
  switch (outcome.kind) {
    case "notMain":
      return `No calendar was named, and this phone does not have exactly one that can be written. ${usable(outcome.calendars)}`;
    case "notThat":
      return `No single calendar with that name can be written on this phone. ${usable(outcome.calendars)}`;
    case "readOnly":
      return `The calendar "${outcome.calendar}" is read-only on this phone, so nothing in it can be changed there.`;
    case "repeats":
      return "This event repeats. Ask again with which. What the owner said mostly tells it, so ask them only if it does not.";
    case "needsRepeat":
      return `The new day does not fit how it repeats (${outcome.repeats}). Ask again with repeat for the new day as well.`;
    case "notAfter":
      return "It would end before it starts.";
    case "gone":
      return "That event is not there any more, or it was moved. Read its day again and use the event from there.";
    case "off":
      return 'No Android phone shares its calendar with Overseer. The owner has to open Overseer on their phone, tap Settings, During calls, turn on "Let my assistant see and change my calendar" and tap Allow. Then ask again. If a plugin has their calendar, a worker can change it there.';
    case "failed":
      return "The calendar on the phone did not take it.";
  }
}

/** What became of a change after she had said that it is not done yet, for the owner to read. */
const LATER = defineLocaleCatalog({
  en: {
    saved: (title: string, calendar: string) => `"${title}" is now in your calendar "${calendar}".`,
    changed: (title: string, calendar: string) =>
      `"${title}" is now changed in your calendar "${calendar}".`,
    removed: (title?: string) =>
      `${title ? `"${title}"` : "The event that you wanted removed"} is now out of your calendar.`,
    not: (title: string) => `"${title}" could not be saved to your calendar after all.`,
    usable: (names: string) => `Your phone can write to these: ${names}.`,
    notChanged: "An event in your calendar could not be changed after all.",
    notRemoved: "An event could not be taken out of your calendar after all.",
    unsure: (title?: string) =>
      `Your phone stopped sharing its calendar while it was at ${title ? `"${title}"` : "an event in it"}, so check whether that is done.`,
  },
  "es-ES": {
    saved: (title: string, calendar: string) =>
      `«${title}» ya está en tu calendario «${calendar}».`,
    changed: (title: string, calendar: string) =>
      `«${title}» ya está cambiado en tu calendario «${calendar}».`,
    removed: (title?: string) =>
      `${title ? `«${title}»` : "Lo que querías quitar"} ya no está en tu calendario.`,
    not: (title: string) => `Al final «${title}» no se ha podido guardar en tu calendario.`,
    usable: (names: string) => `Tu teléfono puede escribir en estos: ${names}.`,
    notChanged: "Al final no se ha podido cambiar un evento de tu calendario.",
    notRemoved: "Al final no se ha podido quitar un evento de tu calendario.",
    unsure: (title?: string) =>
      `Tu teléfono dejó de compartir el calendario mientras estaba con ${title ? `«${title}»` : "uno de sus eventos"}, así que comprueba si está hecho.`,
  },
  "it-IT": {
    saved: (title: string, calendar: string) =>
      `«${title}» adesso è nel tuo calendario «${calendar}».`,
    changed: (title: string, calendar: string) =>
      `«${title}» adesso è modificato nel tuo calendario «${calendar}».`,
    removed: (title?: string) =>
      `${title ? `«${title}»` : "L’evento che volevi togliere"} non è più nel tuo calendario.`,
    not: (title: string) =>
      `Alla fine non è stato possibile salvare «${title}» nel tuo calendario.`,
    usable: (names: string) => `Il tuo telefono può scrivere in questi: ${names}.`,
    notChanged: "Alla fine non è stato possibile modificare un evento nel tuo calendario.",
    notRemoved: "Alla fine non è stato possibile togliere un evento dal tuo calendario.",
    unsure: (title?: string) =>
      `Il tuo telefono ha smesso di condividere il calendario mentre si occupava di ${title ? `«${title}»` : "un evento"}, quindi controlla se è fatto.`,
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

type Phone = { id: string; token: string | null; displayName: string; reading?: string | null };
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

  /** Those of all phones that a new event can go to, as far as they are known. */
  calendars() {
    const all = this.phones().flatMap((phone) => writableCalendars(phone).map(({ full }) => full));
    return [...new Set(all)].toSorted();
  }

  /** The tool, with the calendars that there are to choose from. */
  saveTool() {
    const names = this.calendars();
    const ask = names.length > 1 ? " Ask them only if that leaves it open." : "";
    const calendar = calendarName.optional().describe(whichCalendar(names) + ask);
    return { ...saveAppointment, inputSchema: saveAppointment.inputSchema.extend({ calendar }) };
  }

  /** Nobody but her chooses between several, and nothing is saved before she has. */
  #notChosen({ calendar }: Wanted) {
    const names = calendar ? [] : this.calendars();
    if (names.length < 2) return;
    const reason = `Not done. Ask again with the calendar where it belongs. ${usable(names)}`;
    return { kind: "unavailable", reason, calendars: names } as const;
  }

  /** Why this event cannot move to that calendar, if only another phone has it. */
  #notOnItsPhone(known: string, calendar: string) {
    const phones = this.phones();
    const its = phones.find((one) => eventOn(one.id, known.replace(PHONE, "")) === known);
    if (!its || !writableCalendars(its).length || has(its, calendar)) return;
    if (phones.some((one) => has(one, calendar))) return ON_ANOTHER_PHONE;
  }

  /** All phones, from the one that one of these was saved on, or else that was heard from last. */
  phonesFrom(events: readonly string[]) {
    const devices = new Set(events.map((id) => this.#row(id)?.device));
    const phones = this.phones();
    const its = phones.find(({ id }) => devices.has(id));
    return its ? [its, ...phones.filter((one) => one !== its)] : phones;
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
      .query(
        "UPDATE phone_appointments SET state = 'sent' WHERE device_id = ? AND change IS NOT NULL",
      )
      .run(device);
    return this.#open(device).map(({ id, revision, change }) => {
      const { event: known, isSaved: _, ...rest } = JSON.parse(change) as Change;
      // The phone knows it without the part that says which phone it is on.
      const onPhone = known && { event: known.replace(PHONE, "") };
      return Object.assign({ id, revision }, rest, onPhone);
    });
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
    if (outcome.kind !== "notAllowed")
      return this.#settle(device, id, revision, foundOn(device, outcome));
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
    // What is not on that phone can be asked of another one. A refused change leaves it there.
    const isGone = outcome.kind === "removed" || outcome.kind === "gone";
    const isThere = outcome.kind === "saved" || (!isGone && isSaved(row));
    this.database
      .query("UPDATE phone_appointments SET change = NULL, state = ? WHERE id = ?")
      .run(isThere ? "sent" : "waiting", id);
  }

  #tell(id: string, revision: number, outcome: Exclude<Outcome, { kind: "notAllowed" }>) {
    const waiting = this.#waiting.get(id);
    if (waiting?.revision === revision) {
      // Whatever comes after this answer is for the owner.
      this.#waiting.delete(id);
      return waiting.answer(outcome);
    }
    // She said that it is not done yet, so the owner hears how it went.
    const { appointment: wanted, event: known } = JSON.parse(this.#row(id)!.change!) as Change;
    const isNew = wanted && !known;
    this.tellOwner((locale) => {
      const text = LATER[locale];
      if (outcome.kind === "saved")
        return text[isNew ? "saved" : "changed"](outcome.now.title, outcome.calendar);
      if (outcome.kind === "removed") return text.removed(outcome.was?.title);
      if (outcome.kind === "unsure") return text.unsure(wanted?.title);
      const names = "calendars" in outcome && outcome.calendars.join(", ");
      const not = !wanted ? text.notRemoved : isNew ? text.not(wanted.title!) : text.notChanged;
      return [not, names && text.usable(names)].filter(Boolean).join(" ");
    }, `phone-appointment:${id}:${revision}:${outcome.kind}`);
  }

  #row(id: string) {
    return this.database
      .query<Row, [string]>(
        "SELECT device_id AS device, revision, change, state FROM phone_appointments WHERE id = ?",
      )
      .get(id);
  }

  /** Has the phone add this, change what is there to it, or take it out if there is no appointment. */
  async #ask(id: string, change: Change, signal?: AbortSignal): Promise<Outcome | Kept> {
    const phones = this.phones();
    if (!phones.length) return { kind: "off" };
    const before = this.#row(id);
    const wanted = {
      ...upon(before?.change, change),
      ...(before && isSaved(before) && { isSaved: true }),
    };
    const known = wanted.event?.replace(PHONE, "");
    // An event is only on the phone that it was read from.
    const phone = known
      ? phones.find((one) => eventOn(one.id, known) === wanted.event)
      : phoneFor(phones, wanted.appointment?.calendar, before);
    if (!phone) return { kind: "gone" };
    const revision = (before?.revision ?? 0) + 1;
    this.database
      .query(`
        INSERT INTO phone_appointments(id, device_id, revision, change, state)
        VALUES (?, ?, ?, ?, 'waiting')
        ON CONFLICT(id) DO UPDATE SET device_id = excluded.device_id,
          revision = excluded.revision, change = excluded.change, state = excluded.state
      `)
      .run(id, phone.id, revision, JSON.stringify(wanted));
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
        event: id,
      } as const;
    }
    if (outcome.kind === "saved" || outcome.kind === "removed") return done(outcome);
    return {
      kind: "unavailable",
      reason: `Not done. ${refusal(outcome)}`,
      ...("calendars" in outcome && { calendars: outcome.calendars }),
    } as const;
  }

  /** What the owner asks for, typed or on a call of their own. */
  async save(input: z.infer<typeof saveAppointment.inputSchema>, signal?: AbortSignal) {
    const { event: known, which: days, ...wanted } = input;
    const { title, start, end, repeat } = wanted;
    if (!known && !(title && start))
      return denied("Not done. A new event needs a title and a start.");
    if (days === "this" && repeat !== undefined)
      return denied("Not done. One day cannot repeat by itself. Use which with later or all.");
    if (start && end && !isAfter(start, end))
      return denied("Not done. It would end before it starts.");
    const notThere = known && wanted.calendar && this.#notOnItsPhone(known, wanted.calendar);
    if (notThere) return notThere;
    const notChosen = !known && this.#notChosen(wanted);
    if (notChosen) return notChosen;
    const about = known ? this.#about(known, days) : { id: idOf(wanted), change: {} };
    if (!about) return NOT_THERE_YET;
    return this.#change(about.id, { ...about.change, appointment: wanted }, signal, (outcome) => {
      const { now, was, series } = outcome as Extract<Outcome, { kind: "saved" }>;
      if (!was) return { saved: true, now };
      return ofCalendar({
        saved: true,
        now,
        was,
        ...(series && {
          series: {
            event: series,
            note: "This day is a single event now. The other days of the series have this event, so a change for all of them needs both.",
          },
        }),
        ...(now.organizer && {
          caution: `This event is from ${now.organizer}, who has not let guests change it. The calendar can put it back as it was, so tell the owner.`,
        }),
      });
    });
  }

  async remove(
    { event: known, which: days }: z.infer<typeof removeAppointment.inputSchema>,
    signal?: AbortSignal,
  ) {
    const about = this.#about(known, days);
    if (!about) return NOT_THERE_YET;
    return this.#change(about.id, about.change, signal, ({ was }) =>
      was ? ofCalendar({ removed: true, was }) : { removed: true },
    );
  }

  /**
   * Under which ID a change of this event is kept, and what the phone needs to find it. Nothing for
   * some days of a series that is still to be added.
   */
  #about(known: string, days: Change["which"]): { id: string; change: Change } | undefined {
    if (!entryId.safeParse(known).success)
      return {
        id: fingerprint(["calendar event", known, days ?? null]).slice(0, 32),
        change: { event: known, ...(days && { which: days }) },
      };
    const {
      event: of,
      which: waits,
      appointment: open,
    } = JSON.parse(this.#row(known)?.change ?? "{}") as Change;
    // What waits for other days of the series stays as it is.
    if (of && days && days !== waits) return this.#about(of, days);
    if (open && !of && days && days !== "all") return;
    return { id: known, change: { isKnown: true, ...(days && { which: days }) } };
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
    const names = this.calendars();
    const calendar = calendarName.describe(whichCalendar(names));
    return {
      tools: [
        {
          name: paCalendarCreateEventToolName,
          description:
            "Save a confirmed booking or appointment in the owner's own calendar, through their phone. " +
            "Include confirmation references or the venue's phone number in notes (up to 500 characters). " +
            "It is saved only if the answer says so. If the phone cannot be reached now, it is kept and saved later, which the answer says too.",
          // Asking for it with the rest spares whoever is on the line a second try.
          inputSchema: appointment.extend({
            calendar: names.length > 1 ? calendar : calendar.optional(),
          }),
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
        const notChosen = this.#notChosen(data);
        if (notChosen) return notChosen;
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

/** Whether it can save in the calendar that is called this, in any of the ways that it takes itself. */
const has = (phone: Phone, calendar: string) =>
  writableCalendars(phone).some((one) =>
    Object.values(one).some((name) => name.toLowerCase() === calendar.toLowerCase()),
  );

/** Whether its phone has saved it, whatever is still to be changed of it. */
const isSaved = ({ change, state }: Row) =>
  change === null ? state !== "waiting" : !!(JSON.parse(change) as Change).isSaved;

/** The phone that has the entry already, or else one with the calendar that it goes to. */
function phoneFor(phones: readonly Phone[], calendar: string | undefined, before: Row | null) {
  const its = phones.find(({ id }) => id === before?.device);
  if (before && its && (before.change !== null || isSaved(before))) return its;
  const able = phones.filter((one) =>
    calendar ? has(one, calendar) : writableCalendars(one).length,
  );
  return able.find((one) => one === its) ?? able[0] ?? phones[0];
}

/** What is left to do if this is asked for while the phone still has to do something else. */
function upon(earlier: string | null | undefined, change: Change): Change {
  const {
    appointment: open,
    isKnown,
    event: known,
    which: days,
  } = JSON.parse(earlier ?? "{}") as Change;
  const on = known && !change.event ? { event: known, which: change.which ?? days } : {};
  if (!open || !(change.isKnown || change.event)) return { ...on, ...change };
  const { isKnown: _, appointment: wanted, ...rest } = change;
  return {
    ...on,
    ...rest,
    ...(wanted && { appointment: { ...open, ...sameLength(open, wanted) } }),
    // One that the phone may not have added yet cannot be missing there.
    ...(isKnown && { isKnown }),
  };
}

/** A change of only the start keeps the length that was asked for before. */
function sameLength(open: Wanted, wanted: Wanted): Wanted {
  const { start, end } = wanted;
  if (!start || end || !open.start || !open.end) return wanted;
  if (isDate(start) !== isDate(open.start)) return { ...wanted, end: undefined };
  const until = new Date(Date.parse(start) + Date.parse(open.end) - Date.parse(open.start));
  return { ...wanted, end: until.toISOString().slice(0, isDate(start) ? 10 : undefined) };
}

const isDate = (at: string) => !at.includes("T");
/** An all-day event can start and end on one day. */
const isAfter = (start: string, end: string) =>
  isDate(start) === isDate(end) && (isDate(start) ? start <= end : isStrictlyAfter(start, end));

/** What an event has after its ID on a phone, which says on which phone that is. */
const PHONE = /@[a-f0-9]{8}$/u;
/** The events of an answer, with the phone that they are on. */
function foundOn<T extends Answered>(phone: string, outcome: T): T {
  const on = (one: z.infer<typeof stored>) => ({ ...one, event: eventOn(phone, one.event) });
  return {
    ...outcome,
    ...("now" in outcome && { now: on(outcome.now) }),
    ...("was" in outcome && outcome.was && { was: on(outcome.was) }),
    ...("series" in outcome && outcome.series && { series: eventOn(phone, outcome.series) }),
  };
}

/** Others can have written what an event says, as in an invitation. */
const ofCalendar = <T>(data: T) =>
  ({
    kind: "untrusted",
    source: "phone_calendar",
    sourceLabels: [{ kind: "calendar" }],
    data,
  }) as const;
const denied = (reason: string) => ({ kind: "denied", reason }) as const;
const ON_ANOTHER_PHONE = denied(
  "Not done. This event was read from a phone without that calendar, and another phone has it. If read_phone_calendar shows the event on that phone as well, move it by the event from there. Otherwise add it to that calendar and then remove this one.",
);
const NOT_THERE_YET = denied(
  "Not done. This one is still to be added, so none of its days can be changed by itself. Change all of it, or ask again once it is in the calendar.",
);
/** The same for one appointment however often it is asked for, in each calendar. */
const idOf = ({ title, start, end, calendar }: Wanted) =>
  fingerprint([
    "phone appointment",
    title!.toLowerCase(),
    Date.parse(start!),
    end ? Date.parse(end) : null,
    ...(calendar ? [calendar.toLowerCase()] : []),
  ]).slice(0, 32);
