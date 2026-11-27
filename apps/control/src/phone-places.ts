export type Coordinates = { latitude: number; longitude: number };
export type NearbyPlace = Coordinates & { name: string; address: string; googlePlaceId?: string };
export type PlaceSearch = (
  query: string,
  center: Coordinates,
  osmTag?: string,
  signal?: AbortSignal,
) => Promise<NearbyPlace[]>;

export const NEARBY_RADIUS_METERS = 10_000;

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

export function googlePlaceSearch(key: string, fetcher: typeof fetch = fetch): PlaceSearch {
  return async (query, center, _osmTag, signal) => {
    const response = await fetcher("https://places.googleapis.com/v1/places:searchText", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-goog-api-key": key,
        "x-goog-fieldmask": "places.id,places.displayName,places.formattedAddress,places.location",
      },
      body: JSON.stringify({
        textQuery: query,
        pageSize: 5,
        rankPreference: "DISTANCE",
        locationBias: { circle: { center, radius: NEARBY_RADIUS_METERS } },
      }),
      signal: providerSignal(signal),
    });
    if (!response.ok) throw new Error(`Places search returned HTTP ${response.status}.`);
    const { places = [] } = (await response.json()) as {
      places?: {
        id?: string;
        displayName?: { text?: string };
        formattedAddress?: string;
        location?: Coordinates;
      }[];
    };
    return places.flatMap(({ id, displayName, formattedAddress, location }) =>
      typeof displayName?.text === "string" &&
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
            },
          ]
        : [],
    );
  };
}

/** Photon reverse searches a POI category; forward search finds a specific business by name. */
export function photonPlaceSearch(fetcher: typeof fetch = fetch): PlaceSearch {
  return async (query, center, category, signal) => {
    const tag =
      category ??
      (/^(estancos?|tobacconists?|tobacco shops?)$/i.test(query) ? "shop:tobacco" : undefined);
    const url = new URL(tag ? "/reverse" : "/api", "https://photon.komoot.io");
    url.searchParams.set("lat", String(center.latitude));
    url.searchParams.set("lon", String(center.longitude));
    url.searchParams.set("limit", "15");
    if (tag) {
      url.searchParams.set("osm_tag", tag);
      url.searchParams.set("radius", String(NEARBY_RADIUS_METERS / 1000));
    } else {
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
      url.searchParams.set("q", query);
      url.searchParams.set("zoom", "14");
      url.searchParams.set("location_bias_scale", "0.1");
    }
    const response = await fetcher(url, { signal: providerSignal(signal) });
    if (!response.ok)
      throw new Error(`OpenStreetMap place search returned HTTP ${response.status}.`);
    const data = (await response.json()) as {
      features: {
        geometry?: { type?: string; coordinates?: number[] };
        properties?: { name?: string; street?: string; housenumber?: string; city?: string };
      }[];
    };
    return data.features.flatMap(({ geometry, properties }) => {
      if (geometry?.type !== "Point" || !properties) return [];
      const [longitude, latitude] = geometry.coordinates ?? [];
      const position = { latitude, longitude };
      if (!isCoordinates(position)) return [];
      const address = [
        [properties.street, properties.housenumber].filter(Boolean).join(" "),
        properties.city,
      ]
        .filter(Boolean)
        .join(", ");
      const name = properties.name?.trim() || (tag && address ? address : "");
      return name ? [{ name, address, ...position }] : [];
    });
  };
}
