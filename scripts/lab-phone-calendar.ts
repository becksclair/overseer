import { dayIn, daysOf } from "../apps/control/src/device-calendar.ts";

type Event = {
  title: string;
  start: string;
  endExclusive: string;
  allDay: boolean;
  event: string;
  calendar: string;
  location?: string;
  notes?: string;
  repeats?: string;
  reminders: number[];
  /** The app marks what it was asked to add. */
  madeByYou?: true;
};
type Days = { from: string; to: string };
type Wanted = {
  title?: string;
  start?: string;
  end?: string;
  location?: string;
  notes?: string;
  repeat?: string;
  reminders?: number[];
  calendar?: string;
  timeZone?: string;
};
/** What the phone has to do. Without an appointment the event is taken out. */
type Change = {
  id: string;
  revision: number;
  event?: string;
  which?: "this" | "later" | "all";
  appointment?: Wanted;
  isKnown?: true;
};
/** The owner's main calendar, and the only one on the phone. */
const CALENDAR = "Home";
const DAY_MS = 86_400_000;
const later = (at: string, ms: number) => {
  const moved = new Date(Date.parse(at) + ms).toISOString();
  return at.includes("T") ? moved : moved.slice(0, 10);
};

/**
 * The owner's phone with its calendar, as the only one there is. It is asleep until a push wakes it,
 * and then answers as the app does, after the seconds that a phone takes. `onAsked` hears of each
 * range of days. `events` is what is in the calendar now, with one row for each day of a series.
 */
export function labPhoneCalendar(
  given: readonly {
    title: string;
    start: string;
    end: string;
    /** On so many days, a week apart. */
    weeks?: number;
    madeByYou?: true;
  }[],
  timeZone: string,
  onAsked: (days: Days) => void,
  onAnswered?: () => void,
) {
  const date = dayIn(timeZone);
  let row = 0;
  const events: Event[] = given.flatMap(({ title, start, end, weeks, madeByYou }) => {
    const id = ++row;
    return Array.from({ length: weeks ?? 1 }, (_, n) => {
      const from = later(start, n * 7 * DAY_MS);
      return {
        title,
        start: from,
        endExclusive: later(end, n * 7 * DAY_MS),
        allDay: !start.includes("T"),
        event: `${id}@${Date.parse(from)}`,
        calendar: CALENDAR,
        reminders: [],
        ...(weeks && { repeats: "FREQ=WEEKLY" }),
        ...(madeByYou && { madeByYou }),
      };
    });
  });
  /** The copy of the days around today says less than the days that the phone is asked for. */
  const reading = ({ from, to }: Days, isCopy = false) => ({
    observedAt: new Date().toISOString(),
    timeZone,
    events: events
      .filter((event) => {
        const { first, last } = daysOf(event, date);
        return first <= to && last >= from;
      })
      .map(({ title, start, endExclusive, allDay, reminders: _reminders, ...details }) =>
        Object.assign({ title, start, endExclusive, allDay }, isCopy ? {} : details),
      ),
  });
  const stored = ({ endExclusive, allDay, madeByYou: _madeByYou, ...event }: Event) => ({
    ...event,
    end: allDay ? later(endExclusive, -DAY_MS) : endExclusive,
  });
  const byRequest = new Map<string, string>();
  function change({ id, event: ref, which, appointment: wanted, isKnown }: Change) {
    const { calendar = CALENDAR } = wanted ?? {};
    if (calendar.toLowerCase() !== CALENDAR.toLowerCase())
      return { kind: "notThat", calendars: [CALENDAR] };
    const known = events.find(({ event }) => event === (ref ?? byRequest.get(id)));
    if (!known && (ref || isKnown)) return { kind: "gone" };
    if (!known && !wanted) return { kind: "removed" };
    if (known?.repeats && !which) return { kind: "repeats" };
    const series = known?.event.split("@")[0];
    const meant = events.filter(
      (one) =>
        one === known ||
        (known?.repeats &&
          which !== "this" &&
          one.event.split("@")[0] === series &&
          (which === "all" || one.start >= known.start)),
    );
    const was = known && stored(known);
    if (!wanted) {
      for (const one of meant) events.splice(events.indexOf(one), 1);
      return { kind: "removed", was };
    }

    const { start, end, repeat, timeZone: _, ...rest } = wanted;
    const allDay = !(start ?? known!.start).includes("T");
    const length = known ? Date.parse(known.endExclusive) - Date.parse(known.start) : 3_600_000;
    const from = start ?? known!.start;
    const until = end
      ? later(end, allDay ? DAY_MS : 0)
      : later(from, allDay ? DAY_MS : known?.allDay ? 3_600_000 : length);
    const by = known ? Date.parse(from) - Date.parse(known.start) : 0;
    const lasts = Date.parse(until) - Date.parse(from);
    const isNew = !known;
    if (isNew) {
      const event = `${++row}@${Date.parse(from)}`;
      const added = { title: "", start: from, endExclusive: until, allDay, event };
      meant.push({ ...added, calendar: CALENDAR, reminders: [], madeByYou: true });
      events.push(meant[0]!);
      byRequest.set(id, event);
    }
    const now = known ?? meant[0]!;
    for (const one of meant) {
      const at = isNew || one === known ? from : later(one.start, by);
      Object.assign(one, rest, { start: at, endExclusive: later(at, lasts), allDay });
      Object.assign(one, { event: `${one.event.split("@")[0]}@${Date.parse(at)}` });
      if (repeat !== undefined) one.repeats = repeat;
      if (which === "this") delete one.repeats;
    }
    return { kind: "saved", calendar: CALENDAR, now: stored(now), ...(was && { was }) };
  }
  let phone: { url: string; credential: string } | undefined;
  let isOn = true;
  let mayChange = true;
  let revision = 0;
  async function send(method: string, path: string, body: object) {
    const response = await fetch(`${phone!.url}/${path}`, {
      method,
      headers: { authorization: `Bearer ${phone!.credential}` },
      body: JSON.stringify(body),
    });
    if (!response.ok) throw new Error(`The daemon refused ${path}: ${response.status}`);
    return response;
  }
  const day = (by: number) => date.format(Date.now() + by * 86_400_000);
  async function upload() {
    const response = await send("PUT", "reading?days=1&saves=any", {
      kind: "calendar",
      revision: ++revision,
      canRefresh: true,
      reading: reading({ from: day(-2), to: day(3) }, true),
    });
    const { asked, appointments } = (await response.json()) as {
      asked: (Days & { id: string })[];
      appointments: Change[];
    };
    for (const one of appointments)
      await send("POST", "appointment", {
        id: one.id,
        revision: one.revision,
        outcome: mayChange ? change(one) : { kind: "notAllowed" },
      });
    for (const { id, ...days } of asked) {
      onAsked(days);
      await send("POST", "calendar-days", { id, reading: reading(days) });
      onAnswered?.();
    }
  }
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const { message } = (await request.json()) as { message: { data: Record<string, string> } };
      if (isOn && message.data.phoneCalendar)
        setTimeout(() => void upload().catch((error: unknown) => console.error(error)), 2_500);
      return new Response();
    },
  });
  return {
    events,
    /** Those that were not there at first. */
    added: () => events.filter(({ event }) => Number(event.split("@")[0]) > given.length),
    pushes: { url: server.url.href, port: server.port! },
    /** The owner turned sharing on, so the first copy goes out. */
    async share(as: { url: string; credential: string }) {
      phone = as;
      await upload();
    },
    /** Whether Android lets the app change the calendar. */
    allow(changes: boolean) {
      mayChange = changes;
    },
    turn(on: boolean) {
      isOn = on;
    },
    close: () => server.stop(true),
  };
}
