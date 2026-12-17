import { OVERSEER_APP, SECRET_APPS, type DesktopPreviewWindow } from "./desktop-preview.ts";
import type { SkyDesktop, SkyDesktopResult } from "./sky-desktop.ts";

type Read = { name: string; arguments: Record<string, unknown> };

/** What nearly every Mac request looks up first. The front window is named, never looked up again,
 * so the window that was checked here is the only one that can be seen. */
export function openingReads(front: DesktopPreviewWindow | undefined, folder: boolean): Read[] {
  const reads: Read[] = [{ name: "desktop_list_windows", arguments: {} }];
  const excluded =
    !front ||
    front.appId === OVERSEER_APP ||
    SECRET_APPS.has(front.appId) ||
    // With Finder in front, the listing below usually says more than a picture of it.
    (folder && front.appId === "com.apple.finder");
  if (!excluded)
    reads.push({
      name: "desktop_observe",
      arguments: { pid: front.pid, window_id: front.windowId },
    });
  if (folder) reads.push({ name: "desktop_list_folder", arguments: { folder: "root" } });
  return reads;
}

function erase(result: SkyDesktopResult) {
  if ("observation" in result) result.observation?.png.fill(0);
}

const key = (name: string, args: unknown) => JSON.stringify([name, args]);

/**
 * Starts window reads before the request that may want them. The same reads then get these results
 * instead of new ones. Anything else that is asked for first erases them, and so does `dispose` or
 * the end of `live`. Only memory ever holds them.
 */
export function readAhead(
  native: SkyDesktop,
  reads: readonly Read[],
  live: Parameters<SkyDesktop["invoke"]>[2] & { signal: AbortSignal },
): SkyDesktop {
  const started = new Map(
    reads.map(({ name, arguments: args }) => [key(name, args), native.invoke(name, args, live)]),
  );
  function drop() {
    for (const result of started.values()) void result.then(erase, () => {});
    started.clear();
  }
  function dispose() {
    drop();
    native.dispose();
  }
  if (live.signal.aborted) dispose();
  else live.signal.addEventListener("abort", dispose, { once: true });

  return {
    ...native,
    async invoke(name, args, call) {
      const request = key(name, args);
      const early = started.get(request);
      if (!early) {
        drop();
        return native.invoke(name, args, call);
      }
      started.delete(request);
      const result = await early;
      if (result.kind !== "cancelled" && !call.signal?.aborted && call.isCurrent()) return result;
      erase(result);
      return native.invoke(name, args, call);
    },
    dispose,
  };
}
