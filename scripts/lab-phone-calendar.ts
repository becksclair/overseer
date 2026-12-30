import { dayIn, daysOf } from "../apps/control/src/device-calendar.ts";

type Event = {
  title: string;
  start: string;
  endExclusive: string;
  allDay: false;
  entry?: string;
};
type Days = { from: string; to: string };
type Appointment = {
  title: string;
  start: string;
  end: string;
  location?: string;
  notes?: string;
  calendar?: string;
};
/** What the phone has to do. Without an appointment the entry is taken out. */
type Change = { id: string; revision: number; appointment?: Appointment; isKnown?: true };
/** The owner's main calendar, and the only one on the phone. */
const CALENDAR = "Home";

/**
 * The owner's phone with its calendar, as the only one there is. It is asleep until a push wakes it,
 * and then answers as the app does, after the seconds that a phone takes. `onAsked` hears of each
 * range of days. What she had it save is in `saved`, by its entry.
 */
export function labPhoneCalendar(
  events: readonly { title: string; start: string; end: string }[],
  timeZone: string,
  onAsked: (days: Days) => void,
) {
  const date = dayIn(timeZone);
  const all: Event[] = events.map(({ title, start, end }) => ({
    title,
    start,
    endExclusive: end,
    allDay: false,
  }));
  const reading = ({ from, to }: Days) => ({
    observedAt: new Date().toISOString(),
    timeZone,
    events: all.filter((event) => {
      const { first, last } = daysOf(event, date);
      return first <= to && last >= from;
    }),
  });
  const saved = new Map<string, Appointment>();
  function change({ appointment, id, isKnown }: Change) {
    const at = all.findIndex((event) => event.entry === id);
    if (appointment && at < 0 && isKnown) return { kind: "gone" };
    const { calendar = CALENDAR } = appointment ?? {};
    if (calendar.toLowerCase() !== CALENDAR.toLowerCase())
      return { kind: "notThat", calendars: [CALENDAR] };
    if (at >= 0) all.splice(at, 1);
    if (!appointment) {
      saved.delete(id);
      return { kind: "removed" };
    }
    const { title, start, end: endExclusive } = appointment;
    all.push({ title, start, endExclusive, allDay: false, entry: id });
    saved.set(id, { ...saved.get(id), ...appointment });
    return { kind: "saved", calendar: CALENDAR };
  }
  let phone: { url: string; credential: string } | undefined;
  let isOn = true;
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
    const response = await send("PUT", "reading?days=1&saves=1", {
      kind: "calendar",
      revision: ++revision,
      canRefresh: true,
      reading: reading({ from: day(-2), to: day(3) }),
    });
    const { asked, appointments } = (await response.json()) as {
      asked: (Days & { id: string })[];
      appointments: Change[];
    };
    for (const one of appointments)
      await send("POST", "appointment", {
        id: one.id,
        revision: one.revision,
        outcome: change(one),
      });
    for (const { id, ...days } of asked) {
      onAsked(days);
      await send("POST", "calendar-days", { id, reading: reading(days) });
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
    saved,
    pushes: { url: server.url.href, port: server.port! },
    /** The owner turned sharing on, so the first copy goes out. */
    async share(as: { url: string; credential: string }) {
      phone = as;
      await upload();
    },
    turn(on: boolean) {
      isOn = on;
    },
    close: () => server.stop(true),
  };
}
