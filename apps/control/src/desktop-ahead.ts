import { aheadMs, type DesktopAhead } from "./desktop-access.ts";
import {
  isOverseerApp,
  isSecretApp,
  isSystemChromeApp,
  type DesktopPreviewWindow,
} from "./desktop-preview.ts";
import type { SkyDesktop, SkyDesktopResult } from "./sky-desktop.ts";

type Read = { name: string; arguments: Record<string, unknown> };

/** What nearly every desktop request looks up first. The front window is named, never looked up
 * again, so the window that was checked here is the only one that can be seen. */
export function openingReads(front: DesktopPreviewWindow | undefined, folder: boolean): Read[] {
  // The whole display comes first: the service accepts input only for what was captured last.
  const reads: Read[] = [{ name: "desktop_look", arguments: {} }];
  const excluded =
    !front ||
    isOverseerApp(front.appId) ||
    isSecretApp(front.appId) ||
    isSystemChromeApp(front.appId) ||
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

const key = (name: string, args: unknown) => JSON.stringify([name, args]);

function erase(result: SkyDesktopResult) {
  if ("observation" in result) result.observation?.png.fill(0);
  if (result.kind === "screen") result.screen.png.fill(0);
}

/** Window reads made before the request that may want them. Only memory ever holds them. */
export type EarlyReads = {
  /** This same read, if it still shows the Mac as it is. Each one is handed over once. */
  take: (name: string, args: unknown) => Promise<SkyDesktopResult | undefined>;
  /** Erases whatever was not taken, including a read that is still under way. */
  drop: () => void;
};

/**
 * Starts the reads now. They are worth nothing once she has spoken again, another window has come
 * to the front or `aheadMs` has passed, and are then erased instead of handed over. A slow read
 * that is already being waited for is still the newest there is.
 */
export function readAhead(
  native: SkyDesktop,
  reads: readonly Read[],
  live: DesktopAhead,
): EarlyReads {
  const { signal, current: isCurrent, speechEpoch, preview } = live;
  const since = { at: Date.now(), epoch: speechEpoch(), front: preview() };
  function unchanged() {
    const front = preview();
    return (
      isCurrent() &&
      speechEpoch() === since.epoch &&
      front?.pid === since.front?.pid &&
      front?.windowId === since.front?.windowId &&
      front?.title === since.front?.title
    );
  }
  const input = { ready: async () => isCurrent(), dispatchable: () => false, speechEpoch };
  const started = new Map(
    reads.map(({ name, arguments: args }) => [
      key(name, args),
      native.invoke(name, args, { signal, isCurrent, input }),
    ]),
  );
  function drop() {
    for (const result of started.values()) void result.then(erase, () => {});
    started.clear();
  }
  return {
    async take(name, args) {
      if (!unchanged() || Date.now() - since.at >= aheadMs) drop();
      const early = started.get(key(name, args));
      started.delete(key(name, args));
      const result = await early?.catch(() => undefined);
      if (!result || (result.kind !== "cancelled" && unchanged())) return result;
      erase(result);
      return undefined;
    },
    drop,
  };
}
