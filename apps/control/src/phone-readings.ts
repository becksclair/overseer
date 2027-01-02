import type { OperatorToolBinding } from "@overseer/operator-contract";
import type { Database } from "bun:sqlite";
import { z } from "zod";
import { untilAborted } from "./live-context-briefing.ts";
import { dayIn, daysOf, deviceCalendar } from "./device-calendar.ts";
import { fitting } from "./phone-records.ts";
import { fingerprint } from "./portable-mcp-target.ts";

const common = {
  revision: z.int().positive(),
  canRefresh: z.boolean(),
};
const observedAt = z.iso.datetime();
const location = z.strictObject({
  observedAt,
  latitude: z.number().min(-90).max(90),
  longitude: z.number().min(-180).max(180),
  accuracyMeters: z.number().nonnegative().optional(),
});
const phoneCalendar = z.strictObject({
  name: z.string(),
  account: z.string(),
  isOn: z.boolean(),
  isSynced: z.boolean(),
  /** An older app does not say, and an older daemon takes no reading with it. */
  canWrite: z.boolean().optional(),
});
export type PhoneCalendar = z.infer<typeof phoneCalendar>;
const calendar = z.strictObject({
  observedAt,
  timeZone: z.string().min(1),
  events: deviceCalendar.shape.events,
  /** All that the phone has, also those whose events are left out. An older app does not say. */
  calendars: z.array(phoneCalendar).optional(),
});
// null withdraws access. An absent observation means a failed fix or calendar query.
export const phoneUpdate = z.discriminatedUnion("kind", [
  z.strictObject({ ...common, kind: z.literal("calendar"), reading: calendar.nullish() }),
  z.strictObject({
    ...common,
    kind: z.literal("location"),
    reading: location.nullish(),
    requested: z.boolean().optional(),
  }),
]);
/** The events of the days that a phone was asked for. Without a reading, it could not read them. */
export const calendarDays = z.strictObject({ id: z.uuid(), reading: calendar.optional() });
type Update = z.infer<typeof phoneUpdate>;
type Kind = Update["kind"];
type Calendar = z.infer<typeof calendar>;
/** The first and the last day, in the time zone of the phone. */
export type Days = { from: string; to: string };
/** An `urgent` one also wakes a phone that is asleep. */
export type PhoneRefresh = (token: string, kind: Kind, urgent?: boolean) => Promise<void>;
type Device = {
  id: string;
  token: string | null;
  displayName: string;
  reading: string | null;
  canRefresh: number;
};

const freshness =
  "If lastKnown, say how old it is (if the phone clock is ahead, age is unknown). A later change may be missing.";
const tool = <T extends z.ZodType>(kind: Kind, description: string, inputSchema: T) => ({
  name: `read_phone_${kind}`,
  description: description + " " + freshness,
  inputSchema,
  validateRawArguments: true as const,
});
const days = z.strictObject({ from: z.iso.date().optional(), to: z.iso.date().optional() });
export const phoneTools = {
  calendar: tool(
    "calendar",
    "Read the owner's shared phone calendars, including responses and availability. For any date, past or to come, pass from and to: the first and the last day, in the phone's time zone. One of them alone means that day. To find an event whose day you do not know, pass a wide range, such as the coming months. The phone itself is asked, which can take some seconds. With them, events that you added say madeByYou. Without them it answers from the copy that the phone keeps here, from two days before observedAt to three days after. A day that no reading covers is unknown, not free. If leftOutFrom is there, events that start on that day or later are left out, so ask again from it.",
    days,
  ),
  location: tool(
    "location",
    "Get the owner's phone location, including observation time and accuracy when known. Use its coordinates as the center for nearby places.",
    z.strictObject({}),
  ),
};
export const phoneReadNames = new Set(Object.values(phoneTools).map((entry) => entry.name));
const key = (id: string, kind: Kind) => `${kind}:${id}`;
const recent = (age: number) => age >= 0 && age < 60_000;

const DAY_MS = 86_400_000;
const moved = (day: string, by: number) =>
  new Date(Date.parse(day) + by * DAY_MS).toISOString().slice(0, 10);
/** The days that the copy a phone keeps here holds, as `CallCalendar.Window.around` reads them. */
export function covered({
  observedAt: at,
  timeZone,
}: Pick<Calendar, "observedAt" | "timeZone">): Days {
  const day = dayIn(timeZone).format(Date.parse(at));
  return { from: moved(day, -2), to: moved(day, 3) };
}

type Event = Calendar["events"][number];
/** The ID of an event on this phone. Another one has other events under the same numbers. */
export const eventOn = (phone: string, event: string) =>
  `${event}@${fingerprint(["phone", phone]).slice(0, 8)}`;
/** Of what an event says, only the owner's own requests get more. */
const withoutDetails = ({
  title,
  start,
  endExclusive,
  allDay,
  responseStatus,
  availability,
}: Event) => ({
  title,
  start,
  endExclusive,
  allDay,
  ...(responseStatus && { responseStatus }),
  ...(availability && { availability }),
});
const withoutNotes = ({ notes, ...rest }: Event) => ({ ...rest, ...(notes && { hasNotes: true }) });

/** Its events of these days, in whole days and as many as fit in one answer. `phone` is for the owner. */
function eventsOf({ events, timeZone }: Calendar, { from, to }: Days, phone?: string) {
  const date = dayIn(timeZone);
  const byDay = new Map<string, Calendar["events"]>();
  for (const event of events) {
    const { first, last } = daysOf(event, date);
    if (last < from || first > to) continue;
    const day = first < from ? from : first;
    const ofDay = byDay.get(day);
    if (ofDay) ofDay.push(event);
    else byDay.set(day, [event]);
  }
  const all = [...byDay].toSorted(([a], [b]) => (a < b ? -1 : 1));
  const fit = <T>(told: (event: Event) => T) => {
    const whole = all.map(([day, ofDay]) => [day, ofDay.map(told)] as const);
    const shown = [...fitting(whole)];
    return {
      events: shown.flatMap(([, ofDay]) => ofDay),
      ...(shown.length < whole.length && { leftOutFrom: whole[shown.length]![0] }),
    };
  };
  if (!phone) return fit(withoutDetails);
  const found = (one: Event) => ({
    ...one,
    ...(one.event && { event: eventOn(phone, one.event) }),
  });
  const whole = fit(found);
  // More days are worth more than their notes.
  return "leftOutFrom" in whole ? fit((one) => withoutNotes(found(one))) : whole;
}

/**
 * The calendars of a phone that an event can be saved in. They are those of its last reading, so that
 * nobody has to wait for the phone to choose one. `full` is the only name that is always clear.
 */
export function writableCalendars({ reading }: { reading?: string | null }) {
  const { calendars = [] } = JSON.parse(reading ?? "{}") as Partial<Calendar>;
  return calendars
    .filter(({ isOn, isSynced, canWrite = true }) => isOn && isSynced && canWrite)
    .map(({ name, account }) => ({ name, account, full: `${name} (${account})` }));
}

/** Which calendars the phone has, for the owner only, and what that says of one that is not seen. */
function calendarsOf({ calendars, events }: Calendar) {
  if (!calendars)
    return {
      aboutCalendars:
        "The Overseer app on this phone is from before it could list the phone's calendars. Whether the phone has one that is not seen here, or has it switched off, is unknown. An update helps.",
    };
  return {
    calendars: calendars.map(({ account, ...one }) => {
      const isShared = calendars.filter(({ name }) => name === one.name).length > 1;
      return isShared ? { ...one, account } : one;
    }),
    aboutCalendars: [
      "These are all the calendars on this phone. Events are read only from those that are on.",
      events.some((event) => !event.calendar) &&
        "These events do not say which one they are from. The phone tells that when it is asked with from and to.",
      calendars.some(({ isOn }) => !isOn) &&
        "The owner can switch one on in the phone's calendar app. Samsung Calendar: Menu, Manage calendars, its switch. Google Calendar: Menu, the box beside its name.",
      // With all of it on, sync can still be why an event is missing.
      "isSynced is only a calendar's own setting, and also true of one kept only on the phone or with sync off for its whole account. So events can be out of date all the same. The sync of an account is in Android's settings, under accounts.",
      calendars.some(({ isSynced }) => !isSynced) &&
        "One that is not synced can lack events. Google Calendar has its Sync switch: Menu, Settings, its name. The account's main calendar has none there and goes by the sync of the account.",
    ]
      .filter(Boolean)
      .join(" "),
  };
}

const UNANSWERED = {
  noPush: "Overseer could not wake this phone, so it was not asked for these days.",
  noAnswer:
    "The phone did not answer in time. It may be off or without a connection, or need longer for this many days.",
  olderApp:
    "The Overseer app on this phone is from before it could read other days. An update helps.",
  unread: "The phone answered that it could not read its calendar just now.",
};
/** What the owner has to do before a phone can change its calendar. */
export const OLDER_APP =
  "The Overseer app on the phone is too old to change the calendar. The owner has to open it there and tap Update when it offers that.";
type Answer = Calendar | keyof typeof UNANSWERED;
type Asked = { device: string; days: Days; answer: (answer: Answer) => void };

/** One copy per source per paired device. Only the authenticated device route can update it. */
export class PhoneReadings {
  readonly #pending = new Map<string, ReturnType<typeof Promise.withResolvers<void>>>();
  readonly #asked = new Map<string, Asked>();
  constructor(
    private readonly database: Database,
    private readonly isOwnerPhone: (id: string) => boolean,
    private readonly push?: PhoneRefresh,
    private readonly now = Date.now,
    private readonly deadline = () => AbortSignal.timeout(5_000),
    /** How long a phone may take to wake up and read the days it is asked for. */
    private readonly patience = () => AbortSignal.timeout(15_000),
  ) {}

  /**
   * `answersDays` says that the app looks at what `asked` returns. Nothing if this phone may not send
   * it. An upload can be overtaken by a later one, and then it is not the `isLatest`.
   */
  accept(id: string, update: Update, answersDays = false) {
    const { kind, revision, reading, canRefresh } = update;
    // A device moved to the phone line can still withdraw its own old copy.
    if (reading !== null && !this.isOwnerPhone(id)) return;
    const updated = this.database
      .query(`
      INSERT INTO phone_readings(device_id, kind, revision, reading, can_refresh)
      SELECT device_id, ?, ?, ?, ? FROM android_devices WHERE device_id = ? AND status = 'active'
      ON CONFLICT(device_id, kind) DO UPDATE SET revision=excluded.revision,
        can_refresh=excluded.can_refresh,
        reading=CASE WHEN ? THEN phone_readings.reading ELSE excluded.reading END
      WHERE excluded.revision > phone_readings.revision
    `)
      .run(
        kind,
        revision,
        reading ? JSON.stringify(reading) : null,
        canRefresh && reading !== null ? 1 : 0,
        id,
        reading === undefined ? 1 : 0,
      );
    // A resume can upload an old fix while the requested sample is still being taken.
    if (
      updated.changes &&
      (update.kind === "calendar" ||
        update.requested ||
        !canRefresh ||
        reading === null ||
        (reading && recent(this.now() - Date.parse(reading.observedAt))))
    )
      this.#pending.get(key(id, kind))?.resolve();
    // Neither one that stopped sharing nor an older app will answer.
    if (updated.changes && kind === "calendar" && (reading === null || !answersDays))
      for (const asked of this.#asked.values()) if (asked.device === id) asked.answer("olderApp");
    return { isLatest: updated.changes > 0 };
  }

  /** What this phone is being asked for. */
  asked(device: string) {
    return [...this.#asked].flatMap(([id, asked]) =>
      asked.device === device ? [{ id, ...asked.days }] : [],
    );
  }

  answer(device: string, { id, reading }: z.infer<typeof calendarDays>) {
    const asked = this.#asked.get(id);
    if (asked?.device === device) asked.answer(reading ?? "unread");
  }

  /** The owner's phones that share their calendar, from the one that was heard from last. */
  calendarPhones = () => this.#phones("calendar");

  #phones(kind: Kind) {
    return this.database
      .query<Device, [Kind]>(`
      SELECT d.device_id AS id, d.display_name AS displayName, t.token, r.reading, r.can_refresh AS canRefresh
      FROM phone_readings r JOIN android_devices d USING(device_id)
      LEFT JOIN android_handoff_tokens t USING(device_id)
      WHERE d.status = 'active' AND r.kind = ? AND (r.reading IS NOT NULL OR r.can_refresh)
      ORDER BY julianday(json_extract(r.reading, '$.observedAt')) DESC, d.device_id
    `)
      .all(kind)
      .filter(({ id }) => this.isOwnerPhone(id));
  }

  #refresh(kind: Kind, { id, token, reading, canRefresh }: Device) {
    if (
      !this.push ||
      !token ||
      !canRefresh ||
      (reading && recent(this.now() - Date.parse(JSON.parse(reading).observedAt)))
    )
      return;
    const name = key(id, kind);
    const pending = this.#pending.get(name);
    if (pending) return pending.promise;
    const answer = Promise.withResolvers<void>();
    this.#pending.set(name, answer);
    const timeout = this.deadline();
    timeout.addEventListener("abort", () => answer.resolve(), { once: true });
    void this.push(token, kind).catch(() => answer.resolve());
    return answer.promise.finally(() => this.#pending.delete(name));
  }

  /** Wakes the phone and waits for its events of these days, or for why there are none. */
  async #ask(phone: Device, wanted: Days, signal?: AbortSignal): Promise<Answer> {
    if (!this.push || !phone.token) return "noPush";
    const id = crypto.randomUUID();
    const { promise, resolve } = Promise.withResolvers<Answer>();
    this.#asked.set(id, { device: phone.id, days: wanted, answer: resolve });
    this.patience().addEventListener("abort", () => resolve("noAnswer"), { once: true });
    try {
      void this.push(phone.token, "calendar", true).catch(() => resolve("noPush"));
      // Once nobody waits, the phone is not to read these days any more.
      return await (signal ? untilAborted(promise, signal) : promise);
    } finally {
      this.#asked.delete(id);
    }
  }

  /** The copy that a phone keeps here, if it holds any of these days. */
  #copy(phone: Pick<Device, "reading">, wanted: Days) {
    if (!phone.reading) return;
    const reading = JSON.parse(phone.reading) as Calendar;
    const covers = covered(reading);
    if (covers.to < wanted.from || covers.from > wanted.to) return;
    const hasAll = covers.from <= wanted.from && covers.to >= wanted.to;
    return { reading, covers, isEnough: hasAll && this.#ageOf(reading).lastKnown === false };
  }

  #ageOf({ observedAt: at }: { observedAt: string }) {
    const age = this.now() - Date.parse(at);
    return { ageSeconds: age < 0 ? null : Math.floor(age / 1000), lastKnown: !recent(age) };
  }

  /** What `PhoneAppointments` keeps until the phones can write it, of any day. */
  #notWrittenYet() {
    const waiting = this.database.query<{ id: string; change: string }, [string]>(
      "SELECT id, change FROM phone_appointments WHERE device_id = ? AND change IS NOT NULL AND state <> 'withdrawn' ORDER BY rowid",
    );
    return this.#phones("calendar").flatMap(({ id: phone, displayName }) =>
      waiting.all(phone).map(({ id, change }) => {
        const { event, which, isKnown, isSaved, appointment } = JSON.parse(change);
        const isNew = !event && !isKnown && !isSaved;
        const waitsFor = !appointment ? "removal" : isNew ? "adding" : "change";
        return Object.assign(
          { device: displayName, event: event ?? id, waitsFor },
          which && { which },
          appointment,
        );
      }),
    );
  }

  /** What one phone has on these days, for the owner. */
  onPhone = async (id: string, wanted: Days) =>
    (await this.#days(wanted, true, undefined, id)).at(0);

  /** What each phone has on these days, or only one, or why that is unknown. */
  async #days(wanted: Days, isForOwner: boolean, signal?: AbortSignal, only?: string) {
    const answers = new Map(
      await Promise.all(
        this.#phones("calendar")
          .filter(({ id }) => !only || id === only)
          .map(async (phone) => [phone.id, await this.#ask(phone, wanted, signal)] as const),
      ),
    );
    // What a phone answers now is new, also if its clock is ahead.
    const known = ({ id, ...phone }: Device, answer: Answer) => {
      const told = (reading: Calendar, age: object = { lastKnown: false }) => ({
        observedAt: reading.observedAt,
        ...age,
        timeZone: reading.timeZone,
        ...eventsOf(reading, wanted, isForOwner ? id : undefined),
        ...(isForOwner && calendarsOf(reading)),
      });
      if (typeof answer === "object") {
        const isOlder = answer.events.length > 0 && !answer.events.some(({ event }) => event);
        return { ...told(answer), ...(isForOwner && isOlder && { cannotChange: OLDER_APP }) };
      }
      const copy = this.#copy(phone, wanted);
      // An older app, or a phone that could not read the days, may still have sent a new copy.
      if (copy?.isEnough) {
        const why = answer === "olderApp" ? OLDER_APP : UNANSWERED[answer];
        return { ...told(copy.reading), ...(isForOwner && { cannotChange: why }) };
      }
      const unknown = UNANSWERED[answer];
      if (!copy) return { unknown };
      const { reading, covers } = copy;
      return { unknown, copy: { covers, ...told(reading, this.#ageOf(reading)) } };
    };
    // A revocation or a change of phone-line role during the wait takes effect here too.
    return this.#phones("calendar").flatMap((phone) => {
      const answer = answers.get(phone.id);
      if (!answer) return [];
      return [Object.assign({ device: phone.displayName }, wanted, known(phone, answer))];
    });
  }

  /** What each phone last sent, once those that can have been asked for something newer. */
  async #latest(kind: Kind, isForOwner: boolean) {
    await Promise.all(this.#phones(kind).map((phone) => this.#refresh(kind, phone)));
    // A revocation or a change of phone-line role during the wait takes effect here too.
    return this.#phones(kind).flatMap(({ reading, displayName }) => {
      if (!reading) return [];
      const { calendars, ...value } = JSON.parse(reading);
      return [
        {
          ...value,
          device: displayName,
          ...this.#ageOf(value),
          ...(isForOwner && kind === "calendar" && calendarsOf({ ...value, calendars })),
        },
      ];
    });
  }

  /** Refresh the same paired phones as a location read. A stale fix cannot answer "near me". */
  async currentLocation() {
    await Promise.all(this.#phones("location").map((phone) => this.#refresh("location", phone)));
    const reading = this.#phones("location")[0]?.reading;
    if (!reading) return;
    const { latitude, longitude, observedAt: at } = location.parse(JSON.parse(reading));
    if (recent(this.now() - Date.parse(at))) return { latitude, longitude };
  }

  /** Somebody else can be on the line of what is not `isForOwner`. */
  bind(isForOwner = false): OperatorToolBinding {
    // Do not load calendar payloads or push tokens just to list the available tools.
    const kinds = [
      ...new Set(
        this.database
          .query<{ id: string; kind: Kind }, []>(`
        SELECT device_id AS id, kind FROM phone_readings JOIN android_devices USING(device_id)
        WHERE status = 'active' AND (reading IS NOT NULL OR can_refresh)
      `)
          .all()
          .filter(({ id }) => this.isOwnerPhone(id))
          .map(({ kind }) => kind),
      ),
    ];
    return {
      tools: kinds.map((kind) => phoneTools[kind]),
      invoke: async (name, args, { signal }) => {
        const kind = kinds.find((source) => phoneTools[source].name === name);
        if (!kind || !phoneTools[kind].inputSchema.safeParse(args).success || signal?.aborted)
          return { kind: "denied", reason: "Invalid phone read." };
        const { from, to } = days.parse(args);
        const wanted = { from: from ?? to, to: to ?? from } as Days;
        if (wanted.from > wanted.to)
          return { kind: "denied", reason: "Invalid phone read. from is later than to." };
        const read =
          from || to ? this.#days(wanted, isForOwner, signal) : this.#latest(kind, isForOwner);
        let readings;
        try {
          readings = await (signal ? untilAborted(read, signal) : read);
        } catch (error) {
          if (!signal?.aborted) throw error;
          return { kind: "denied", reason: "The phone read ended." };
        }
        const notWrittenYet = isForOwner && kind === "calendar" ? this.#notWrittenYet() : [];
        const told = notWrittenYet.length
          ? {
              notWrittenYet,
              aboutNotWrittenYet:
                "You asked for these before, and the phone writes them by itself once it can. Do not add them again. Each can still be changed or removed by its event.",
            }
          : undefined;
        const nothingKnown = !readings.length
          ? "No shared phone observation is available. The answer is unknown."
          : readings.every((one) => "unknown" in one && !one.copy)
            ? "Nothing is known of these days. They are not free, they are unknown."
            : undefined;
        if (nothingKnown && !told)
          return {
            kind: "unavailable",
            reason: [
              nothingKnown,
              ...readings.map((one) => `${one.device}: ${"unknown" in one && one.unknown}`),
            ].join(" "),
          };
        return {
          kind: "untrusted",
          source: `phone_${kind}`,
          sourceLabels:
            kind === "calendar"
              ? [{ kind }]
              : [{ kind }, { kind: "connector", ref: "phone_location" }],
          data: { readings, ...(nothingKnown && { aboutReadings: nothingKnown }), ...told },
        };
      },
    };
  }
}
