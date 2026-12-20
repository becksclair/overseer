import { z } from "zod";
import {
  distanceMeters,
  NEARBY_RADIUS_METERS,
  photonPlaceSearch,
  type Coordinates,
  type PlaceSearch,
} from "./phone-places.ts";
import { createHash } from "node:crypto";

export const voicePlaces = {
  name: "nearby_places",
  description:
    "Find real nearby choices on OpenStreetMap for a requested category. Give the relevant OSM tag (e.g. amenity:cafe). Supply area only for a public landmark or locality explicitly named by the caller, including the city. Otherwise use this phone's consented location. Distances are straight-line meters, not travel estimates. Does not verify hours.",
  inputSchema: z.strictObject({
    category: z
      .string()
      .regex(/^[a-z_]+:[a-z0-9_]+$/)
      .max(100),
    area: z.string().trim().min(1).max(240).optional(),
  }),
  validateRawArguments: true,
} as const;

export async function resolveArea(
  area: string,
  signal?: AbortSignal,
): Promise<Coordinates | undefined> {
  const url = new URL("https://photon.komoot.io/api");
  url.searchParams.set("q", area);
  url.searchParams.set("limit", "1");
  const timeout = AbortSignal.timeout(10000);
  const response = await fetch(url, {
    signal: signal ? AbortSignal.any([timeout, signal]) : timeout,
  });
  if (!response.ok) return;
  const feature = z
    .object({
      features: z.array(
        z.object({
          geometry: z.object({
            type: z.literal("Point"),
            coordinates: z.tuple([z.number().min(-180).max(180), z.number().min(-90).max(90)]),
          }),
        }),
      ),
    })
    .parse(await response.json()).features[0];
  if (feature) {
    const [longitude, latitude] = feature.geometry.coordinates;
    return { latitude, longitude };
  }
}

export async function voicePlaceChoices(
  category: string,
  center: Coordinates,
  signal?: AbortSignal,
  search: PlaceSearch = photonPlaceSearch(),
) {
  const places = await search(category, center, category, signal);
  const results = places
    .map((place) => ({
      id:
        "place_" +
        createHash("sha256")
          .update(JSON.stringify([place.name, place.latitude, place.longitude]))
          .digest("hex")
          .slice(0, 20),
      title: place.name,
      address: place.address,
      distanceM: distanceMeters(center, place),
    }))
    .filter((place) => place.distanceM <= NEARBY_RADIUS_METERS)
    .toSorted((a, b) => a.distanceM - b.distanceM);
  return { source: "OpenStreetMap via Photon", observedAt: Date.now(), results };
}
