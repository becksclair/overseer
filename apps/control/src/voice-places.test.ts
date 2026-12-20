import { expect, test } from "bun:test";
import { voicePlaces, voicePlaceChoices } from "./voice-places.ts";
test("voice place lookup uses a category, stable IDs and distances without exposing coordinates", async () => {
  expect(
    voicePlaces.inputSchema.safeParse({ category: "amenity:cafe", latitude: 40 }).success,
  ).toBeFalse();
  const origin = { latitude: 40, longitude: -3 };
  const places = [
    { ...origin, name: "near", address: "Main" },
    { ...origin, name: "far", address: "First", latitude: 41 },
  ];
  const search = async () => places;
  const result = await voicePlaceChoices("amenity:cafe", origin, undefined, search);
  expect(result.results).toEqual([
    { id: expect.stringMatching(/^place_/), title: "near", address: "Main", distanceM: 0 },
  ]);
  expect((await voicePlaceChoices("amenity:cafe", origin, undefined, search)).results).toEqual(
    result.results,
  );
});
