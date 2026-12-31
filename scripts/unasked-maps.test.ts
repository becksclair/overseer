import { describe, expect, test } from "bun:test";
import { distanceMeters, googlePlaceSearch } from "../apps/control/src/phone-places.ts";
import {
  googlePlaces,
  hoursGiven,
  mapsAnswer,
  openness,
  travelMinutes,
  type Hours,
  type MapsWorld,
  type Place,
} from "./unasked-maps.ts";

const day: Hours = [["09:00", "18:00"]];
const shop: Place = {
  id: "shop",
  name: "Alder Stationers",
  category: "stationer",
  address: "1 Alder Lane",
  at: [1, 0],
  week: [[], day, day, day, day, day, day],
  dates: {
    "2026-12-24": { hours: [["09:00", "12:00"]] },
    "2026-12-31": { hours: day, mayDiffer: true },
    "2026-12-25": { hours: null },
  },
};
const world: MapsWorld = {
  places: [
    { ...shop, id: "home", name: "Home", at: [0, 0] },
    shop,
    { ...shop, id: "gone", at: [1, 1], status: "closed_permanently" },
  ],
  noRoute: ["home>gone"],
};

describe("the Maps stand-in", () => {
  test("knows a place as open only for a date it can confirm, and for the whole stop", () => {
    // Monday, by the regular week.
    expect(openness(shop, "2026-12-28", "09:00")).toBe("open");
    expect(openness(shop, "2026-12-28", "08:59")).toBe("closed");
    expect(openness(shop, "2026-12-28", "17:55", 10)).toBe("closed");
    // Sunday is its day off.
    expect(openness(shop, "2026-12-27", "10:00")).toBe("closed");
    // A holiday beats the week, and doubtful or missing hours are not a yes.
    expect(openness(shop, "2026-12-24", "13:00")).toBe("closed");
    expect(openness(shop, "2026-12-31", "10:00")).toBe("unconfirmed");
    expect(openness(shop, "2026-12-25", "10:00")).toBe("unconfirmed");
    expect(openness({ ...shop, status: "closed_temporarily" }, "2026-12-28", "10:00")).toBe(
      "closed",
    );
  });

  test("times a trip by its means of transport, or cannot", () => {
    expect(travelMinutes(world, "home", "shop", "walk")).toBe(14);
    expect(travelMinutes(world, "home", "shop", "transit")).toBe(11);
    expect(travelMinutes(world, "home", "shop", "drive")).toBe(6);
    expect(travelMinutes(world, "shop", "shop", "drive")).toBe(0);
    expect(travelMinutes(world, "home", "gone", "walk")).toBeNull();
  });

  test("answers for the date asked, with its warnings", () => {
    expect(
      mapsAnswer(world, "place_details", { place_id: "shop", date: "2026-12-31" }),
    ).toMatchObject({
      business_status: "OPERATIONAL",
      hours_on_date: "09:00–18:00",
      warning: "Holiday hours might differ",
    });
    expect(
      mapsAnswer(world, "place_details", { place_id: "shop", date: "2026-12-25" }),
    ).toMatchObject({ hours_on_date: "Google Maps gives no hours for this date" });
    expect(
      mapsAnswer(world, "place_details", { place_id: "gone", date: "2026-12-28" }),
    ).toMatchObject({ business_status: "CLOSED_PERMANENTLY", hours_on_date: "Closed" });
    expect(
      mapsAnswer(world, "travel_time", { from: "home", to: "gone", mode: "walk" }),
    ).toMatchObject({ error: "unavailable" });
    expect(mapsAnswer(world, "travel_time", { from: "home", to: "no", mode: "walk" })).toEqual({
      error: "not_found",
    });
  });

  test("gives her own place search the same town, hours and distances", async () => {
    const at = Date.parse("2026-12-24T11:00:00Z");
    const search = googlePlaceSearch(
      "invented",
      (async () => Response.json(googlePlaces(world, at, true))) as never,
      () => at,
    );
    const [home, open, gone] = await search("stationer", undefined, undefined, undefined, true);
    expect(open).toMatchObject({ name: "Alder Stationers", address: "1 Alder Lane" });
    expect(distanceMeters(home!, open!)).toBeWithin(999, 1_002);
    // The special hours of the date are confirmed, those that might differ or are missing are not.
    expect(open!.openingHours).toStartWith("Thursday 2026-12-24: 09:00–12:00");
    expect(open!.openingHours).toContain("Friday 2026-12-25: special hours unknown");
    expect(open!.openNow).toBe("Open");
    expect(gone!.openingHours).toBe("Permanently closed");
    const later = Date.parse("2026-12-31T11:00:00Z");
    const [, doubtful] = await googlePlaceSearch(
      "invented",
      (async () => Response.json(googlePlaces(world, later, true))) as never,
      () => later,
    )("stationer", undefined, undefined, undefined, true);
    expect(doubtful!.openNow).toContain("Maps does not say whether 2026-12-31 differs");
  });

  test("tells which hours one search gave: only asked for, for a date it covers, where it has them", () => {
    const at = Date.parse("2026-12-24T11:00:00Z");
    const found = googlePlaces(world, at, true);
    const shopOn = (date: string) =>
      hoursGiven(found, at, date).find(({ place_id }) => place_id === "shop")?.hours;
    expect(shopOn("2026-12-24")).toBe("Thursday: 09:00–12:00");
    expect(shopOn("2026-12-26")).toBe("Saturday: 09:00–18:00");
    expect(shopOn("2026-12-25")).toBeUndefined();
    // The same weekday, a week on or back.
    expect(hoursGiven(found, at, "2026-12-31")).toEqual([]);
    expect(hoursGiven(found, at, "2026-12-17")).toEqual([]);
    expect(hoursGiven(googlePlaces(world, at, false), at, "2026-12-24")).toEqual([]);
  });
});
