import { labPhoneCalendar } from "./lab-phone-calendar.ts";
import { pretendedPhone } from "./lab-phone-files.ts";
import type { Lab } from "./live-awareness-lab.ts";
import type { Invented } from "./phone-files-fixture.ts";

/** The owner's phone with a calendar and files. What she saves there ends up in both. */
export function labPhone(
  plans: Parameters<typeof labPhoneCalendar>[0],
  files: Invented[],
  timeZone: string,
  calendarAnswered?: () => void,
) {
  const calendar = labPhoneCalendar(plans, timeZone, () => {}, calendarAnswered);
  const receipts: string[] = [];
  let report: (() => Promise<void>) | undefined;
  /** A push wakes the phone, which then looks for everything it is asked. */
  const pushes = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      await fetch(calendar.pushes.url, { method: "POST", body: await request.text() });
      void report?.().catch((error: unknown) => console.error("The phone:", error));
      return Response.json({});
    },
  });
  return {
    calendar,
    files,
    receipts,
    pushes: { url: pushes.url.href, port: pushes.port! },
    /** The owner turned sharing on, so the phone answers from now on. */
    async share(lab: Pick<Lab, "phone" | "fromPhone">) {
      await calendar.share(lab.phone);
      report = pretendedPhone(lab, files, undefined, (path) => receipts.push(path));
      await report();
    },
    close: () => Promise.all([calendar.close(), pushes.stop(true)]),
  };
}
