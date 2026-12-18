import { describe, expect, test } from "bun:test";
import { createPhoneMcpHandler, type PhoneAction } from "./phone-mcp.ts";
import { googlePlaceSearch, photonPlaceSearch } from "./phone-places.ts";

const session = "caller";
const coords = { latitude: 40.421, longitude: -3.701 };
const body = (payload: unknown) =>
  new Request("http://localhost/mcp", {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify(payload),
  });

function harness(
  owner: "android" | "desktop" = "android",
  handoff?: Parameters<typeof createPhoneMcpHandler>[0]["handoff"],
  closestName = "Closest",
  endVoiceCall?: Parameters<typeof createPhoneMcpHandler>[0]["endVoiceCall"],
) {
  const actions: { sessionId: string; action: PhoneAction }[] = [];
  let now = 100;
  const handler = createPhoneMcpHandler({
    handoff,
    endVoiceCall,
    now: () => now,
    search: async () => [
      { name: "Far", address: "B", ...coords, latitude: 40.46 },
      {
        name: closestName,
        address: "A",
        ...coords,
        latitude: 40.422,
        googlePlaceId: "test-places-id",
      },
      { name: "Other city", address: "C", latitude: 1, longitude: 2 },
    ],
    dispatch: async (sessionId, action) => {
      actions.push({ sessionId, action });
      return action.kind === "location"
        ? { status: "location", ...coords, accuracyMeters: 12 }
        : { status: "opened" };
    },
  });
  async function call(
    name: string,
    args: Record<string, unknown>,
    caller = session,
    intentActions = false,
  ) {
    const response = await handler(
      body({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
      caller,
      owner,
      intentActions,
    );
    return (await response.json()).result;
  }
  return { handler, actions, call, expire: () => (now += 16 * 60_000) };
}

describe("operator phone tools", () => {
  test("negotiates Codex discovery fallback and advertises three typed tools", async () => {
    const { handler } = harness();
    const discover = body({ jsonrpc: "2.0", id: 7, method: "server/discover" });
    discover.headers.set("mcp-protocol-version", "2026-07-28");
    expect(await (await handler(discover, session)).json()).toMatchObject({
      id: 7,
      error: { code: -32601 },
    });
    const init = await handler(
      body({
        jsonrpc: "2.0",
        id: 8,
        method: "initialize",
        params: { protocolVersion: "2025-06-18" },
      }),
      session,
    );
    expect(await init.json()).toMatchObject({
      id: 8,
      result: { protocolVersion: "2025-06-18", capabilities: { tools: {} } },
    });
    const ack = await handler(
      body({ jsonrpc: "2.0", method: "notifications/initialized" }),
      session,
    );
    expect(ack.status).toBe(202);
    const listed = await handler(body({ jsonrpc: "2.0", id: 9, method: "tools/list" }), session);
    expect((await listed.json()).result.tools.map((tool: { name: string }) => tool.name)).toEqual([
      "open_link",
      "find_nearby_place",
      "walk_to_place",
      "end_voice_call",
    ]);
    const fromBrowser = body({ jsonrpc: "2.0", id: 9, method: "tools/list" });
    fromBrowser.headers.set("Origin", "https://unrelated.example");
    expect((await handler(fromBrowser, session)).status).toBe(403);
  });

  test("end_voice_call validates optional reason and delegates hangup to the daemon callback", async () => {
    const ended: Array<{ sessionId: string; reason?: string }> = [];
    const { call } = harness("android", undefined, "Closest", async (sessionId, reason) => {
      ended.push({ sessionId, reason });
      return { ok: true, ending: true, reason };
    });

    expect((await call("end_voice_call", { reason: "   " })).isError).toBe(true);
    expect((await call("end_voice_call", { extra: true })).isError).toBe(true);
    expect(ended).toEqual([]);

    const ok = await call("end_voice_call", { reason: "User asked to hang up" });
    expect(ok.isError).toBe(false);
    expect(ok.structuredContent).toMatchObject({
      status: "ending",
      reason: "User asked to hang up",
    });
    expect(ended).toEqual([{ sessionId: session, reason: "User asked to hang up" }]);

    const unavailable = harness("desktop");
    expect((await unavailable.call("end_voice_call", {})).isError).toBe(true);
  });

  test("opening a link only dispatches a validated HTTPS URL to the caller", async () => {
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
    expect(actions).toEqual([
      { sessionId: session, action: { kind: "open_link", url: "https://example.com/path" } },
    ]);
  });

  test("Android intent tools validate discovery and media requests before dispatch", async () => {
    const { call, actions } = harness();
    const id = crypto.randomUUID();
    const find = (args: Record<string, unknown>) =>
      call("find_android_intents", args, session, true);
    const run = (args: Record<string, unknown>) => call("run_android_intent", args, session, true);
    const cancel = (args: Record<string, unknown>) =>
      call("cancel_after_call_playback", args, session, true);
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

  test("a link is percent-encoded for the handset's strict URI parser without changing its target", async () => {
    const { call, actions } = harness();
    await call("open_link", { url: "https://fonts.googleapis.com/css2?family=Roboto|Lato" });
    await call("open_link", { url: "https://example.com/a[1]|b/100%?q={x}^`\\&p=%41#top#2" });
    expect(actions.map(({ action }) => action)).toEqual([
      { kind: "open_link", url: "https://fonts.googleapis.com/css2?family=Roboto%7CLato" },
      {
        kind: "open_link",
        url: "https://example.com/a%5B1%5D%7Cb/100%25?q=%7Bx%7D%5E%60%5C&p=%41#top%232",
      },
    ]);
  });

  test("the second turn reuses the exact nearby place only in its own session and while fresh", async () => {
    const { call, actions, expire } = harness();
    const { candidates } = (await call("find_nearby_place", { query: "estanco" }))
      .structuredContent;
    expect(candidates.map((p: { name: string }) => p.name)).toEqual(["Closest", "Far"]);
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
        action: { kind: "walk_to", label: "Closest", ...coords, latitude: 40.422 },
      },
    ]);
  });

  test("the Mac opens the same selected business in Google by default or Apple on request", async () => {
    const { handler, call, actions } = harness("desktop");
    const listed = await handler(
      body({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      session,
      "desktop",
    );
    const walk = (await listed.json()).result.tools.find(
      (tool: { name: string }) => tool.name === "walk_to_place",
    );
    expect(walk.inputSchema.properties.mapsApp.enum).toEqual(["google", "apple"]);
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
    expect(
      (await harness().call("walk_to_place", { ...coords, label: "Shop", mapsApp: "apple" }))
        .isError,
    ).toBe(true);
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

  test("the Mac hands off only a fresh place selected in this conversation", async () => {
    const tool = "send_walking_directions_to_phone";
    const handoffs: { threadId: string; action: PhoneAction }[] = [];
    let status: "queued" | "awaiting_tap" | "unavailable" = "queued";
    const { call, actions, handler, expire } = harness("desktop", async (threadId, action) => {
      handoffs.push({ threadId, action });
      return { status };
    });
    const list = await handler(
      body({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      session,
      "desktop",
    );
    expect((await list.json()).result.tools).toContainEqual(
      expect.objectContaining({
        name: tool,
        inputSchema: {
          type: "object",
          properties: { placeId: { type: "string" } },
          required: ["placeId"],
          additionalProperties: false,
        },
      }),
    );
    const { candidates } = (await call("find_nearby_place", { query: "shop", center: coords }))
      .structuredContent;
    const { placeId } = candidates[0];
    const android = await handler(
      body({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: tool, arguments: { placeId } },
      }),
      session,
      "android",
    );
    expect((await android.json()).error.code).toBe(-32602);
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
        threadId: session,
        action: {
          kind: "walk_to",
          label: "Closest",
          latitude: 40.422,
          longitude: coords.longitude,
        },
      });
    expect(actions).toHaveLength(0);
  });

  test("long place names fit the Android notification without moving the destination", async () => {
    const prefix = "A".repeat(255);
    const { call } = harness(
      "desktop",
      async (_thread, action) => {
        expect(action).toEqual({
          kind: "walk_to",
          label: prefix,
          latitude: 40.422,
          longitude: coords.longitude,
        });
        return { status: "queued" };
      },
      prefix + "🗺 Museum",
    );
    const { candidates } = (await call("find_nearby_place", { query: "Museum", center: coords }))
      .structuredContent;
    expect(
      (await call("send_walking_directions_to_phone", { placeId: candidates[0].placeId }))
        .structuredContent.status,
    ).toBe("queued");
  });

  test("a direct Android route accepts a selected place with a long name", async () => {
    const prefix = "A".repeat(255);
    const { call, actions } = harness("android", undefined, prefix + "🗺 Museum");
    const { candidates } = (await call("find_nearby_place", { query: "museum", center: coords }))
      .structuredContent;
    await call("walk_to_place", { placeId: candidates[0].placeId });
    expect(actions.at(-1)?.action).toEqual({
      kind: "walk_to",
      label: prefix,
      latitude: 40.422,
      longitude: coords.longitude,
    });
  });

  test("a Mac with no handoff configured reports the phone unavailable", async () => {
    const { call, actions } = harness("desktop");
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

  test("a denied location does not reach the search provider", async () => {
    let searched = false;
    const handler = createPhoneMcpHandler({
      dispatch: async () => ({ status: "unavailable", message: "Location permission denied." }),
      search: async () => {
        searched = true;
        return [];
      },
    });
    const res = await handler(
      body({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "find_nearby_place",
          arguments: { query: "estanco" },
        },
      }),
      session,
    );
    expect((await res.json()).result).toMatchObject({
      isError: true,
      structuredContent: { message: "Location permission denied." },
    });
    expect(searched).toBe(false);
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
  const requestId = 17;
  const lookup = (center?: typeof coords) =>
    body({
      jsonrpc: "2.0",
      id: requestId,
      method: "tools/call",
      params: {
        name: "find_nearby_place",
        arguments: { query: "fixture", ...(center ? { center } : {}) },
      },
    });
  const cancel = () =>
    body({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId } });

  for (const transport of ["HTTP abort", "MCP notification"]) {
    test(`${transport} before the fix arrives prevents a provider request`, async () => {
      const started = Promise.withResolvers<void>();
      const fix = Promise.withResolvers<void>();
      let providerCalls = 0;
      const handler = createPhoneMcpHandler({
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
      const result = handler(new Request(lookup(), { signal: controller.signal }), session);
      await started.promise;
      if (transport === "HTTP abort") controller.abort();
      else expect((await handler(cancel(), session)).status).toBe(202);
      fix.resolve();
      expect((await (await result).json()).result.isError).toBe(true);
      expect(providerCalls).toBe(0);
    });
  }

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
      const handler = createPhoneMcpHandler({
        dispatch: async () => {
          throw new Error("An explicit center must not request a device fix");
        },
        search:
          provider === "Google"
            ? googlePlaceSearch("fixture", fetcher)
            : photonPlaceSearch(fetcher),
      });
      const result = handler(lookup(coords), session);
      const providerSignal = await started.promise;
      await handler(cancel(), "another-session");
      expect(providerSignal.aborted).toBe(false);
      await handler(cancel(), session);
      finish.resolve();
      expect(providerSignal.aborted).toBe(true);
      expect((await (await result).json()).result.isError).toBe(true);
    });
  }
});
