import { dayIn, daysOf } from "../apps/control/src/device-calendar.ts";

type Event = { title: string; start: string; endExclusive: string; allDay: false };
type Days = { from: string; to: string };

/**
 * The owner's phone with its calendar, as the only one there is. It is asleep until a push wakes it,
 * and then answers as the app does, after the seconds that a phone takes. `onAsked` hears of each
 * range of days.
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
    const response = await send("PUT", "reading?days=1", {
      kind: "calendar",
      revision: ++revision,
      canRefresh: true,
      reading: reading({ from: day(-2), to: day(3) }),
    });
    const { asked } = (await response.json()) as { asked: (Days & { id: string })[] };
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
