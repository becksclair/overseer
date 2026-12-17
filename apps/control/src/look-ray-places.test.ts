import { expect, test } from "bun:test";
import type { FramePose } from "@overseer/camera-vision";
import { LookRayPlacesResolver } from "./look-ray-places.ts";
import type { Coordinates, NearbyPlace, PlaceSearch } from "./phone-places.ts";

const origin = { latitude: 37.7749, longitude: -122.4194 };

// ~11.1 m north, east, south, west of origin.
const north = { latitude: origin.latitude + 0.0001, longitude: origin.longitude };
const east = { latitude: origin.latitude, longitude: origin.longitude + 0.0001 };
const south = { latitude: origin.latitude - 0.0001, longitude: origin.longitude };
const west = { latitude: origin.latitude, longitude: origin.longitude - 0.0001 };

function place(
  near: { latitude: number; longitude: number },
  name: string,
  address = "",
): NearbyPlace {
  return { ...near, name, address };
}

function pose(overrides: Partial<FramePose> = {}): FramePose {
  return {
    facing: "environment",
    headingDeg: 0,
    location: {
      latitude: origin.latitude,
      longitude: origin.longitude,
      accuracyM: 8,
      headingAccuracyDeg: 10,
      ageMs: 1_000,
      source: "gps",
    },
    ...overrides,
  };
}

function poseAt(center: Coordinates, headingDeg = 0): FramePose {
  return pose({
    headingDeg,
    location: {
      latitude: center.latitude,
      longitude: center.longitude,
      accuracyM: 8,
      headingAccuracyDeg: 10,
      ageMs: 1_000,
      source: "gps",
    },
  });
}

function createClock(start = 1_000_000): { now: () => number; advance: (ms: number) => void } {
  let current = start;
  return {
    now: () => current,
    advance: (ms: number) => {
      current += ms;
    },
  };
}

const defaultPlaces: NearbyPlace[] = [
  place(north, "North Cafe", "1 North St"),
  place(east, "East Bookshop", "10 East St"),
  place(south, "South Bakery", "2 South St"),
  place(west, "West Florist", "3 West St"),
];

test("resolve returns unusable immediately without searching", async () => {
  let searches = 0;
  const resolver = new LookRayPlacesResolver({
    search: async () => {
      searches += 1;
      return defaultPlaces;
    },
  });

  const result = await resolver.resolve("s1", undefined);
  expect(result.fromCache).toBe(true);
  expect(result.result.quality).toBe("unusable");
  expect(result.result.candidates).toEqual([]);
  expect(result.context).toBeUndefined();
  expect(searches).toBe(0);

  const stale = await resolver.resolve(
    "s1",
    pose({ location: { ...pose().location!, ageMs: 60_000 } }),
  );
  expect(stale.result.quality).toBe("unusable");
  expect(searches).toBe(0);
});

test("resolve fetches once then re-ranks cached places for heading turns", async () => {
  const clock = createClock();
  const centers: Coordinates[] = [];
  const search: PlaceSearch = async (_query, center) => {
    centers.push(center);
    return defaultPlaces;
  };
  const resolver = new LookRayPlacesResolver({ search, now: clock.now });

  const first = await resolver.resolve("s1", poseAt(origin, 0));
  expect(first.fromCache).toBe(false);
  expect(first.result.candidates.map((c) => c.name)).toEqual(["North Cafe"]);
  expect(first.context).toContain("North Cafe");
  expect(centers).toHaveLength(1);
  expect(centers[0]).toEqual(origin);

  const turned = await resolver.resolve("s1", poseAt(origin, 90));
  expect(turned.fromCache).toBe(true);
  expect(turned.result.candidates.map((c) => c.name)).toEqual(["East Bookshop"]);
  expect(turned.context).toContain("East Bookshop");
  expect(centers).toHaveLength(1);
});

test("resolve refetches after cache TTL or once the user moves minMoveMeters", async () => {
  const clock = createClock();
  let searches = 0;
  const resolver = new LookRayPlacesResolver({
    search: async () => {
      searches += 1;
      return defaultPlaces;
    },
    minQueryIntervalMs: 0,
    now: clock.now,
    cacheTtlMs: 1_000,
    minMoveMeters: 40,
  });

  await resolver.resolve("s1", poseAt(origin));
  expect(searches).toBe(1);

  // ~11 m north: still within the 40 m radius, cache fresh.
  await resolver.resolve("s1", poseAt(north));
  expect(searches).toBe(1);

  // TTL expired.
  clock.advance(1_001);
  await resolver.resolve("s1", poseAt(origin));
  expect(searches).toBe(2);

  // ~111 m north: moved well past minMoveMeters, cache fresh.
  const farNorth = { latitude: origin.latitude + 0.001, longitude: origin.longitude };
  await resolver.resolve("s1", poseAt(farNorth));
  expect(searches).toBe(3);
});

test("resolve throttles remote searches within minQueryIntervalMs", async () => {
  const clock = createClock();
  let searches = 0;
  const resolver = new LookRayPlacesResolver({
    search: async () => {
      searches += 1;
      return defaultPlaces;
    },
    now: clock.now,
    minQueryIntervalMs: 10_000,
    cacheTtlMs: 1_000,
    minMoveMeters: 40,
  });

  const first = await resolver.resolve("s1", poseAt(origin, 0));
  expect(searches).toBe(1);
  expect(first.fromCache).toBe(false);

  // Expired cache + moved far, but still inside the backoff window.
  clock.advance(2_000);
  const farNorth = { latitude: origin.latitude + 0.001, longitude: origin.longitude };
  const throttled = await resolver.resolve("s1", poseAt(farNorth, 0));
  expect(searches).toBe(1);
  expect(throttled.fromCache).toBe(true);
  expect(throttled.result.candidates.length).toBeGreaterThanOrEqual(0);

  // Still throttled after the cache aged out past 2x TTL.
  clock.advance(5_000);
  const veryStale = await resolver.resolve("s1", poseAt(farNorth, 0));
  expect(searches).toBe(1);
  expect(veryStale.fromCache).toBe(true);
  expect(veryStale.result.candidates).toEqual([]);

  // Backoff window elapsed; fetch again.
  clock.advance(3_500);
  await resolver.resolve("s1", poseAt(farNorth, 0));
  expect(searches).toBe(2);
});

test("resolve deduplicates concurrent in-flight lookups per session", async () => {
  let searches = 0;
  let release: ((places: NearbyPlace[]) => void) | undefined;
  const search: PlaceSearch = (_query, _center, _tag, _signal) => {
    searches += 1;
    return new Promise((resolve) => {
      release = resolve;
    });
  };
  const resolver = new LookRayPlacesResolver({ search });

  const first = resolver.resolve("s1", poseAt(origin, 0));
  const second = resolver.resolve("s1", poseAt(origin, 90));
  await Promise.resolve();
  expect(searches).toBe(1);

  release?.(defaultPlaces);
  const [a, b] = await Promise.all([first, second]);
  expect(searches).toBe(1);
  expect(a.result.candidates.map((c) => c.name)).toEqual(["North Cafe"]);
  expect(b.result.candidates.map((c) => c.name)).toEqual(["East Bookshop"]);
  expect(a.fromCache).toBe(false);
  expect(b.fromCache).toBe(false);

  // Cache is now warm for the session.
  const third = await resolver.resolve("s1", poseAt(origin, 180));
  expect(third.fromCache).toBe(true);
  expect(searches).toBe(1);
});

test("aborting one caller (speculative glance) does not kill the shared lookup or throttle ask", async () => {
  let searches = 0;
  let release: ((places: NearbyPlace[]) => void) | undefined;
  let searchSignalAborted = false;
  const search: PlaceSearch = (_query, _center, _tag, signal) => {
    searches += 1;
    signal?.addEventListener("abort", () => {
      searchSignalAborted = true;
    });
    return new Promise((resolve) => {
      release = resolve;
    });
  };
  const resolver = new LookRayPlacesResolver({ search, minQueryIntervalMs: 10_000 });

  const glanceAbort = new AbortController();
  const glance = resolver.resolve("s1", poseAt(origin, 0), glanceAbort.signal);
  await Promise.resolve();
  expect(searches).toBe(1);

  // Speculative glance is aborted; shared lookup keeps running and ask() immediately joins it.
  glanceAbort.abort();
  const glanceResult = await glance;
  expect(glanceResult.result.candidates).toEqual([]);
  expect(searchSignalAborted).toBe(false);

  const ask = resolver.resolve("s1", poseAt(origin, 0));
  expect(searches).toBe(1);
  release?.(defaultPlaces);
  const askResult = await ask;
  expect(askResult.fromCache).toBe(false);
  expect(askResult.result.candidates.map((c) => c.name)).toEqual(["North Cafe"]);
});

test("resolve reports coordinate-free errors and falls back to fresh-ish cache", async () => {
  const clock = createClock();
  const errors: string[] = [];
  let fail = false;
  const resolver = new LookRayPlacesResolver({
    search: async () => {
      if (fail) {
        throw new Error(`boom at ${origin.latitude},${origin.longitude} HTTP 503`);
      }
      return defaultPlaces;
    },
    now: clock.now,
    minQueryIntervalMs: 0,
    cacheTtlMs: 1_000,
    onError: (message) => errors.push(message),
  });

  await resolver.resolve("s1", poseAt(origin));
  clock.advance(1_500);
  fail = true;
  const fallback = await resolver.resolve("s1", poseAt(origin, 90));
  expect(fallback.fromCache).toBe(true);
  expect(fallback.result.candidates.map((c) => c.name)).toEqual(["East Bookshop"]);
  expect(errors).toHaveLength(1);
  expect(errors[0]).not.toContain(String(origin.latitude));
  expect(errors[0]).not.toContain(String(origin.longitude));
  expect(errors[0]).not.toContain("37.7749");
  expect(errors[0]).not.toContain("-122.4194");

  // Beyond 2x TTL, the failed refetch returns empty candidates.
  clock.advance(3_000);
  const empty = await resolver.resolve("s1", poseAt(origin, 90));
  expect(empty.fromCache).toBe(true);
  expect(empty.result.candidates).toEqual([]);
  expect(errors).toHaveLength(2);
});

test("resolve times out slow searches and reports a coordinate-free error", async () => {
  const errors: string[] = [];
  let observedSignal: AbortSignal | undefined;
  const resolver = new LookRayPlacesResolver({
    search: (_query, _center, _tag, signal) => {
      observedSignal = signal;
      return new Promise(() => {});
    },
    searchTimeoutMs: 25,
    onError: (message) => errors.push(message),
  });

  const started = Date.now();
  const result = await resolver.resolve("s1", poseAt(origin));
  expect(Date.now() - started).toBeLessThan(1_000);
  expect(result.fromCache).toBe(true);
  expect(result.result.candidates).toEqual([]);
  expect(errors).toHaveLength(1);
  expect(errors[0]).toContain("timed out");
  expect(errors[0]).not.toContain(String(origin.latitude));
  expect(errors[0]).not.toContain(String(origin.longitude));
  expect(observedSignal?.aborted).toBe(true);
});

test("peekCached is synchronous, respects TTL, and re-ranks against the live pose", async () => {
  const clock = createClock();
  let searches = 0;
  const resolver = new LookRayPlacesResolver({
    search: async () => {
      searches += 1;
      return defaultPlaces;
    },
    now: clock.now,
    cacheTtlMs: 1_000,
  });

  expect(resolver.peekCached("s1", poseAt(origin))).toBeUndefined();

  await resolver.resolve("s1", poseAt(origin, 0));
  const peeked = resolver.peekCached("s1", poseAt(origin, 90));
  expect(peeked?.result.candidates.map((c) => c.name)).toEqual(["East Bookshop"]);
  expect(peeked?.context).toContain("East Bookshop");
  expect(searches).toBe(1);

  clock.advance(1_001);
  expect(resolver.peekCached("s1", poseAt(origin, 90))).toBeUndefined();
});

test("clearSession drops cache and aborts in-flight lookups; clearAll clears every session", async () => {
  let aborted = false;
  let searches = 0;
  const search: PlaceSearch = (_query, _center, _tag, signal) => {
    searches += 1;
    return new Promise((_resolve, reject) => {
      signal?.addEventListener("abort", () => {
        aborted = true;
        reject(new Error("aborted"));
      });
    });
  };
  const errors: string[] = [];
  const resolver = new LookRayPlacesResolver({
    search,
    searchTimeoutMs: 5_000,
    onError: (message) => errors.push(message),
  });

  const pending = resolver.resolve("s1", poseAt(origin));
  await Promise.resolve();
  resolver.clearSession("s1");
  const result = await pending;
  expect(aborted).toBe(true);
  expect(result.fromCache).toBe(true);
  expect(result.result.candidates).toEqual([]);
  expect(errors).toEqual([]);

  // Session is usable again after clear.
  const second = resolver.resolve("s1", poseAt(origin));
  await Promise.resolve();
  expect(searches).toBe(2);
  resolver.clearAll();
  await second;
  expect(resolver.peekCached("s1", poseAt(origin))).toBeUndefined();
});

test("clearSession drops cached results so later resolves search again", async () => {
  let searches = 0;
  const resolver = new LookRayPlacesResolver({
    search: async () => {
      searches += 1;
      return defaultPlaces;
    },
  });

  await resolver.resolve("s1", poseAt(origin));
  expect(resolver.peekCached("s1", poseAt(origin))).toBeDefined();
  resolver.clearSession("s1");
  expect(resolver.peekCached("s1", poseAt(origin))).toBeUndefined();

  await resolver.resolve("s1", poseAt(origin));
  expect(searches).toBe(2);
});
