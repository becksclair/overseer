import { calendarDayIndex } from "./model.ts";

/** Reports the local day at once and at each midnight, until the function it returns is called. */
export function followDay(report: (day: number) => void): () => void {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const look = () => {
    clearTimeout(timer);
    const now = new Date();
    report(calendarDayIndex(now));

    const midnight = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1).getTime();
    timer = setTimeout(look, Math.max(1_000, midnight - now.getTime() + 50));
  };
  look();
  // The timer of a device that slept over midnight comes late.
  document.addEventListener("visibilitychange", look);

  return () => {
    clearTimeout(timer);
    document.removeEventListener("visibilitychange", look);
  };
}
