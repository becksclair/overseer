import { MCP_PROTOCOL_VERSION } from "@overseer/t3-operator";
import {
  distanceMeters,
  googlePlaceSearch,
  photonPlaceSearch,
  isCoordinates,
  NEARBY_RADIUS_METERS,
  type NearbyPlace,
  type PlaceSearch,
} from "./phone-places.ts";

type ActionOwner = "android" | "desktop";

export type MotionActivity = "walking" | "running" | "cycling" | "in_vehicle" | "still";
export type CallMotion = {
  activity: MotionActivity;
  since: string; // ISO-8601 UTC timestamp when this continuous activity began
  observedAt: string; // ISO-8601 UTC timestamp when confirmed/reported
};

export type PhoneAction =
  | { kind: "open_link"; url: string }
  | { kind: "find_intents"; app: string; query?: string }
  | { kind: "cancel_after_call_playback" }
  | {
      kind: "run_intent";
      candidateId: string;
      query?: string;
      mediaType?: "artist" | "track" | "playlist";
      artist?: string;
    }
  | { kind: "location" }
  | { kind: "local_context" }
  /** Session-scoped desktop-only visual triggers; never exposed in `toolsByOwner` on phone MCP. */
  | { kind: "capture_window_snapshot"; allowMessaging: false }
  | { kind: "read_selection" }
  | {
      kind: "walk_to";
      latitude: number;
      longitude: number;
      label: string;
      mapsApp?: "google" | "apple";
      googlePlaceId?: string;
      address?: string;
    };

export type IntentCandidate = {
  id: string;
  app: string;
  label: string;
  action: "launch" | "play_from_search" | "search" | "view";
  description: string;
};

export type PhoneResult = {
  status:
    | "opened"
    | "awaiting_tap"
    | "requested"
    | "after_call"
    | "cancelled"
    | "intents"
    | "location"
    | "local_context"
    | "captured"
    | "selected_text"
    | "unavailable";
  candidates?: IntentCandidate[];
  snapshotId?: string;
  text?: string;
  appName?: string;
  locality?: string;
  observedAt?: string;
  weatherCenter?: { latitude: number; longitude: number };
  motion?: CallMotion;
  message?: string;
  latitude?: number;
  longitude?: number;
  accuracyMeters?: number;
};

const destinationTtlMs = 15 * 60_000;
const maxDestinations = 256;
const boundedText = { type: "string", minLength: 1, maxLength: 200 };
const osmTagPattern = /^(?:shop|amenity|tourism|leisure|craft|office|healthcare):[a-z0-9_]{1,60}$/;
const describeTools = (owner: ActionOwner) => [
  {
    name: "open_link",
    description:
      "Open an HTTPS link on the device running this conversation. On Android, awaiting_tap means the user must tap a notification.",
    inputSchema: {
      type: "object",
      properties: { url: { type: "string", format: "uri", maxLength: 4096 } },
      required: ["url"],
      additionalProperties: false,
    },
  },
  {
    name: "find_nearby_place",
    description:
      "Get places matching a local business or category near the device running this conversation. For an explicitly named starting area, supply its verified center coordinates to search there without requesting device location. For category searches include an osmTag such as shop:tobacco, amenity:pharmacy or amenity:cafe. Omit osmTag for a business name. Distances are straight-line meters.",
    inputSchema: {
      type: "object",
      properties: {
        query: boundedText,
        osmTag: { type: "string", pattern: osmTagPattern.source },
        center: {
          type: "object",
          properties: {
            latitude: { type: "number", minimum: -90, maximum: 90 },
            longitude: { type: "number", minimum: -180, maximum: 180 },
          },
          required: ["latitude", "longitude"],
          additionalProperties: false,
        },
      },
      required: ["query"],
      additionalProperties: false,
    },
  },
  {
    name: "walk_to_place",
    description:
      "Open walking directions to the selected place. Prefer its placeId from this session. Use label and coordinates together only for an exact destination already established with the user or verified by another search tool.",
    inputSchema: {
      type: "object",
      properties: {
        ...(owner === "desktop"
          ? {
              mapsApp: {
                type: "string",
                enum: ["google", "apple"],
                description:
                  "Defaults to Google Maps in the browser. Choose apple when the user asks for the native Apple Maps app.",
              },
            }
          : {}),
        placeId: { type: "string" },
        label: boundedText,
        latitude: { type: "number", minimum: -90, maximum: 90 },
        longitude: { type: "number", minimum: -180, maximum: 180 },
      },
      oneOf: [
        { required: ["placeId"], properties: { label: false, latitude: false, longitude: false } },
        { required: ["label", "latitude", "longitude"], properties: { placeId: false } },
      ],
      additionalProperties: false,
    },
  },
  {
    name: "end_voice_call",
    description:
      "End the active Overseer voice call cleanly once your brief goodbye finishes playing. Use whenever the user asks you to hang up or end the voice call.",
    inputSchema: {
      type: "object",
      properties: {
        reason: { type: "string", minLength: 1, maxLength: 240 },
      },
      additionalProperties: false,
    },
  },
];

const toolsByOwner = {
  android: describeTools("android"),
  desktop: [
    ...describeTools("desktop"),
    {
      name: "send_walking_directions_to_phone",
      description:
        "Send walking directions to the user's paired Android phone when they ask for them there. Use the selected placeId from find_nearby_place in this conversation. A queued result is pending delivery. An awaiting_tap result means the user must tap the phone notification.",
      inputSchema: {
        type: "object",
        properties: { placeId: { type: "string" } },
        required: ["placeId"],
        additionalProperties: false,
      },
    },
  ],
};

const intentTools = [
  {
    name: "find_android_intents",
    description:
      "Discover actions the named Android app offers on this phone. Optionally describe the desired action in query. Choose a matching candidate.",
    inputSchema: {
      type: "object",
      properties: { app: boundedText, query: boundedText },
      required: ["app"],
      additionalProperties: false,
    },
  },
  {
    name: "run_android_intent",
    description:
      "Run an Android intent candidate from this conversation. For play_from_search, query is the media name. Optionally set mediaType and, for a track, artist. Launch and view take only candidateId. Receipts distinguish an activity opened, a request sent, playback scheduled for after_call, or a notification awaiting a tap.",
    inputSchema: {
      type: "object",
      properties: {
        candidateId: { type: "string", format: "uuid" },
        query: boundedText,
        mediaType: { type: "string", enum: ["artist", "track", "playlist"] },
        artist: boundedText,
      },
      required: ["candidateId"],
      dependentRequired: { mediaType: ["query"], artist: ["mediaType"] },
      dependentSchemas: { artist: { properties: { mediaType: { const: "track" } } } },
      additionalProperties: false,
    },
  },
  {
    name: "cancel_after_call_playback",
    description:
      "Cancel the music request scheduled for the end of this call. A cancelled receipt confirms the phone cleared the pending request.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
];

export function isIntentCandidateId(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(value);
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasKeys(value: Record<string, unknown>, keys: string[]): boolean {
  return (
    Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key))
  );
}

// Android accepts up to 256 UTF-16 units. Leave a complete character at the boundary.
function androidWalkingLabel(name: string) {
  return (
    name
      .trim()
      .slice(0, 256)
      .replace(/[\uD800-\uDBFF]$/u, "") || "Walking destination"
  );
}

export function shortText(value: unknown, maxLength = 200): value is string {
  return typeof value === "string" && value.trim().length > 0 && value.length <= maxLength;
}

function toolResult(value: Record<string, unknown>, isError = false) {
  return {
    content: [{ type: "text", text: JSON.stringify(value) }],
    structuredContent: value,
    isError,
  };
}

const encodeForHandset = (text: string) =>
  text.replace(
    /%(?![0-9A-Fa-f]{2})|[[\]\\^`{|}]/g,
    (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
  );

/** Percent-encodes what WHATWG URLs leave raw but the handset's java.net.URI rejects. */
function handsetUri(url: URL): string {
  const [target = "", ...fragment] = url.href.slice(url.origin.length).split("#");
  return (
    url.origin +
    encodeForHandset(target) +
    (fragment.length ? `#${encodeForHandset(fragment.join("%23"))}` : "")
  );
}

function failure(message: string) {
  return toolResult({ status: "unavailable", message }, true);
}

export function createPhoneMcpHandler(options: {
  dispatch: (sessionId: string, action: PhoneAction) => Promise<PhoneResult>;
  handoff?: (
    threadId: string,
    action: Extract<PhoneAction, { kind: "walk_to" }>,
  ) => Promise<{ status: "queued" | "awaiting_tap" | "unavailable"; message?: string }>;
  endVoiceCall?: (
    threadId: string,
    reason?: string,
  ) => Promise<{ ok: boolean; ending?: boolean; reason?: string }>;
  search?: PlaceSearch;
  now?: () => number;
}) {
  const apiKey = process.env.OVERSEER_GOOGLE_PLACES_API_KEY;
  const search = options.search ?? (apiKey ? googlePlaceSearch(apiKey) : photonPlaceSearch());
  const now = options.now ?? Date.now;
  const lookups = new Map<string, AbortController>();
  const destinations = new Map<
    string,
    { sessionId: string; expiresAt: number; place: NearbyPlace }
  >();
  function selectedPlace(sessionId: string, placeId: string) {
    const entry = destinations.get(placeId);
    if (entry?.sessionId === sessionId && entry.expiresAt > now()) return entry.place;
  }

  async function callTool(
    sessionId: string,
    owner: ActionOwner,
    name: string,
    args: Record<string, unknown>,
    signal: AbortSignal,
  ) {
    switch (name) {
      case "end_voice_call": {
        if (
          Object.keys(args).some((key) => key !== "reason") ||
          (args.reason !== undefined && !shortText(args.reason, 240))
        )
          return failure("Optional reason must be a non-empty string up to 240 characters.");
        if (!options.endVoiceCall)
          return failure("Ending the active voice call is unavailable on this daemon.");
        const reason = typeof args.reason === "string" ? args.reason.trim() : undefined;
        const result = await options.endVoiceCall(sessionId, reason);
        if (!result.ok) return failure(result.reason ?? "There is no active voice call to end.");
        return toolResult({
          status: "ending",
          reason: reason ?? "Assistant ended the voice call",
          note: "The voice call will end automatically as soon as your reply finishes. Give a short, natural goodbye (plus any requested answer) with no follow-up questions.",
        });
      }
      case "cancel_after_call_playback": {
        if (Object.keys(args).length) return failure("Cancellation takes no arguments.");
        const result = await options.dispatch(sessionId, { kind: "cancel_after_call_playback" });
        return toolResult(result, result.status === "unavailable");
      }
      case "find_android_intents": {
        if (
          !shortText(args.app) ||
          (args.query !== undefined && !shortText(args.query)) ||
          Object.keys(args).some((key) => key !== "app" && key !== "query")
        )
          return failure("Supply an app name and an optional search query.");
        const result = await options.dispatch(sessionId, {
          kind: "find_intents",
          app: args.app.trim(),
          ...(args.query ? { query: args.query.trim() } : {}),
        });
        return toolResult(result, result.status === "unavailable");
      }
      case "run_android_intent": {
        const { mediaType } = args;
        if (
          !isIntentCandidateId(args.candidateId) ||
          (args.query !== undefined && !shortText(args.query)) ||
          (mediaType !== undefined &&
            (args.query === undefined ||
              (mediaType !== "artist" && mediaType !== "track" && mediaType !== "playlist"))) ||
          (args.artist !== undefined && (mediaType !== "track" || !shortText(args.artist))) ||
          Object.keys(args).some(
            (key) => !["candidateId", "query", "mediaType", "artist"].includes(key),
          )
        )
          return failure(
            "Supply a discovered candidateId. For typed media, supply its name as query and choose artist, track or playlist. Only a track accepts an additional artist name.",
          );
        const result = await options.dispatch(sessionId, {
          kind: "run_intent",
          candidateId: args.candidateId,
          ...(args.query ? { query: args.query.trim() } : {}),
          ...(mediaType ? { mediaType } : {}),
          ...(args.artist ? { artist: args.artist.trim() } : {}),
        });
        return toolResult(result, result.status === "unavailable");
      }
      case "open_link": {
        if (!hasKeys(args, ["url"]) || typeof args.url !== "string" || args.url.length > 4096)
          return failure("Supply an HTTPS URL.");
        const url = URL.parse(args.url);
        if (!url || url.protocol !== "https:" || url.username || url.password)
          return failure("Supply an HTTPS URL without embedded credentials.");
        const result = await options.dispatch(sessionId, {
          kind: "open_link",
          url: owner === "android" ? handsetUri(url) : url.href,
        });
        return toolResult(result, result.status === "unavailable");
      }
      case "find_nearby_place": {
        if (
          Object.keys(args).some((key) => !["query", "osmTag", "center"].includes(key)) ||
          !shortText(args.query) ||
          (args.osmTag !== undefined &&
            (typeof args.osmTag !== "string" || !osmTagPattern.test(args.osmTag)))
        )
          return failure("Supply a place name or category.");
        signal.throwIfAborted();
        let center = args.center;
        if (center === undefined) {
          const fix = await options.dispatch(sessionId, { kind: "location" });
          signal.throwIfAborted();
          if (fix.status !== "location" || !isCoordinates(fix))
            return failure(fix.message ?? "Could not obtain the device’s current location.");
          center = { latitude: fix.latitude, longitude: fix.longitude };
        }
        if (
          !record(center) ||
          !hasKeys(center, ["latitude", "longitude"]) ||
          !isCoordinates(center)
        )
          return failure("Supply verified latitude and longitude for the search center.");
        const places = await search(
          args.query.trim(),
          center,
          typeof args.osmTag === "string" ? args.osmTag : undefined,
          signal,
        );
        signal.throwIfAborted();
        const time = now();
        for (const [id, entry] of destinations)
          if (entry.expiresAt <= time) destinations.delete(id);
        const candidates = places
          .map((place) => ({ place, straightLineDistanceMeters: distanceMeters(center, place) }))
          .filter((candidate) => candidate.straightLineDistanceMeters <= NEARBY_RADIUS_METERS)
          .toSorted((a, b) => a.straightLineDistanceMeters - b.straightLineDistanceMeters)
          .slice(0, 5)
          .map(({ place, straightLineDistanceMeters }) => {
            if (destinations.size >= maxDestinations) {
              const oldest = destinations.keys().next();
              if (!oldest.done) destinations.delete(oldest.value);
            }
            const placeId = crypto.randomUUID();
            destinations.set(placeId, { sessionId, expiresAt: time + destinationTtlMs, place });
            return {
              placeId,
              name: place.name,
              address: place.address,
              latitude: place.latitude,
              longitude: place.longitude,
              straightLineDistanceMeters,
            };
          });
        return toolResult({
          status: "places",
          source: apiKey ? "Google Maps" : "© OpenStreetMap contributors (Photon)",
          ...(apiKey ? {} : { attributionUrl: "https://www.openstreetmap.org/copyright" }),
          radiusMeters: NEARBY_RADIUS_METERS,
          candidates,
        });
      }
      case "send_walking_directions_to_phone": {
        if (!hasKeys(args, ["placeId"]) || typeof args.placeId !== "string")
          return failure("Supply the selected placeId from this conversation.");
        const place = selectedPlace(sessionId, args.placeId);
        if (!place)
          return failure("That place is unavailable in this session. Search for it again.");
        if (!options.handoff) return failure("Phone handoff is unavailable.");
        const result = await options.handoff(sessionId, {
          kind: "walk_to",
          latitude: place.latitude,
          longitude: place.longitude,
          label: androidWalkingLabel(place.name),
        });
        return toolResult(result, result.status === "unavailable");
      }
      case "walk_to_place": {
        const { mapsApp, ...destination } = args;
        if (
          mapsApp !== undefined &&
          (owner !== "desktop" || (mapsApp !== "google" && mapsApp !== "apple"))
        )
          return failure("Choose Google Maps or Apple Maps on a Mac.");
        let action: Extract<PhoneAction, { kind: "walk_to" }>;
        if (hasKeys(destination, ["placeId"]) && typeof destination.placeId === "string") {
          const place = selectedPlace(sessionId, destination.placeId);
          if (!place)
            return failure("That place is unavailable in this session. Search for it again.");
          const { latitude, longitude } = place;
          const label = owner === "android" ? androidWalkingLabel(place.name) : place.name;
          action = { kind: "walk_to", latitude, longitude, label };
          // Google formatted addresses identify the storefront. Photon may supply only a street or city.
          if (mapsApp === "apple" && place.googlePlaceId && place.address)
            action.address = place.address;
          if (owner === "desktop" && mapsApp !== "apple" && place.googlePlaceId)
            action.googlePlaceId = place.googlePlaceId;
        } else if (
          hasKeys(destination, ["label", "latitude", "longitude"]) &&
          shortText(args.label) &&
          isCoordinates(args)
        ) {
          action = {
            kind: "walk_to",
            label: args.label.trim(),
            latitude: args.latitude,
            longitude: args.longitude,
          };
        } else
          return failure(
            "Supply the placeId, or the verified destination's label, latitude and longitude.",
          );
        if (mapsApp) action.mapsApp = mapsApp;
        const result = await options.dispatch(sessionId, action);
        return toolResult(result, result.status === "unavailable");
      }
      default:
        return failure("Unknown device tool.");
    }
  }

  return async (
    request: Request,
    sessionId: string,
    owner: ActionOwner = "android",
    intentActions = false,
  ): Promise<Response> => {
    // This endpoint is for the native operator client. It accepts no browser origins.
    if (request.headers.has("origin")) return new Response(null, { status: 403 });
    if (request.method !== "POST")
      return new Response(null, { status: 405, headers: { allow: "POST" } });
    if (request.headers.get("content-type")?.split(";")[0]?.trim() !== "application/json")
      return new Response(null, { status: 415 });

    let id: string | number | null = null;
    const rpcError = (code: number, message: string, status = 200) =>
      Response.json({ jsonrpc: "2.0", id, error: { code, message } }, { status });
    const reply = (result: unknown) => Response.json({ jsonrpc: "2.0", id, result });
    let rpc: unknown;
    try {
      rpc = await request.json();
    } catch {
      return rpcError(-32700, "Parse error", 400);
    }
    if (!record(rpc) || rpc.jsonrpc !== "2.0" || typeof rpc.method !== "string")
      return rpcError(-32600, "Invalid Request", 400);
    if (!Object.hasOwn(rpc, "id")) {
      if (rpc.method === "notifications/cancelled" && record(rpc.params)) {
        const requestId = rpc.params.requestId;
        if (typeof requestId === "string" || Number.isSafeInteger(requestId))
          lookups.get(JSON.stringify([sessionId, requestId]))?.abort();
      }
      if (rpc.method.startsWith("notifications/")) return new Response(null, { status: 202 });
      return rpcError(-32600, "Request id required", 400);
    }
    if (typeof rpc.id !== "string" && !Number.isSafeInteger(rpc.id))
      return rpcError(-32600, "Invalid request id", 400);
    id = rpc.id as string | number;
    // Recent Codex probes server/discover before negotiating the 2025 handshake.
    if (rpc.method === "server/discover") return rpcError(-32601, "Method not found");
    const version = request.headers.get("mcp-protocol-version");
    if (version && version !== MCP_PROTOCOL_VERSION && version !== "2025-11-25")
      return rpcError(-32600, "Unsupported MCP protocol version", 400);
    const deviceTools =
      owner === "android" && intentActions
        ? [...toolsByOwner.android, ...intentTools]
        : toolsByOwner[owner];
    switch (rpc.method) {
      case "initialize":
        if (!record(rpc.params) || typeof rpc.params.protocolVersion !== "string")
          return rpcError(-32602, "Missing protocolVersion");
        return reply({
          protocolVersion:
            rpc.params.protocolVersion === "2025-11-25" ? "2025-11-25" : MCP_PROTOCOL_VERSION,
          capabilities: { tools: {} },
          serverInfo: { name: "overseer-phone", version: "1" },
        });
      case "ping":
        return reply({});
      case "tools/list":
        return reply({ tools: deviceTools });
      case "tools/call": {
        const params = rpc.params;
        if (
          !record(params) ||
          typeof params.name !== "string" ||
          !deviceTools.some((tool) => tool.name === params.name)
        )
          return rpcError(-32602, "Unknown device tool");
        const args = params.arguments ?? {};
        if (!record(args)) return rpcError(-32602, "Expected an arguments object");
        const lookup = params.name === "find_nearby_place" ? new AbortController() : undefined;
        const key = JSON.stringify([sessionId, id]);
        if (lookup) {
          if (lookups.has(key)) return rpcError(-32600, "Lookup request ID already active");
          lookups.set(key, lookup);
        }
        const signal = lookup ? AbortSignal.any([request.signal, lookup.signal]) : request.signal;
        try {
          return reply(await callTool(sessionId, owner, params.name, args, signal));
        } catch (error) {
          if (lookup && signal.aborted) return reply(failure("Nearby lookup cancelled."));
          return reply(failure(error instanceof Error ? error.message : "Device action failed."));
        } finally {
          if (lookup) lookups.delete(key);
        }
      }
      default:
        return rpcError(-32601, "Method not found");
    }
  };
}
