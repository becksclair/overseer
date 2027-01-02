import { z } from "zod";
import {
  distanceMeters,
  configuredPlaceSearch,
  isCoordinates,
  MORE_PLACES,
  NEARBY_RADIUS_METERS,
  PLACE_HOURS_HELP,
  placeSource,
  type NamedPlaceSearch,
  type NearbyPlace,
} from "./phone-places.ts";
import { NODE_REPL_JS_TOOL_NAME } from "./node-repl-worker.ts";
import type { PhoneCommandSetup } from "./phone-commands.ts";
import type { PhotoAction, PhotoAnswer } from "./photo-wire.ts";
import type { HoursFrom } from "./prompts/en.ts";
import { controlPrompts } from "./prompts/index.ts";

type Coordinates = Pick<NearbyPlace, "latitude" | "longitude" | "googlePlaceId">;

export type MotionActivity = "walking" | "running" | "cycling" | "in_vehicle" | "still";
export type CallMotion = {
  activity: MotionActivity;
  since: string; // ISO-8601 UTC timestamp when this continuous activity began
  observedAt: string; // ISO-8601 UTC timestamp when confirmed/reported
};

/** What an app is to do, in Android's own terms. Android tells which apps can. */
export type AndroidRequest = {
  kind: "run_intent";
  action: string;
  data?: string;
  /** From a phone: "phone-file:…". */
  file?: string;
  type?: string;
  app?: string;
  extras?: Record<string, string | number | boolean | string[] | number[]>;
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
  | AndroidRequest
  | PhotoAction
  /** In Termux. `start` goes on by itself, and the answer is what `look` prints within `seconds`. */
  | {
      kind: "run_command";
      start?: { script: string; stdin: string };
      look: string;
      seconds: number;
    }
  | { kind: "location" }
  | { kind: "local_context" }
  /** Session-scoped desktop-only visual triggers; never exposed as a tool. */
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
/** What an app takes from others, as its own manifest puts it. */
export type AcceptedIntent = {
  actions: string[];
  schemes?: string[];
  hosts?: string[];
  paths?: string[];
  types?: string[];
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
    | "queued"
    | "ran"
    | "photography"
    | "unavailable";
  /** Set if it is not the device that asked. */
  device?: "paired_phone";
  candidates?: IntentCandidate[];
  accepts?: AcceptedIntent[];
  /** How many more there are than one answer holds. */
  acceptsNotShown?: number;
  /** Those that could take what another one did not, or that have a similar name. */
  apps?: { app: string; label: string }[];
  snapshotId?: string;
  text?: string;
  appName?: string;
  locality?: string;
  observedAt?: string;
  weatherCenter?: { latitude: number; longitude: number };
  motion?: CallMotion;
  /** What became of something asked of its camera. */
  photo?: PhotoAnswer;
  /** What a command printed. */
  stdout?: string;
  /** Whether the phone has Termux:API. */
  termuxApi?: boolean;
  /** What the phone still needs before it runs commands. */
  setup?: PhoneCommandSetup;
  message?: string;
  /** It may have been done all the same, so nothing may do it a second time. */
  uncertain?: true;
  latitude?: number;
  longitude?: number;
  accuracyMeters?: number;
};

const destinationTtlMs = 15 * 60_000;
const maxDestinations = 256;
const boundedText = z.string().min(1).max(200);
const coordinates = {
  latitude: z.number().min(-90).max(90),
  longitude: z.number().min(-180).max(180),
};
const travelModes = ["walking", "driving", "transit", "bicycling"] as const;
const osmTagPattern = /^(?:shop|amenity|tourism|leisure|craft|office|healthcare):[a-z0-9_]{1,60}$/;
/**
 * What opens somewhere the owner sees it. She has these wherever they ask from: on the device that
 * asked, or else on their paired phone.
 */
export const deviceTools = [
  {
    name: "open_link",
    description:
      "Open an HTTPS link on the device running this conversation, or on their paired phone if that has no screen to open it. An Android phone opens it in the app it belongs to, also over another app and while a call goes on. Take it from a search, an opened page, what you read or the user's own words, exactly as it stands there. Once this request has read something private of theirs, such as mail, messages, notes, the calendar, files or memories, a link that you put together or add to is not opened. After only their calendar, notes, reminders or memories you may add to the end of a page that a search led to or that they named, such as the date and time on a booking page. To open directions or show a place on the map, use open_map. opened means that it is on their screen. awaiting_tap means that the phone was locked or did not allow it, so a notification waits for their tap. in_chat means that no device could open it and the link is in their chat.",
    validateRawArguments: true as const,
    inputSchema: z.strictObject({ url: z.string().max(4096) }),
  },
  {
    name: "find_nearby_place",
    description:
      "Find a business by its name, or places of a category, anywhere in the world. Put the town or country they asked about in the query. Without a center the search leans towards where the device is, which helps to choose between places of the same name and limits nothing. For what is near an area they named, supply its verified center coordinates. For category searches include an osmTag such as shop:tobacco, amenity:pharmacy or amenity:cafe. Omit osmTag for a business name. Distances are straight-line meters. " +
      PLACE_HOURS_HELP,
    validateRawArguments: true as const,
    inputSchema: z.strictObject({
      query: boundedText,
      includeHours: z.boolean().optional(),
      osmTag: z.string().regex(osmTagPattern).optional(),
      center: z.strictObject(coordinates).optional(),
    }),
  },
  {
    name: "walk_to_place",
    description:
      "Open walking directions to the selected place, as open_link opens a link. Prefer its placeId from this session. Use label and coordinates together only for an exact destination already established with the user or verified by another search tool. mapsApp counts on a Mac.",
    validateRawArguments: true as const,
    inputSchema: z.strictObject({
      placeId: z.string().optional(),
      label: boundedText.optional(),
      latitude: coordinates.latitude.optional(),
      longitude: coordinates.longitude.optional(),
      mapsApp: z.enum(["google", "apple"]).optional(),
    }),
  },
  {
    name: "open_map",
    description:
      "Open Google Maps, as open_link opens a link, with directions to a place or the place itself. If asked for a link to keep or share, give the link in chat instead. Give the placeId of a place found in this session, or the destination in words, such as a name with its town, an address or coordinates. travelMode opens directions from where they are. Without it the map only shows the place.",
    validateRawArguments: true as const,
    inputSchema: z.strictObject({
      placeId: z.string().optional(),
      destination: boundedText.optional(),
      travelMode: z.enum(travelModes).optional(),
    }),
  },
  {
    name: "send_walking_directions_to_phone",
    description:
      "Send walking directions to the user's paired Android phone when they ask for them there. Use the selected placeId from find_nearby_place in this conversation. A queued result is pending delivery. An awaiting_tap result means the user must tap the phone notification.",
    validateRawArguments: true as const,
    inputSchema: z.strictObject({ placeId: z.string() }),
  },
  {
    name: "find_android_intents",
    description:
      "Discover what the named app on their Android phone can do. candidates are ready to run by their id. accepts is all that its manifest takes from others: actions, with the link schemes, hosts, paths and file types that go with them. Describe the desired action in query to see what fits first.",
    validateRawArguments: true as const,
    inputSchema: z.strictObject({ app: boundedText, query: boundedText.optional() }),
  },
  {
    name: "run_android_intent",
    description:
      "Have an app on their Android phone do something. Say what in Android's own terms: an action such as VIEW, EDIT, SEND, SET_TIMER or android.settings.WIFI_SETTINGS, with a link in data or a file, and whatever else that action takes in extras. Android finds the app, or asks the owner if several can. Name app only if it matters which one. If none takes it, apps lists those that could. VIEW shows a file and uploads nothing. SEND hands a text or file to an app that is ready to send it, or to upload it as Drive does, and the owner does the rest. " +
      "Or give a candidateId from find_android_intents. For play_from_search, query is the media name. Optionally set mediaType and, for a track, artist. " +
      "It opens at once, also over another app and while a call goes on. opened means Android opened what you asked for. A timer given its length is running and an alarm given its time is set, unless Android is still asking which app to use. When the action opens a draft, form, dialler or chooser, report what is ready for the owner to finish. Nothing has been sent, saved or dialled yet. Other receipts tell of a request sent, playback scheduled for after_call, or a notification awaiting a tap.",
    validateRawArguments: true as const,
    inputSchema: z.strictObject({
      action: boundedText
        .optional()
        .describe("Without a dot it stands for one of android.intent.action."),
      data: z.string().min(1).max(4096).optional().describe("An address of any scheme."),
      file: z
        .string()
        .min(1)
        .max(4096)
        .optional()
        .describe(
          "As save_to_phone takes it. One that is not on the phone yet is saved there first.",
        ),
      type: boundedText.optional().describe("MIME type, if the file does not tell."),
      app: boundedText.optional().describe("Its name or package."),
      extras: z
        .record(
          boundedText,
          z.union([
            z.string(),
            z.number(),
            z.boolean(),
            z.array(z.string()),
            z.array(z.number().int()),
          ]),
        )
        .optional()
        .describe('By their full names, such as "android.intent.extra.TEXT".'),
      candidateId: z.guid().optional(),
      query: boundedText.optional(),
      mediaType: z.enum(["artist", "track", "playlist"]).optional(),
      artist: boundedText.optional(),
    }),
  },
  {
    name: "cancel_after_call_playback",
    description:
      "Cancel the music request scheduled for the end of this call. A cancelled receipt confirms the phone cleared the pending request.",
    validateRawArguments: true as const,
    inputSchema: z.strictObject({}),
  },
];

/** What acts on the apps of an Android phone. */
export const intentToolNames: ReadonlySet<string> = new Set([
  "find_android_intents",
  "run_android_intent",
  "cancel_after_call_playback",
]);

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

/** Google Maps with a place, or the way there. Only these fields can differ. */
function mapUrl(to: Coordinates | string, travelMode?: string) {
  const url = new URL(`https://www.google.com/maps/${travelMode ? "dir" : "search"}/`);
  const target = travelMode ? "destination" : "query";
  url.searchParams.set("api", "1");
  if (typeof to === "string") url.searchParams.set(target, to);
  else {
    // Always decimal, since Maps cannot read an exponent.
    const at = [to.latitude, to.longitude].map((degrees) => degrees.toFixed(7)).join(",");
    url.searchParams.set(target, at);
    if (to.googlePlaceId) url.searchParams.set(`${target}_place_id`, to.googlePlaceId);
  }
  if (travelMode) url.searchParams.set("travelmode", travelMode);
  return url.href;
}

function failure(message: string) {
  return toolResult({ status: "unavailable", message }, true);
}

/** The same action as the Android app takes it. */
export function forHandset(action: PhoneAction): PhoneAction {
  if (action.kind === "open_link") return { ...action, url: handsetUri(new URL(action.url)) };
  if (action.kind !== "walk_to") return action;
  const { kind, label, latitude, longitude } = action;
  return { kind, label: androidWalkingLabel(label), latitude, longitude };
}

/** Where a turn with these tools can look opening hours up, if anywhere. */
export function hoursFrom(bound: { has(name: string): boolean }): HoursFrom | undefined {
  const hasPlaces = bound.has("find_nearby_place");
  const hasBrowser = bound.has(NODE_REPL_JS_TOOL_NAME);
  // Without a key, places come from OpenStreetMap, which has no hours here.
  if (hasPlaces && process.env.OVERSEER_GOOGLE_PLACES_API_KEY)
    return hasBrowser ? "places, then browser" : "places";
  if (hasBrowser) return hasPlaces ? "browser, not places" : "browser";
  return bound.has("public_web_search") || bound.has("public_web_fetch") ? "web" : undefined;
}

/** The same for work of her own, whose instructions are in English. */
export function hoursGuidance(tools: readonly { name: string }[]) {
  const from = hoursFrom(new Set(tools.map(({ name }) => name)));
  return from ? controlPrompts("en").visitHours(from) : "";
}

/** `Asker` is who asks, and from where, as the callbacks need it. */
export function createDeviceActions<Asker>(options: {
  dispatch: (asker: Asker, action: PhoneAction) => Promise<PhoneResult>;
  handoff?: (
    asker: Asker,
    action: Extract<PhoneAction, { kind: "walk_to" }>,
  ) => Promise<{ status: "queued" | "awaiting_tap" | "unavailable"; message?: string }>;
  /** Leaves a link in their chat, for one who cannot be given it in the reply and still wants it. */
  leaveLink?: (asker: Asker, link: string) => boolean;
  search?: NamedPlaceSearch;
  now?: () => number;
}) {
  const apiKey = process.env.OVERSEER_GOOGLE_PLACES_API_KEY;
  const search = options.search ?? configuredPlaceSearch();
  const now = options.now ?? Date.now;
  const destinations = new Map<
    string,
    { contextId: string; expiresAt: number; place: NearbyPlace }
  >();
  function selectedPlace(contextId: string, placeId: string) {
    const entry = destinations.get(placeId);
    if (entry?.contextId === contextId && entry.expiresAt > now()) return entry.place;
  }

  /** Without a screen the link itself still helps. */
  async function open(
    asker: Asker,
    action: Extract<PhoneAction, { kind: "open_link" | "walk_to" }>,
    url: string,
    signal: AbortSignal,
  ) {
    const result = await options.dispatch(asker, action);
    signal.throwIfAborted();
    if (result.status !== "unavailable") return toolResult(result);
    return options.leaveLink?.(asker, url)
      ? toolResult({ ...result, status: "in_chat", url })
      : toolResult({ ...result, url }, true);
  }

  async function callTool(
    asker: Asker,
    name: string,
    args: Record<string, unknown>,
    signal: AbortSignal,
    contextId: string,
  ) {
    switch (name) {
      case "cancel_after_call_playback": {
        if (Object.keys(args).length) return failure("Cancellation takes no arguments.");
        const result = await options.dispatch(asker, { kind: "cancel_after_call_playback" });
        return toolResult(result, result.status === "unavailable");
      }
      case "find_android_intents": {
        if (
          !shortText(args.app) ||
          (args.query !== undefined && !shortText(args.query)) ||
          Object.keys(args).some((key) => key !== "app" && key !== "query")
        )
          return failure("Supply an app name and an optional search query.");
        const result = await options.dispatch(asker, {
          kind: "find_intents",
          app: args.app.trim(),
          ...(args.query ? { query: args.query.trim() } : {}),
        });
        return toolResult(result, result.status === "unavailable");
      }
      case "run_android_intent": {
        const { mediaType } = args;
        if (args.action !== undefined) {
          const { action, ...rest } = args as Omit<AndroidRequest, "kind">;
          if (["candidateId", "query", "mediaType", "artist"].some((key) => key in args))
            return failure("Supply either a candidateId or an action of Android's.");
          if (rest.file !== undefined && rest.data !== undefined)
            return failure("Supply either data or a file.");
          const result = await options.dispatch(asker, {
            kind: "run_intent",
            action: action.trim(),
            ...rest,
          });
          if (result.message === "Invalid phone action.")
            return failure(
              "Overseer on this phone is from before it could do this. It needs the update. open_link and the actions that find_android_intents finds still work.",
            );
          return toolResult(result, result.status === "unavailable");
        }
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
            "Supply an action of Android's or a discovered candidateId. For typed media, supply its name as query and choose artist, track or playlist. Only a track accepts an additional artist name.",
          );
        const result = await options.dispatch(asker, {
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
        return open(asker, { kind: "open_link", url: url.href }, url.href, signal);
      }
      case "find_nearby_place": {
        if (
          Object.keys(args).some(
            (key) => !["query", "osmTag", "center", "includeHours"].includes(key),
          ) ||
          !shortText(args.query) ||
          (args.osmTag !== undefined &&
            (typeof args.osmTag !== "string" || !osmTagPattern.test(args.osmTag)))
        )
          return failure("Supply a place name or category.");
        signal.throwIfAborted();
        const osmTag = typeof args.osmTag === "string" ? args.osmTag : undefined;
        let center: Coordinates | undefined;
        let withoutLocation: string | undefined;
        if (args.center === undefined) {
          const fix = await options.dispatch(asker, { kind: "location" });
          signal.throwIfAborted();
          if (fix.status === "location" && isCoordinates(fix))
            center = { latitude: fix.latitude, longitude: fix.longitude };
          else withoutLocation = fix.message ?? "Could not obtain their current location.";
        } else if (
          record(args.center) &&
          hasKeys(args.center, ["latitude", "longitude"]) &&
          isCoordinates(args.center)
        )
          center = args.center;
        else return failure("Supply verified latitude and longitude for the search center.");
        const places = await search(
          args.query.trim(),
          center,
          osmTag,
          signal,
          args.includeHours === true,
          !osmTag,
        );
        signal.throwIfAborted();
        const time = now();
        for (const [id, entry] of destinations)
          if (entry.expiresAt <= time) destinations.delete(id);
        const found = places.map((place) => ({
          place,
          straightLineDistanceMeters: center && distanceMeters(center, place),
        }));
        // A name goes by how well it matches, since the one they asked for can be far away.
        if (osmTag)
          found.sort(
            (a, b) => (a.straightLineDistanceMeters ?? 0) - (b.straightLineDistanceMeters ?? 0),
          );
        const candidates = found.map(({ place, straightLineDistanceMeters }) => {
          if (destinations.size >= maxDestinations) {
            const oldest = destinations.keys().next();
            if (!oldest.done) destinations.delete(oldest.value);
          }
          const placeId = crypto.randomUUID();
          destinations.set(placeId, { contextId, expiresAt: time + destinationTtlMs, place });
          return {
            placeId,
            name: place.name,
            address: place.address,
            latitude: place.latitude,
            longitude: place.longitude,
            openingHours: place.openingHours,
            timeZone: place.timeZone,
            localTime: place.localTime,
            openNow: place.openNow,
            straightLineDistanceMeters,
          };
        });
        return toolResult({
          status: "places",
          source: placeSource(),
          checkedAt: new Date(time).toISOString(),
          ...(!apiKey && { attributionUrl: "https://www.openstreetmap.org/copyright" }),
          // OpenStreetMap looks for a category within this distance alone.
          ...(!apiKey && osmTag && center && { radiusMeters: NEARBY_RADIUS_METERS }),
          ...(withoutLocation && {
            withoutLocation: `${withoutLocation} The search went by the query alone, so nothing says that these are near them.`,
          }),
          candidates,
          ...(places.hasMore && { hasMore: MORE_PLACES }),
        });
      }
      case "send_walking_directions_to_phone": {
        if (!hasKeys(args, ["placeId"]) || typeof args.placeId !== "string")
          return failure("Supply the selected placeId from this conversation.");
        const place = selectedPlace(contextId, args.placeId);
        if (!place)
          return failure("That place is unavailable in this session. Search for it again.");
        if (!options.handoff) return failure("Phone handoff is unavailable.");
        const result = await options.handoff(asker, {
          kind: "walk_to",
          latitude: place.latitude,
          longitude: place.longitude,
          label: androidWalkingLabel(place.name),
        });
        return toolResult(result, result.status === "unavailable");
      }
      case "walk_to_place": {
        const { mapsApp, ...destination } = args;
        if (mapsApp !== undefined && mapsApp !== "google" && mapsApp !== "apple")
          return failure("Choose Google Maps or Apple Maps.");
        let action: Extract<PhoneAction, { kind: "walk_to" }>;
        let to: NearbyPlace | undefined;
        if (hasKeys(destination, ["placeId"]) && typeof destination.placeId === "string") {
          to = selectedPlace(contextId, destination.placeId);
          if (!to)
            return failure("That place is unavailable in this session. Search for it again.");
          const { latitude, longitude, name: label } = to;
          action = { kind: "walk_to", latitude, longitude, label };
          // Google formatted addresses identify the storefront. Photon may supply only a street or city.
          if (mapsApp === "apple" && to.googlePlaceId && to.address) action.address = to.address;
          if (mapsApp !== "apple" && to.googlePlaceId) action.googlePlaceId = to.googlePlaceId;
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
        return open(asker, action, mapUrl(to ?? action, "walking"), signal);
      }
      case "open_map": {
        const { placeId, destination, travelMode } = args;
        if ((placeId === undefined) === (destination === undefined))
          return failure("Supply either a placeId or a destination.");
        if (destination !== undefined && !shortText(destination))
          return failure("Supply a destination of up to 200 characters.");
        const to = destination?.trim() ?? selectedPlace(contextId, String(placeId));
        if (!to) return failure("That place is unavailable in this session. Search for it again.");
        const url = mapUrl(to, travelMode as string | undefined);
        return open(asker, { kind: "open_link", url }, url, signal);
      }
      default:
        return failure("Unknown device tool.");
    }
  }

  return async (
    asker: Asker,
    name: string,
    args: unknown,
    signal = new AbortController().signal,
    contextId = "",
  ) => {
    const tool = deviceTools.find((t) => t.name === name);
    if (!tool || !record(args) || !tool.inputSchema.safeParse(args).success)
      return failure("Invalid device action.");
    try {
      signal.throwIfAborted();
      return await callTool(asker, name, args, signal, contextId);
    } catch (error) {
      return failure(
        signal.aborted
          ? "Device action cancelled."
          : error instanceof Error
            ? error.message
            : "Device action failed.",
      );
    }
  };
}
