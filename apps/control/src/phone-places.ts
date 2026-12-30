export type Coordinates = { latitude: number; longitude: number };
export type NearbyPlace = Coordinates & {
  name: string;
  address: string;
  googlePlaceId?: string;
  openingHours?: string;
};
export type PlaceSearch = (
  query: string,
  center: Coordinates,
  osmTag?: string,
  signal?: AbortSignal,
  includeHours?: boolean,
) => Promise<NearbyPlace[]>;
/**
 * Finds a place anywhere in the world by what the query names. A center only helps to choose between
 * places of the same name, or says around where to look for a category.
 */
export type NamedPlaceSearch = (
  query: string,
  center: Coordinates | undefined,
  osmTag?: string,
  signal?: AbortSignal,
  includeHours?: boolean,
  isName?: boolean,
) => Promise<NearbyPlace[] & { hasMore?: boolean }>;

export const NEARBY_RADIUS_METERS = 10_000;
const PHOTON_LIMIT = 15;

/** Opening hours raise the Google Text Search billing tier. Request them only when needed. */
export const GOOGLE_HOURS_FIELDS =
  "places.businessStatus,places.regularOpeningHours,places.currentOpeningHours";

export type GooglePlaceHours = {
  businessStatus?: string;
  regularOpeningHours?: { weekdayDescriptions?: string[] };
  /** The next seven days, with holiday and other special hours applied. */
  currentOpeningHours?: {
    weekdayDescriptions?: string[];
    specialDays?: { date?: { year?: number; month?: number; day?: number } }[];
  };
};

const splitWeekday = (description: string): [day: string | undefined, hours: string] => {
  const [, day, hours] = /^(\w+):\s+(.+)$/u.exec(description.trim()) ?? [];
  return day && hours ? [day, hours] : [undefined, description.trim()];
};

/** The whole usual week, led by any closure and the special dates of the next seven days. */
export function googlePlaceHours(place: GooglePlaceHours): string | undefined {
  const parts: string[] = [];
  if (place.businessStatus === "CLOSED_PERMANENTLY") return "Permanently closed";
  if (place.businessStatus === "CLOSED_TEMPORARILY") parts.push("Temporarily closed");
  if (place.businessStatus === "FUTURE_OPENING") parts.push("Not open yet");

  const upcoming = (place.currentOpeningHours?.weekdayDescriptions ?? []).map(splitWeekday);
  const dated = new Set<string>();
  for (const { date } of place.currentOpeningHours?.specialDays ?? []) {
    if (!date?.year || !date.month || !date.day) continue;
    const at = new Date(Date.UTC(date.year, date.month - 1, date.day));
    const weekday = at.toLocaleDateString("en", { weekday: "long", timeZone: "UTC" });
    const hours = upcoming.find(([day]) => day === weekday)?.[1];
    dated.add(weekday);
    parts.push(`${weekday} ${at.toISOString().slice(0, 10)}: ${hours || "special hours unknown"}`);
  }

  const usual = (place.regularOpeningHours?.weekdayDescriptions ?? []).map(splitWeekday);
  // Google can return a different schedule without marking the day as special.
  if (usual.length) {
    for (const [day, hours] of upcoming) {
      if (day && dated.has(day)) continue;
      if (usual.some(([weekday, regular]) => weekday === day && regular === hours)) continue;
      parts.push(`Next seven days, ${day ? `${day}: ` : ""}${hours}`);
    }
  } else if (upcoming.length) parts.push("Next seven days only");

  const week: { from?: string; to?: string; hours: string }[] = [];
  for (const [day, hours] of usual.length ? usual : upcoming) {
    const previous = week.at(-1);
    if (day && previous?.from && previous.hours === hours) previous.to = day;
    else week.push({ from: day, hours });
  }
  for (const { from, to, hours } of week)
    parts.push(from ? `${to ? `${from}–${to}` : from}: ${hours}` : hours);

  return parts.join("; ") || undefined;
}

export function isCoordinates<T extends { latitude?: unknown; longitude?: unknown }>(
  value: T,
): value is T & Coordinates {
  return (
    typeof value.latitude === "number" &&
    Number.isFinite(value.latitude) &&
    Math.abs(value.latitude) <= 90 &&
    typeof value.longitude === "number" &&
    Number.isFinite(value.longitude) &&
    Math.abs(value.longitude) <= 180
  );
}

export function distanceMeters(a: Coordinates, b: Coordinates): number {
  const radians = Math.PI / 180;
  const lat = Math.sin(((b.latitude - a.latitude) * radians) / 2);
  const lon = Math.sin(((b.longitude - a.longitude) * radians) / 2);
  const h = lat * lat + Math.cos(a.latitude * radians) * Math.cos(b.latitude * radians) * lon * lon;
  return Math.round(12_742_000 * Math.asin(Math.sqrt(Math.min(1, h))));
}

function providerSignal(signal?: AbortSignal): AbortSignal {
  const timeout = AbortSignal.timeout(10_000);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

export function googlePlaceSearch(key: string, fetcher: typeof fetch = fetch): NamedPlaceSearch {
  return async (query, center, _osmTag, signal, includeHours, isName) => {
    const response = await fetcher("https://places.googleapis.com/v1/places:searchText", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-goog-api-key": key,
        "x-goog-fieldmask":
          "nextPageToken,places.id,places.displayName,places.formattedAddress,places.location" +
          (includeHours ? `,${GOOGLE_HOURS_FIELDS}` : ""),
      },
      body: JSON.stringify({
        textQuery: query,
        // googlePlaceHours matches the weekday of each special date in English.
        ...(includeHours && { languageCode: "en" }),
        pageSize: 5,
        // By distance, a named place in another town falls behind nearer ones like it.
        ...(!isName && { rankPreference: "DISTANCE" }),
        ...(center && { locationBias: { circle: { center, radius: NEARBY_RADIUS_METERS } } }),
      }),
      signal: providerSignal(signal),
    });
    if (!response.ok) throw new Error(`Places search returned HTTP ${response.status}.`);
    const { places = [], nextPageToken } = (await response.json()) as {
      nextPageToken?: string;
      places?: (GooglePlaceHours & {
        id?: string;
        displayName?: { text?: string };
        formattedAddress?: string;
        location?: Coordinates;
      })[];
    };
    const found = places.flatMap(({ id, displayName, formattedAddress, location, ...hours }) => {
      const openingHours = includeHours && googlePlaceHours(hours);
      return typeof displayName?.text === "string" &&
        displayName.text.trim() &&
        location &&
        isCoordinates(location)
        ? [
            {
              name: displayName.text,
              ...(typeof id === "string" && id ? { googlePlaceId: id } : {}),
              address: formattedAddress ?? "",
              latitude: location.latitude,
              longitude: location.longitude,
              ...(openingHours && { openingHours }),
            },
          ]
        : [];
    });
    return nextPageToken ? Object.assign(found, { hasMore: true }) : found;
  };
}

/** Photon reverse searches a POI category around a center. Forward search goes by the words. */
export function photonPlaceSearch(fetcher: typeof fetch = fetch): NamedPlaceSearch {
  return async (query, center, category, signal, _includeHours, isName) => {
    const tag =
      category ??
      (/^(estancos?|tobacconists?|tobacco shops?)$/i.test(query) ? "shop:tobacco" : undefined);
    const around = tag && center;
    const url = new URL(around ? "/reverse" : "/api", "https://photon.komoot.io");
    if (center) {
      url.searchParams.set("lat", String(center.latitude));
      url.searchParams.set("lon", String(center.longitude));
    }
    url.searchParams.set("limit", String(PHOTON_LIMIT));
    if (tag) url.searchParams.set("osm_tag", tag);
    if (around) url.searchParams.set("radius", String(NEARBY_RADIUS_METERS / 1000));
    else url.searchParams.set("q", query);
    if (center && !around) {
      url.searchParams.set("zoom", "14");
      url.searchParams.set("location_bias_scale", "0.1");
    }
    if (center && !around && !isName) {
      const latSpan = NEARBY_RADIUS_METERS / 111_000;
      const lonSpan = latSpan / Math.cos((center.latitude * Math.PI) / 180);
      const west = center.longitude - lonSpan,
        east = center.longitude + lonSpan;
      // Photon boxes cannot cross the antimeridian. The final radius check still applies there.
      if (west >= -180 && east <= 180) {
        url.searchParams.set(
          "bbox",
          [
            west,
            Math.max(-90, center.latitude - latSpan),
            east,
            Math.min(90, center.latitude + latSpan),
          ].join(","),
        );
      }
    }
    const response = await fetcher(url, { signal: providerSignal(signal) });
    if (!response.ok)
      throw new Error(`OpenStreetMap place search returned HTTP ${response.status}.`);
    const data = (await response.json()) as {
      features: {
        geometry?: { type?: string; coordinates?: number[] };
        properties?: {
          name?: string;
          street?: string;
          housenumber?: string;
          city?: string;
          country?: string;
        };
      }[];
    };
    const found = data.features.flatMap(({ geometry, properties }) => {
      if (geometry?.type !== "Point" || !properties) return [];
      const [longitude, latitude] = geometry.coordinates ?? [];
      const position = { latitude, longitude };
      if (!isCoordinates(position)) return [];
      const address = [
        [properties.street, properties.housenumber].filter(Boolean).join(" "),
        properties.city,
        isName && properties.country,
      ]
        .filter(Boolean)
        .join(", ");
      const name = properties.name?.trim() || (tag && address ? address : "");
      return name ? [{ name, address, ...position }] : [];
    });
    return data.features.length === PHOTON_LIMIT ? Object.assign(found, { hasMore: true }) : found;
  };
}
