import { useEffect } from "react";

/** Refresh while the settings are visible, ignoring stale replies after a change. */
export function useSettingRefresh<T>(
  page: string,
  api: object,
  busy: boolean,
  get: () => Promise<T>,
  show: (value: T) => void,
  onError?: (error: unknown) => void,
) {
  useEffect(() => {
    if (busy) return;
    let active = true;
    let asked = 0;
    let shown = 0;
    const root = document.documentElement;
    const visible = () => !document.hidden && root.dataset.settingsPage === page;
    async function refresh() {
      if (!visible()) return;
      const turn = ++asked;
      try {
        const saved = await get();
        // A slow read must not bring back what a later one has replaced.
        if (!active || turn < shown) return;
        shown = turn;
        show(saved);
      } catch (error) {
        if (active && turn >= shown) onError?.(error);
      }
    }
    let timer: ReturnType<typeof setInterval> | undefined;
    function sync() {
      clearInterval(timer);
      if (!visible()) return;
      void refresh();
      timer = setInterval(refresh, 10_000);
    }
    const observer = new MutationObserver(sync);
    observer.observe(root, { attributeFilter: ["data-settings-page"] });
    document.addEventListener("visibilitychange", sync);
    sync();
    return () => {
      active = false;
      observer.disconnect();
      clearInterval(timer);
      document.removeEventListener("visibilitychange", sync);
    };
  }, [page, api, busy]);
}
