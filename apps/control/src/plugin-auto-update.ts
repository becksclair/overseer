import type { PluginManager } from "./plugin-manager.ts";
import type { PluginStateStore } from "./plugin-state-store.ts";

export const PLUGIN_UPDATE_CHECK_MS = 60 * 60_000;
const RETRY_BASE_MS = 5 * 60_000;
const TICK_MS = 60_000;

/** 5, 10, 20, 40, then every 60 minutes. */
function retryDelayMs(failures: number): number {
  return Math.min(PLUGIN_UPDATE_CHECK_MS, RETRY_BASE_MS * 2 ** (failures - 1));
}

type Attempt = { failures: number; nextAtMs: number };

/**
 * Keeps marketplace catalogs, installed plugins and the tools their servers offer current. Marketplaces and plugins each
 * carry their own schedule, so one failure never holds up the rest.
 */
export class PluginAutoUpdater {
  readonly #marketplaces = new Map<string, Attempt>();
  readonly #plugins = new Map<string, Attempt & { version: string }>();
  #toolsDueAtMs = 0;
  #busyWithTools: ReadonlySet<string> = new Set();
  #timer?: ReturnType<typeof setInterval>;
  #running?: Promise<void>;
  readonly #abort = new AbortController();

  constructor(
    private readonly options: {
      manager: Pick<
        PluginManager,
        "refreshMarketplace" | "availableUpdates" | "autoUpdate" | "refreshTools"
      >;
      stateStore: Pick<PluginStateStore, "listMarketplaces">;
      now?: () => number;
      onError?: (error: unknown) => void;
    },
  ) {}

  start(): void {
    // Compare against the clock every minute. One long timer would stretch across sleep.
    this.#timer = setInterval(() => {
      void this.runDue().catch((error: unknown) => this.options.onError?.(error));
    }, TICK_MS);
    this.#timer.unref?.();
  }

  /** Do whatever is due. Overlapping calls share one run. */
  runDue(): Promise<void> {
    this.#running ??= this.#run().finally(() => {
      this.#running = undefined;
    });
    return this.#running;
  }

  async #run(): Promise<void> {
    const { manager, stateStore } = this.options;
    const now = this.options.now ?? Date.now;
    const { signal } = this.#abort;
    for (const { id, url } of stateStore.listMarketplaces()) {
      if (signal.aborted) return;
      const key = `${id}\0${url}`;
      const previous = this.#marketplaces.get(key);
      if (previous && now() < previous.nextAtMs) continue;
      try {
        await manager.refreshMarketplace(id, { signal });
        this.#marketplaces.set(key, { failures: 0, nextAtMs: now() + PLUGIN_UPDATE_CHECK_MS });
      } catch {
        // The manager saved the reason for the owner.
        const failures = (previous?.failures ?? 0) + 1;
        this.#marketplaces.set(key, { failures, nextAtMs: now() + retryDelayMs(failures) });
      }
    }
    if (signal.aborted) return;

    // Installing asks the marketplace again, so it waits for the next successful check.
    const failing = new Set(
      stateStore.listMarketplaces().flatMap(({ id, checkError }) => (checkError ? [id] : [])),
    );
    for (const { plugin, marketplaceId, version } of await manager.availableUpdates()) {
      if (signal.aborted) return;
      if (failing.has(marketplaceId)) continue;
      const last = this.#plugins.get(plugin);
      const previous = last?.version === version ? last : undefined;
      if (previous && now() < previous.nextAtMs) continue;
      const outcome = await manager.autoUpdate(plugin, { signal }).catch((error: unknown) => {
        if (!signal.aborted) this.options.onError?.(error);
        return "failed" as const;
      });
      const failures = outcome === "failed" ? (previous?.failures ?? 0) + 1 : 0;
      const delayMs =
        outcome === "failed"
          ? retryDelayMs(failures)
          : outcome === "waiting"
            ? 0
            : PLUGIN_UPDATE_CHECK_MS;
      this.#plugins.set(plugin, { version, failures, nextAtMs: now() + delayMs });
    }
    if (signal.aborted) return;

    // Plugins that were busy are asked again every minute, the rest every hour.
    const due = now() >= this.#toolsDueAtMs;
    if (!due && this.#busyWithTools.size === 0) return;
    if (due) this.#toolsDueAtMs = now() + PLUGIN_UPDATE_CHECK_MS;
    const only = due ? undefined : this.#busyWithTools;
    this.#busyWithTools = new Set(await manager.refreshTools({ only, signal }));
  }

  /** Cancels downloads. A swap that already started finishes first. */
  async close(): Promise<void> {
    this.#abort.abort();
    clearInterval(this.#timer);
    await this.#running?.catch(() => undefined);
  }
}
