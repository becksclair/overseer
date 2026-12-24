import type { FramePose } from "@overseer/camera-vision";
import {
  type LookRayOptions,
  type LookRayResult,
  agePose,
  assessLookRayQuality,
  formatLookRayContext,
  rankPlacesInLookRay,
} from "./look-ray.ts";
import {
  type Coordinates,
  type NearbyPlace,
  type PlaceSearch,
  distanceMeters,
} from "./phone-places.ts";

const DEFAULT_QUERY = "shops cafes restaurants landmarks";
const DEFAULT_MIN_MOVE_METERS = 40;
const DEFAULT_CACHE_TTL_MS = 90_000;
const DEFAULT_MIN_QUERY_INTERVAL_MS = 10_000;
const DEFAULT_SEARCH_TIMEOUT_MS = 2_500;

export interface LookRayPlacesOptions {
  search: PlaceSearch;
  /** Query sent to the place search provider. Defaults to "shops cafes restaurants landmarks". */
  query?: string;
  /** Refetch only after the user moves at least this many meters from the cached center. Defaults to 40. */
  minMoveMeters?: number;
  /** How long cached places stay fresh. Defaults to 90_000. */
  cacheTtlMs?: number;
  /** Minimum interval between remote searches for one session. Defaults to 10_000. */
  minQueryIntervalMs?: number;
  /** Upper bound on one remote search. Defaults to 2_500. */
  searchTimeoutMs?: number;
  lookRayOptions?: LookRayOptions;
  now?: () => number;
  /** Receives coordinate-free error descriptions. */
  onError?: (message: string) => void;
}

export interface LookRayPlacesResult {
  result: LookRayResult;
  context?: string;
  fromCache: boolean;
}

export interface PeekedLookRayPlaces {
  result: LookRayResult;
  context?: string;
}

interface SessionCache {
  places: NearbyPlace[];
  center: Coordinates;
  fetchedAtMs: number;
}

interface InFlightLookup {
  controller: AbortController;
  promise: Promise<NearbyPlace[] | undefined>;
}

const TIMEOUT_MESSAGE = "Look-ray places search timed out.";

function sanitizeErrorMessage(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error);
  const scrubbed = raw
    .replace(/-?\d+\.\d+/g, "[redacted]")
    .replace(/\s+/g, " ")
    .trim();
  return scrubbed ? scrubbed.slice(0, 200) : "unknown error";
}

function copyCenter(pose: FramePose): Coordinates {
  return {
    latitude: pose.location!.latitude,
    longitude: pose.location!.longitude,
  };
}

export class LookRayPlacesResolver {
  private readonly search: PlaceSearch;
  private readonly query: string;
  private readonly minMoveMeters: number;
  private readonly cacheTtlMs: number;
  private readonly minQueryIntervalMs: number;
  private readonly searchTimeoutMs: number;
  private readonly lookRayOptions: LookRayOptions | undefined;
  private readonly now: () => number;
  private readonly onError: ((message: string) => void) | undefined;
  private readonly cache = new Map<string, SessionCache>();
  private readonly lastAttemptAt = new Map<string, number>();
  private readonly inFlight = new Map<string, InFlightLookup>();

  constructor(options: LookRayPlacesOptions) {
    this.search = options.search;
    this.query = options.query ?? DEFAULT_QUERY;
    this.minMoveMeters = options.minMoveMeters ?? DEFAULT_MIN_MOVE_METERS;
    this.cacheTtlMs = options.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS;
    this.minQueryIntervalMs = options.minQueryIntervalMs ?? DEFAULT_MIN_QUERY_INTERVAL_MS;
    this.searchTimeoutMs = options.searchTimeoutMs ?? DEFAULT_SEARCH_TIMEOUT_MS;
    this.lookRayOptions = options.lookRayOptions;
    this.now = options.now ?? Date.now;
    this.onError = options.onError;
  }

  async resolve(
    sessionId: string,
    pose: FramePose | undefined,
    signal?: AbortSignal,
  ): Promise<LookRayPlacesResult> {
    const assessment = assessLookRayQuality(pose, this.lookRayOptions);
    if (assessment.quality === "unusable") {
      const result = rankPlacesInLookRay(pose, [], this.lookRayOptions);
      return { result, fromCache: true };
    }

    const center = copyCenter(pose!);
    const cached = this.cache.get(sessionId);
    const currentTime = this.now();

    if (
      cached &&
      currentTime - cached.fetchedAtMs <= this.cacheTtlMs &&
      distanceMeters(cached.center, center) < this.minMoveMeters
    ) {
      return this.buildResult(pose, cached.places, true);
    }

    const existing = this.inFlight.get(sessionId);
    const lastAttempt = this.lastAttemptAt.get(sessionId);
    if (
      !existing &&
      lastAttempt !== undefined &&
      currentTime - lastAttempt < this.minQueryIntervalMs
    ) {
      return this.fallbackResult(sessionId, pose);
    }

    if (signal?.aborted) {
      return this.fallbackResult(sessionId, pose);
    }

    const lookup = existing ?? this.startLookup(sessionId, center);
    const places = await awaitWithSignal(lookup.promise, signal);
    // The position kept aging during the search.
    const aged = agePose(pose!, this.now() - currentTime);
    if (places !== undefined) {
      return this.buildResult(aged, places, false);
    }
    return this.fallbackResult(sessionId, aged);
  }

  peekCached(sessionId: string, pose: FramePose | undefined): PeekedLookRayPlaces | undefined {
    const cached = this.cache.get(sessionId);
    if (!cached) return undefined;
    if (this.now() - cached.fetchedAtMs > this.cacheTtlMs) return undefined;
    const result = rankPlacesInLookRay(pose, cached.places, this.lookRayOptions);
    const context = formatLookRayContext(result, pose);
    return context !== undefined ? { result, context } : { result };
  }

  clearSession(sessionId: string): void {
    this.cache.delete(sessionId);
    this.lastAttemptAt.delete(sessionId);
    const lookup = this.inFlight.get(sessionId);
    if (lookup) {
      this.inFlight.delete(sessionId);
      lookup.controller.abort();
    }
  }

  clearAll(): void {
    this.cache.clear();
    this.lastAttemptAt.clear();
    for (const lookup of this.inFlight.values()) {
      lookup.controller.abort();
    }
    this.inFlight.clear();
  }

  private buildResult(
    pose: FramePose | undefined,
    places: NearbyPlace[],
    fromCache: boolean,
  ): LookRayPlacesResult {
    const result = rankPlacesInLookRay(pose, places, this.lookRayOptions);
    const context = formatLookRayContext(result, pose);
    return context !== undefined ? { result, context, fromCache } : { result, fromCache };
  }

  private fallbackResult(sessionId: string, pose: FramePose | undefined): LookRayPlacesResult {
    const cached = this.cache.get(sessionId);
    const places =
      cached && this.now() - cached.fetchedAtMs <= this.cacheTtlMs * 2 ? cached.places : [];
    return this.buildResult(pose, places, true);
  }

  private startLookup(sessionId: string, center: Coordinates): InFlightLookup {
    this.lastAttemptAt.set(sessionId, this.now());
    const controller = new AbortController();
    const entry: InFlightLookup = {
      controller,
      promise: Promise.resolve(undefined),
    };

    const run = async (): Promise<NearbyPlace[] | undefined> => {
      if (controller.signal.aborted) return undefined;
      let timer: ReturnType<typeof setTimeout> | undefined;
      let timedOut = false;
      try {
        const timeoutPromise = new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            timedOut = true;
            controller.abort();
            reject(new Error(TIMEOUT_MESSAGE));
          }, this.searchTimeoutMs);
        });

        const places = await Promise.race([
          this.search(this.query, center, undefined, controller.signal),
          timeoutPromise,
        ]);

        if (this.inFlight.get(sessionId) === entry) {
          this.cache.set(sessionId, {
            places,
            center,
            fetchedAtMs: this.now(),
          });
        }
        return places;
      } catch (error) {
        if (this.inFlight.get(sessionId) === entry) {
          const message = timedOut
            ? TIMEOUT_MESSAGE
            : `Look-ray places search failed: ${sanitizeErrorMessage(error)}`;
          this.onError?.(message);
        }
        return undefined;
      } finally {
        if (timer !== undefined) clearTimeout(timer);
        if (this.inFlight.get(sessionId) === entry) {
          this.inFlight.delete(sessionId);
        }
      }
    };

    entry.promise = Promise.resolve().then(run);
    this.inFlight.set(sessionId, entry);
    return entry;
  }
}

function awaitWithSignal<T>(
  promise: Promise<T | undefined>,
  signal: AbortSignal | undefined,
): Promise<T | undefined> {
  if (!signal) return promise;
  if (signal.aborted) return Promise.resolve(undefined);
  return new Promise<T | undefined>((resolve) => {
    const onAbort = () => resolve(undefined);
    signal.addEventListener("abort", onAbort, { once: true });
    void promise.then((value) => {
      signal.removeEventListener("abort", onAbort);
      resolve(value);
    });
  });
}
