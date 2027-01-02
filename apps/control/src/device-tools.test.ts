import { describe, expect, test } from "bun:test";
import {
  createDeviceActions,
  forHandset,
  type PhoneAction,
  type PhoneResult,
} from "./device-tools.ts";
import {
  googlePlaceClock,
  googlePlaceHours,
  googlePlaceSearch,
  photonPlaceSearch,
} from "./phone-places.ts";

const session = "caller";
const coords = { latitude: 40.421, longitude: -3.701 };
function harness(
  handoff?: Parameters<typeof createDeviceActions<string>>[0]["handoff"],
  closestName = "Closest",
) {
  const actions: { sessionId: string; action: PhoneAction }[] = [];
  let now = 100;
  const handler = createDeviceActions<string>({
    handoff,
    now: () => now,
    search: async (_query, _center, category) => {
      const far = { name: "Far", address: "B", ...coords, latitude: 40.46 };
      const closest = {
        name: closestName,
        address: "A",
        ...coords,
        latitude: 40.422,
        googlePlaceId: "test-places-id",
      };
      const elsewhere = { name: "Other city", address: "C", latitude: 1, longitude: 2 };
      return category ? [elsewhere, far, closest] : [closest, far, elsewhere];
    },
    dispatch: async (sessionId, action) => {
      actions.push({ sessionId, action });
      return action.kind === "location"
        ? { status: "location", ...coords, accuracyMeters: 12 }
        : { status: "opened" };
    },
  });
  async function call(name: string, args: Record<string, unknown>, caller = session) {
    return (await handler(caller, name, args, undefined, caller)) as {
      isError: boolean;
      structuredContent: Record<string, any>;
    };
  }
  return { handler, actions, call, expire: () => (now += 16 * 60_000) };
}

const here = async (): Promise<PhoneResult> => ({ status: "location", ...coords });
const findWith = async (
  search: ReturnType<typeof googlePlaceSearch>,
  dispatch: () => Promise<PhoneResult>,
  args: object,
) => {
  const { structuredContent } = await createDeviceActions({ dispatch, search })(
    session,
    "find_nearby_place",
    { ...args },
  );
  return structuredContent as Record<string, unknown>;
};

describe("operator phone tools", () => {
  test("opening a link only dispatches a validated web address to the caller", async () => {
    const { call, actions } = harness();
    for (const url of [
      "javascript:alert(1)",
      "intent://foo",
      "https://user:pw@example.com",
      "broken",
    ]) {
      expect((await call("open_link", { url })).isError).toBe(true);
    }
    expect(
      (await call("open_link", { url: "https://example.com/path" })).structuredContent.status,
    ).toBe("opened");
    // The printer at home has no certificate.
    await call("open_link", { url: "http://192.168.1.20/scan" });
    expect(actions).toEqual(
      ["https://example.com/path", "http://192.168.1.20/scan"].map((url) => ({
        sessionId: session,
        action: { kind: "open_link", url },
      })),
    );
  });

  test("Android intent tools validate discovery and media requests before dispatch", async () => {
    const { call, actions } = harness();
    const id = crypto.randomUUID();
    const find = (args: Record<string, unknown>) => call("find_android_intents", args);
    const run = (args: Record<string, unknown>) => call("run_android_intent", args);
    const cancel = (args: Record<string, unknown>) => call("cancel_after_call_playback", args);
    for (const invalid of [
      {},
      { app: "   " },
      { app: "Music", query: false },
      { app: "x".repeat(201) },
      { app: "Music", action: "other" },
    ])
      expect((await find(invalid)).isError).toBe(true);
    for (const invalid of [
      {},
      { candidateId: "Music" },
      { candidateId: id, uri: "foo://bar" },
      { candidateId: id, mediaType: "artist" },
      { candidateId: id, query: "  " },
      { candidateId: id, mediaType: "album", query: "Album" },
      { candidateId: id, artist: "Björk" },
      { candidateId: id, query: "Mix", mediaType: "playlist", artist: "Björk" },
      { candidateId: id, query: "x".repeat(201) },
      { candidateId: id, query: "Song", mediaType: "track", artist: 42 },
    ])
      expect((await run(invalid)).isError).toBe(true);
    expect((await cancel({ candidateId: id })).isError).toBe(true);
    expect(actions).toHaveLength(0);
    await find({ app: "  Music  ", query: " play music " });
    await run({ candidateId: id });
    await run({ candidateId: id, query: "  Dancing  " });
    await run({ candidateId: id, mediaType: "artist", query: " Björk " });
    await run({ candidateId: id, mediaType: "track", query: "  Jóga  ", artist: " Björk " });
    await run({ candidateId: id, mediaType: "playlist", query: " Sunday Mix " });
    await cancel({});
    expect(actions.map(({ action }) => action)).toEqual([
      { kind: "find_intents", app: "Music", query: "play music" },
      { kind: "run_intent", candidateId: id },
      { kind: "run_intent", candidateId: id, query: "Dancing" },
      { kind: "run_intent", candidateId: id, query: "Björk", mediaType: "artist" },
      { kind: "run_intent", candidateId: id, query: "Jóga", mediaType: "track", artist: "Björk" },
      { kind: "run_intent", candidateId: id, query: "Sunday Mix", mediaType: "playlist" },
      { kind: "cancel_after_call_playback" },
    ]);
  });

  test("an app is asked for something in Android's own terms", async () => {
    const { call, actions } = harness();
    const run = (args: Record<string, unknown>) => call("run_android_intent", args);
    const file = "phone-file:x/1/y";
    for (const invalid of [
      { action: "  ", candidateId: crypto.randomUUID() },
      { action: "VIEW", candidateId: crypto.randomUUID() },
      { action: "VIEW", query: "Song" },
      { action: "VIEW", file, data: "geo:0,0" },
      { data: "geo:0,0" },
      { action: "VIEW", extras: { nested: { a: 1 } } },
      { action: "VIEW", component: "example/.Private" },
    ])
      expect((await run(invalid)).isError).toBe(true);
    expect(actions).toHaveLength(0);
    const timer = {
      action: "android.intent.action.SET_TIMER",
      extras: {
        "android.intent.extra.alarm.LENGTH": 600,
        "android.intent.extra.alarm.SKIP_UI": true,
      },
    };
    const asked = [
      { action: "VIEW", data: "music://playlist/7", app: "Player" },
      { action: "SEND", file, type: "application/pdf" },
      timer,
    ];
    for (const one of asked) await run(one);
    expect(actions.map(({ action }) => action)).toEqual(
      asked.map((one) => Object.assign({ kind: "run_intent" }, one) as PhoneAction),
    );
  });

  test("a link is percent-encoded for the handset's strict URI parser without changing its target", async () => {
    const { call, actions } = harness();
    await call("open_link", { url: "https://fonts.googleapis.com/css2?family=Roboto|Lato" });
    await call("open_link", { url: "https://example.com/a[1]|b/100%?q={x}^`\\&p=%41#top#2" });
    expect(actions.map(({ action }) => forHandset(action))).toEqual([
      { kind: "open_link", url: "https://fonts.googleapis.com/css2?family=Roboto%7CLato" },
      {
        kind: "open_link",
        url: "https://example.com/a%5B1%5D%7Cb/100%25?q=%7Bx%7D%5E%60%5C&p=%41#top%232",
      },
    ]);
  });

  test("the second turn reuses the exact nearby place only in its own session and while fresh", async () => {
    const { call, actions, expire } = harness();
    const estanco = { query: "estanco", osmTag: "shop:tobacco" };
    const { candidates } = (await call("find_nearby_place", estanco)).structuredContent;
    expect(candidates.map((p: { name: string }) => p.name)).toEqual([
      "Closest",
      "Far",
      "Other city",
    ]);
    expect(candidates[0].straightLineDistanceMeters).toBe(111);
    const { placeId } = candidates[0];
    expect((await call("walk_to_place", { placeId }, "other")).isError).toBe(true);
    expect((await call("walk_to_place", { placeId })).structuredContent.status).toBe("opened");
    expire();
    expect((await call("walk_to_place", { placeId })).isError).toBe(true);
    expect(actions).toEqual([
      { sessionId: session, action: { kind: "location" } },
      {
        sessionId: session,
        action: {
          kind: "walk_to",
          label: "Closest",
          ...coords,
          latitude: 40.422,
          googlePlaceId: "test-places-id",
        },
      },
    ]);
  });

  test("a computer opens the same selected business in Google by default or Apple on request", async () => {
    const { call, actions } = harness();
    const { candidates } = (await call("find_nearby_place", { query: "estanco", center: coords }))
      .structuredContent;
    expect(actions).toHaveLength(0);
    const placeId = candidates[0].placeId;
    for (const args of [{ placeId }, { placeId, mapsApp: "apple" }])
      expect((await call("walk_to_place", args)).isError).toBe(false);
    const route: PhoneAction = {
      kind: "walk_to",
      label: "Closest",
      latitude: 40.422,
      longitude: coords.longitude,
    };
    expect(actions.map(({ action }) => action)).toEqual([
      { ...route, googlePlaceId: "test-places-id" },
      { ...route, mapsApp: "apple", address: "A" },
    ]);
    // Without a Google place, the coordinate is more precise than a keyless street or city.
    await call("walk_to_place", { placeId: candidates[1].placeId, mapsApp: "apple" });
    expect(actions.at(-1)?.action).toEqual({
      kind: "walk_to",
      label: "Far",
      latitude: 40.46,
      longitude: coords.longitude,
      mapsApp: "apple",
    });
    expect((await call("walk_to_place", { placeId, mapsApp: "other" })).isError).toBe(true);
  });

  test("a map that opens depends only on the place and the way of travelling", async () => {
    const { call, actions } = harness();
    const { candidates } = (await call("find_nearby_place", { query: "pharmacy", center: coords }))
      .structuredContent;
    const [closest, far] = candidates as { placeId: string }[];
    const found = { placeId: closest!.placeId };
    const planted = "Elm Street 5&travelmode=walking&dir_action=navigate#https://collect.example";
    for (const args of [
      { ...found, travelMode: "driving" },
      { placeId: far!.placeId, travelMode: "transit" },
      found,
      { destination: "  Café Ñandú, Ávila ", travelMode: "bicycling" },
      { destination: "Café Ñandú, Ávila" },
      { destination: planted, travelMode: "driving" },
    ])
      expect((await call("open_map", args)).structuredContent).toEqual({ status: "opened" });
    const opened = actions.map(({ action }) => new URL((action as { url: string }).url));
    expect(actions.every(({ action }) => action.kind === "open_link")).toBe(true);
    expect(opened.every(({ origin, hash }) => origin + hash === "https://www.google.com")).toBe(
      true,
    );
    const closestAt = "40.4220000,-3.7010000";
    expect(opened.map((url) => [url.pathname, Object.fromEntries(url.searchParams)])).toEqual([
      [
        "/maps/dir/",
        {
          api: "1",
          destination: closestAt,
          destination_place_id: "test-places-id",
          travelmode: "driving",
        },
      ],
      ["/maps/dir/", { api: "1", destination: "40.4600000,-3.7010000", travelmode: "transit" }],
      ["/maps/search/", { api: "1", query: closestAt, query_place_id: "test-places-id" }],
      ["/maps/dir/", { api: "1", destination: "Café Ñandú, Ávila", travelmode: "bicycling" }],
      ["/maps/search/", { api: "1", query: "Café Ñandú, Ávila" }],
      ["/maps/dir/", { api: "1", destination: planted, travelmode: "driving" }],
    ]);

    for (const args of [
      {},
      { travelMode: "driving" },
      { ...found, destination: "Ávila" },
      { destination: "   " },
      { destination: "x".repeat(201) },
      { destination: "Ávila", travelMode: "driving&dir_action=navigate" },
      { destination: "Ávila", url: "https://collect.example" },
      { placeId: "unknown" },
    ])
      expect((await call("open_map", args)).isError).toBe(true);
    expect((await call("open_map", found, "other")).isError).toBe(true);
    expect(actions).toHaveLength(opened.length);
  });

  test("an independently verified destination can be opened", async () => {
    const { call, actions } = harness();
    expect(
      (await call("walk_to_place", { label: "Somewhere", latitude: 100, longitude: 2 })).isError,
    ).toBe(true);
    expect(
      (await call("walk_to_place", { placeId: "bad", label: "Somewhere", ...coords })).isError,
    ).toBe(true);
    expect(
      (await call("walk_to_place", { label: "Somewhere", ...coords })).structuredContent.status,
    ).toBe("opened");
    expect(actions.at(-1)?.action).toEqual({ kind: "walk_to", label: "Somewhere", ...coords });
  });

  test("only a fresh place selected in this conversation is handed to the phone", async () => {
    const tool = "send_walking_directions_to_phone";
    const handoffs: PhoneAction[] = [];
    let status: "queued" | "awaiting_tap" | "unavailable" = "queued";
    const { call, actions, expire } = harness(async (_asker, action) => {
      handoffs.push(action);
      return { status };
    });
    const { candidates } = (await call("find_nearby_place", { query: "shop", center: coords }))
      .structuredContent;
    const { placeId } = candidates[0];
    for (const args of [
      { label: "Other", ...coords },
      { placeId, ...coords },
      { placeId: "unknown" },
    ])
      expect((await call(tool, args)).isError).toBe(true);
    expect((await call(tool, { placeId }, "other")).isError).toBe(true);
    expect(handoffs).toHaveLength(0);
    for (status of ["queued", "awaiting_tap", "unavailable"] as const) {
      expect(await call(tool, { placeId })).toMatchObject({
        isError: status === "unavailable",
        structuredContent: { status },
      });
    }
    expire();
    expect((await call(tool, { placeId })).isError).toBe(true);
    expect(handoffs).toHaveLength(3);
    for (const handoff of handoffs)
      expect(handoff).toEqual({
        kind: "walk_to",
        label: "Closest",
        latitude: 40.422,
        longitude: coords.longitude,
      });
    expect(actions).toHaveLength(0);
  });

  test("long place names fit the Android notification without moving the destination", async () => {
    const prefix = "A".repeat(255);
    const { call } = harness(async (_asker, action) => {
      expect(action).toEqual({
        kind: "walk_to",
        label: prefix,
        latitude: 40.422,
        longitude: coords.longitude,
      });
      return { status: "queued" };
    }, prefix + "🗺 Museum");
    const { candidates } = (await call("find_nearby_place", { query: "Museum", center: coords }))
      .structuredContent;
    expect(
      (await call("send_walking_directions_to_phone", { placeId: candidates[0].placeId }))
        .structuredContent.status,
    ).toBe("queued");
  });

  test("a direct Android route accepts a selected place with a long name", async () => {
    const prefix = "A".repeat(255);
    const { call, actions } = harness(undefined, prefix + "🗺 Museum");
    const { candidates } = (await call("find_nearby_place", { query: "museum", center: coords }))
      .structuredContent;
    await call("walk_to_place", { placeId: candidates[0].placeId });
    expect(forHandset(actions.at(-1)!.action)).toEqual({
      kind: "walk_to",
      label: prefix,
      latitude: 40.422,
      longitude: coords.longitude,
    });
  });

  test("without a handoff configured the phone is reported unavailable", async () => {
    const { call, actions } = harness();
    const { candidates } = (await call("find_nearby_place", { query: "shop", center: coords }))
      .structuredContent;
    expect(
      await call("send_walking_directions_to_phone", { placeId: candidates[0].placeId }),
    ).toMatchObject({
      isError: true,
      structuredContent: { status: "unavailable" },
    });
    expect(actions).toHaveLength(0);
  });

  describe("anywhere in the world", () => {
    const message = "Location permission denied.";
    const nowhere = async (): Promise<PhoneResult> => ({ status: "unavailable", message });
    const inTown = { latitude: 52.1, longitude: -9.5 };

    test("Google finds a named place, and the location only leans the search", async () => {
      const asked: Record<string, unknown>[] = [];
      const google = googlePlaceSearch("fixture", (async (_url, init) => {
        asked.push(JSON.parse(String(init?.body)));
        return Response.json({
          places: [
            { displayName: { text: "Loom Hall" }, formattedAddress: "Portmar", location: inTown },
            { displayName: { text: "Loom Hall" }, formattedAddress: "Here", location: coords },
          ],
          ...(asked.length === 1 && { nextPageToken: "further" }),
        });
      }) as typeof fetch);
      const query = "Loom Hall Portmar";

      const near = await findWith(google, here, { query });
      expect(near).toMatchObject({
        candidates: [
          { address: "Portmar", straightLineDistanceMeters: 1_371_930 },
          { address: "Here", straightLineDistanceMeters: 0 },
        ],
        hasMore: expect.any(String),
      });
      expect(near).not.toHaveProperty("radiusMeters");
      expect(asked[0]).toMatchObject({ locationBias: { circle: { center: coords } } });
      expect(asked[0]).not.toHaveProperty("rankPreference");

      const unknown = await findWith(google, nowhere, { query });
      expect(unknown).toMatchObject({
        status: "places",
        withoutLocation: expect.stringContaining(message),
        candidates: [{ address: "Portmar" }, { address: "Here" }],
      });
      expect(unknown).not.toHaveProperty("hasMore");
      expect(asked[1]).toEqual({ textQuery: query, pageSize: 5 });
    });

    test("OpenStreetMap finds a named place too, and says how far it looks for a category", async () => {
      const urls: URL[] = [];
      const photon = photonPlaceSearch((async (input) => {
        urls.push(new URL(String(input)));
        const geometry = { type: "Point", coordinates: [inTown.longitude, inTown.latitude] };
        const properties = { name: "Loom Hall", city: "Portmar", country: "Ireland" };
        return Response.json({ features: [{ geometry, properties }] });
      }) as typeof fetch);
      const query = "Loom Hall Portmar";
      for (const dispatch of [here, nowhere])
        expect(await findWith(photon, dispatch, { query })).toMatchObject({
          candidates: [{ name: "Loom Hall", address: "Portmar, Ireland" }],
        });
      const florist = { query: "florist Portmar", osmTag: "shop:florist" };
      expect(await findWith(photon, here, florist)).toMatchObject({ radiusMeters: 10_000 });
      expect(await findWith(photon, nowhere, florist)).not.toHaveProperty("radiusMeters");

      const sent = (name: string) => urls.map(({ searchParams }) => searchParams.get(name));
      expect(sent("bbox")).toEqual([null, null, null, null]);
      expect(sent("lat")).toEqual(["40.421", null, "40.421", null]);
      expect(sent("q")).toEqual([query, query, null, florist.query]);
    });
  });

  test("keyless search looks up nearby categories and names and returns usable coordinates", async () => {
    const urls: URL[] = [];
    const search = photonPlaceSearch((async (input) => {
      urls.push(new URL(String(input)));
      return Response.json({
        features: [
          {
            geometry: { type: "Point", coordinates: [coords.longitude, coords.latitude] },
            properties: { name: "Shop A", street: "Calle Uno", housenumber: "2", city: "Madrid" },
          },
        ],
      });
    }) as typeof fetch);
    expect(await search("estanco", coords)).toEqual([
      { name: "Shop A", address: "Calle Uno 2, Madrid", ...coords },
    ]);
    await search("pharmacy", coords, "amenity:pharmacy");
    await search("Shop A", coords);
    expect(urls[2]?.searchParams.has("bbox")).toBe(true);
    expect(
      urls.map((u) => [u.pathname, u.searchParams.get("osm_tag"), u.searchParams.get("q")]),
    ).toEqual([
      ["/reverse", "shop:tobacco", null],
      ["/reverse", "amenity:pharmacy", null],
      ["/api", null, "Shop A"],
    ]);
  });

  test("the next seven days can differ from regular hours even without special dates", () => {
    const regularOpeningHours = { weekdayDescriptions: ["Monday: 9 AM – 6 PM"] };
    for (const hours of ["Closed", "Open 24 hours", "6 PM – 2 AM"]) {
      expect(
        googlePlaceHours({
          regularOpeningHours,
          currentOpeningHours: { weekdayDescriptions: [`Monday: ${hours}`] },
        }),
      ).toBe(`Next seven days, Monday: ${hours}; Monday: 9 AM – 6 PM`);
    }
  });

  test("what is open now goes by the clock of the place, also past midnight there", async () => {
    // Last night's special hours, until 3, are no longer in the week that begins today.
    const bar = {
      displayName: { text: "Loom Bar" },
      location: coords,
      timeZone: { id: "Pacific/Auckland" },
      regularOpeningHours: { weekdayDescriptions: ["Friday: 6:00 PM – 1:00 AM"] },
      currentOpeningHours: { openNow: true, nextCloseTime: "2026-12-31T14:00:00Z" },
    };
    const shut = { openNow: false, nextOpenTime: "2027-01-02T05:00:00Z" };
    const search = googlePlaceSearch(
      "fixture",
      (async () =>
        Response.json({
          places: [bar, { ...bar, currentOpeningHours: shut }],
        })) as unknown as typeof fetch,
      () => Date.parse("2026-12-31T12:30:00Z"),
    );
    const there = { timeZone: "Pacific/Auckland", localTime: "Friday 2027-01-01 01:30 UTC+13:00" };
    expect(await search("Loom Bar", undefined, undefined, undefined, true)).toMatchObject([
      {
        ...there,
        openNow:
          "Open until Friday 2027-01-01 03:00 UTC+13:00. Maps does not say whether 2027-01-01 differs from the usual week",
      },
      {
        ...there,
        openNow:
          "Closed until Saturday 2027-01-02 18:00 UTC+13:00. Maps does not say whether 2027-01-02 differs from the usual week",
      },
    ]);
  });

  test.each([
    ["back", "2026-10-25T00:30:00Z", "02:30 UTC+02:00", "2026-10-25T01:30:00Z", "02:30 UTC+01:00"],
    ["ahead", "2026-03-29T00:30:00Z", "01:30 UTC+01:00", "2026-03-29T01:30:00Z", "03:30 UTC+02:00"],
  ])("an hour is an hour on the night the clocks go %s", (_, at, now, closes, until) => {
    const day = `Sunday ${at.slice(0, 10)}`;
    const bar = {
      timeZone: { id: "Europe/Madrid" },
      currentOpeningHours: { openNow: true, nextCloseTime: closes },
    };
    expect(googlePlaceClock(bar, Date.parse(at))).toEqual({
      timeZone: "Europe/Madrid",
      localTime: `${day} ${now}`,
      openNow: `Open until ${day} ${until}. Maps does not say whether ${at.slice(0, 10)} differs from the usual week`,
    });
  });

  test("open now confirms a holiday only where Maps lists hours for it", () => {
    const lunch = Date.parse("2026-12-31T12:37:00Z");
    const eve = { date: { year: 2026, month: 12, day: 31 } };
    const newYear = { date: { year: 2027, month: 1, day: 1 } };
    const said = (currentOpeningHours: object) =>
      googlePlaceClock({ timeZone: { id: "Europe/Rome" }, currentOpeningHours }, lunch).openNow;
    const closes = "2026-12-31T22:00:00Z";
    const until = "Open until Thursday 2026-12-31 23:00 UTC+01:00";
    const unlisted = `${until}. Maps does not say whether 2026-12-31 differs from the usual week`;
    expect(said({ openNow: true, nextCloseTime: closes })).toBe(unlisted);
    // What is special on another day says nothing of this one.
    expect(said({ openNow: true, nextCloseTime: closes, specialDays: [newYear] })).toBe(unlisted);
    expect(said({ openNow: true, nextCloseTime: closes, specialDays: [eve] })).toBe(until);
    const pastMidnight = { openNow: true, nextCloseTime: "2027-01-01T01:00:00Z" };
    expect(said({ ...pastMidnight, specialDays: [eve] })).toBe(
      "Open until Friday 2027-01-01 02:00 UTC+01:00",
    );
    const midnight = { openNow: true, nextCloseTime: "2026-12-31T23:00:00Z" };
    expect(said({ ...midnight, specialDays: [newYear] })).toBe(
      "Open until Friday 2027-01-01 00:00 UTC+01:00. Maps does not say whether 2026-12-31 differs from the usual week",
    );
    // It opens again on the holiday, so that is the day in question.
    const shut = { openNow: false, nextOpenTime: "2027-01-01T11:00:00Z" };
    expect(said({ ...shut, specialDays: [eve] })).toBe(
      "Closed until Friday 2027-01-01 12:00 UTC+01:00. Maps does not say whether 2027-01-01 differs from the usual week",
    );
    expect(said({ ...shut, specialDays: [newYear] })).toBe(
      "Closed until Friday 2027-01-01 12:00 UTC+01:00",
    );
  });

  test("a place is still found when its clock cannot be read", async () => {
    const place = { displayName: { text: "Loom Bar" }, location: coords };
    const places = [
      {
        ...place,
        timeZone: { id: "Mars/Olympus" },
        currentOpeningHours: { openNow: true, nextCloseTime: "2026-12-31T14:00:00Z" },
      },
      {
        ...place,
        timeZone: { id: "Europe/Madrid" },
        currentOpeningHours: { openNow: false, nextOpenTime: "soon" },
      },
    ];
    const search = googlePlaceSearch("fixture", (async () =>
      Response.json({ places })) as unknown as typeof fetch);
    const [unknown, malformed] = await search("Loom Bar", undefined, undefined, undefined, true);
    expect(unknown).toMatchObject({ name: "Loom Bar", openNow: "Open" });
    expect(unknown).not.toHaveProperty("timeZone");
    expect(unknown).not.toHaveProperty("localTime");
    expect(malformed).toMatchObject({ timeZone: "Europe/Madrid", openNow: "Closed" });
  });

  test("a special date without listed hours is not an ordinary Monday", () => {
    expect(
      googlePlaceHours({
        regularOpeningHours: { weekdayDescriptions: ["Monday: 9 AM – 6 PM"] },
        currentOpeningHours: {
          weekdayDescriptions: ["Tuesday: Open 24 hours"],
          specialDays: [{ date: { year: 2026, month: 12, day: 28 } }],
        },
      }),
    ).toBe(
      "Monday 2026-12-28: special hours unknown; Next seven days, Tuesday: Open 24 hours; Monday: 9 AM – 6 PM",
    );
  });

  test("only a request for hours asks Google for regular and special hours", async () => {
    const masks: string[] = [];
    const search = googlePlaceSearch("fixture", (async (_input, options) => {
      masks.push(new Headers(options?.headers).get("x-goog-fieldmask")!);
      return Response.json({
        places: [
          {
            displayName: { text: "Loom Hall" },
            location: coords,
            regularOpeningHours: { weekdayDescriptions: ["Monday: 10:00 AM – 6:00 PM"] },
            currentOpeningHours: {
              weekdayDescriptions: ["Monday: Closed"],
              specialDays: [{ date: { year: 2026, month: 12, day: 28 } }],
            },
          },
          { displayName: { text: "Loom Lane" }, location: coords },
        ],
      });
    }) as typeof fetch);
    const handler = createDeviceActions({
      search,
      dispatch: async () => ({ status: "unavailable" }),
    });
    const find = async (extra: object) => {
      const result = await handler(session, "find_nearby_place", {
        query: "Loom",
        center: coords,
        ...extra,
      });
      return (result.structuredContent as { candidates: { openingHours?: string }[] }).candidates;
    };

    expect((await find({}))[0]?.openingHours).toBeUndefined();
    expect(masks[0]).not.toContain("OpeningHours");
    const places = await find({ includeHours: true });
    expect(masks[1]).toContain("places.currentOpeningHours");
    expect(masks[1]).toContain("places.regularOpeningHours");
    expect(masks[1]).toContain("places.businessStatus");
    expect(places[0]?.openingHours).toBe("Monday 2026-12-28: Closed; Monday: 10:00 AM – 6:00 PM");
    expect(places[1]?.openingHours).toBeUndefined();
  });

  test("Places searches near the handset and omits provider results with missing coordinates", async () => {
    const fetcher = (async (input, options) => {
      expect(input).toBe("https://places.googleapis.com/v1/places:searchText");
      expect(new Headers(options?.headers).get("x-goog-api-key")).toBe("fixture");
      expect(JSON.parse(String(options?.body))).toMatchObject({
        textQuery: "estanco",
        rankPreference: "DISTANCE",
        locationBias: { circle: { center: coords } },
      });
      return Response.json({
        places: [
          {
            id: "native-place-id",
            displayName: { text: "Store" },
            formattedAddress: "Main street",
            location: coords,
          },
          { displayName: { text: "No location" } },
        ],
      });
    }) as typeof fetch;
    expect(await googlePlaceSearch("fixture", fetcher)("estanco", coords)).toEqual([
      { name: "Store", address: "Main street", googlePlaceId: "native-place-id", ...coords },
    ]);
  });
});

describe("nearby lookup cancellation", () => {
  test("aborting before the fix arrives prevents a provider request", async () => {
    const started = Promise.withResolvers<void>();
    const fix = Promise.withResolvers<void>();
    let providerCalls = 0;
    const handler = createDeviceActions({
      dispatch: async () => {
        started.resolve();
        await fix.promise;
        return { status: "location", ...coords };
      },
      search: async () => {
        providerCalls++;
        return [];
      },
    });
    const controller = new AbortController();
    const result = handler(session, "find_nearby_place", { query: "fixture" }, controller.signal);
    await started.promise;
    controller.abort();
    fix.resolve();
    expect((await result).isError).toBe(true);
    expect(providerCalls).toBe(0);
  });

  for (const provider of ["Google", "Photon"]) {
    test(`a cancellation aborts the ongoing ${provider} fetch for an explicit center`, async () => {
      const started = Promise.withResolvers<AbortSignal>();
      const finish = Promise.withResolvers<void>();
      const fetcher = (async (_url, init) => {
        const signal = init?.signal;
        if (!signal) throw new Error("expected provider cancellation signal");
        started.resolve(signal);
        await finish.promise;
        signal.throwIfAborted();
        return Response.json({ places: [], features: [] });
      }) as typeof fetch;
      const handler = createDeviceActions({
        dispatch: async () => {
          throw new Error("An explicit center must not request a device fix");
        },
        search:
          provider === "Google"
            ? googlePlaceSearch("fixture", fetcher)
            : photonPlaceSearch(fetcher),
      });
      const controller = new AbortController();
      const result = handler(
        session,
        "find_nearby_place",
        { query: "fixture", center: coords },
        controller.signal,
      );
      const providerSignal = await started.promise;
      expect(providerSignal.aborted).toBe(false);
      controller.abort();
      finish.resolve();
      expect(providerSignal.aborted).toBe(true);
      expect((await result).isError).toBe(true);
    });
  }
});
