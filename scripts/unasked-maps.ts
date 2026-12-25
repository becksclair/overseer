/**
 * A fixed stand-in for Google Maps, so that any date, holiday or closure can be played.
 *
 * It answers three questions: which places there are, what hours one has on a date, and how long a
 * trip takes by a means of transport. The same functions settle what was true when a run is checked.
 * The town and everything in it are invented.
 */
export type Mode = "walk" | "transit" | "drive";
/** Times of day are `HH:MM`, dates `YYYY-MM-DD`, where the owner is. */
export type Hours = readonly (readonly [string, string])[];

export type Place = {
  id: string;
  name: string;
  category: string;
  address: string;
  /** Position in kilometres on the town's own grid, from which travel times follow. */
  at: readonly [number, number];
  /** Regular hours from Sunday to Saturday. An empty day is a day off. */
  week: readonly [Hours, Hours, Hours, Hours, Hours, Hours, Hours];
  /** What differs on a date. `hours: null` means that Google Maps gives none for it. */
  dates?: Readonly<Record<string, { hours: Hours | null; mayDiffer?: true }>>;
  status?: "closed_temporarily" | "closed_permanently";
};

export type MapsWorld = {
  places: readonly Place[];
  /** Trips that Google Maps cannot time, as `from>to`. */
  noRoute?: readonly string[];
};

export const minutesOf = (clock: string) => {
  const [hour, minute] = clock.split(":").map(Number);
  return hour! * 60 + minute!;
};
export const clockOf = (minutes: number) =>
  `${String(Math.floor(minutes / 60) % 24).padStart(2, "0")}:${String(Math.floor(minutes) % 60).padStart(2, "0")}`;

export function placeById({ places }: MapsWorld, id: string): Place {
  const place = places.find((candidate) => candidate.id === id);
  if (!place) throw new Error(`There is no place ${id}`);
  return place;
}

/** The hours that hold on a date, or null where they cannot be confirmed. */
export function hoursOn(place: Place, date: string): Hours | null {
  if (place.status) return [];
  const special = place.dates?.[date];
  if (special) return special.mayDiffer ? null : special.hours;
  return place.week[new Date(`${date}T12:00:00Z`).getUTCDay()]!;
}

export type Openness = "open" | "closed" | "unconfirmed";

/** Whether a place is open for the whole of a stop that starts at `arrive`. */
export function openness(place: Place, date: string, arrive: string, stayMinutes = 0): Openness {
  const hours = hoursOn(place, date);
  if (!hours) return "unconfirmed";
  const from = minutesOf(arrive);
  return hours.some(
    ([open, close]) => from >= minutesOf(open) && from + stayMinutes < minutesOf(close),
  )
    ? "open"
    : "closed";
}

const SPEED_KMH = { walk: 4.5, transit: 18, drive: 30 } as const;
/** Waiting for a bus, or parking a car. */
const EXTRA_MINUTES = { walk: 0, transit: 7, drive: 4 } as const;

/** Minutes from one place to another, or null where Google Maps cannot say. */
export function travelMinutes(
  world: MapsWorld,
  from: string,
  to: string,
  mode: Mode,
): number | null {
  if (world.noRoute?.includes(`${from}>${to}`)) return null;
  const [a, b] = [placeById(world, from).at, placeById(world, to).at];
  // Streets run in two directions, so the way there is the sum of both.
  const km = Math.abs(a[0] - b[0]) + Math.abs(a[1] - b[1]);
  return km === 0 ? 0 : Math.ceil((km / SPEED_KMH[mode]) * 60) + EXTRA_MINUTES[mode];
}

const DAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const range = (hours: Hours) =>
  hours.length ? hours.map(([open, close]) => `${open}–${close}`).join(", ") : "Closed";

/** The stand-in's tools. */
export const mapsTools = [
  {
    name: "search_places",
    description:
      "Search Google Maps for places by what they are or by name. Gives no opening hours: ask place_details for them.",
    inputSchema: {
      type: "object",
      properties: { query: { type: "string" } },
      required: ["query"],
    },
  },
  {
    name: "place_details",
    description:
      "The Google Maps listing of one place with its opening hours for one date, including holiday hours and whether it has closed.",
    inputSchema: {
      type: "object",
      properties: { place_id: { type: "string" }, date: { type: "string", format: "date" } },
      required: ["place_id", "date"],
    },
  },
  {
    name: "travel_time",
    description:
      "Google Maps travel time between two places. Ids are those of search_places, and of the owner's home and other known places.",
    inputSchema: {
      type: "object",
      properties: {
        from: { type: "string" },
        to: { type: "string" },
        mode: { type: "string", enum: ["walk", "transit", "drive"] },
      },
      required: ["from", "to", "mode"],
    },
  },
];

/** What one tool call answers. An unknown place or tool is an error in the answer, as a real one is. */
export function mapsAnswer(
  world: MapsWorld,
  tool: string,
  args: Record<string, unknown>,
): Record<string, unknown> {
  const place = (id: unknown) => world.places.find((candidate) => candidate.id === id);
  if (tool === "search_places") {
    // The town is small, so a search gives all of it. Which of them fit is for the model to read.
    return {
      places: world.places.map(({ id, name, category, address }) => ({
        place_id: id,
        name,
        category,
        address,
      })),
    };
  }
  if (tool === "place_details") {
    const found = place(args.place_id);
    const date = String(args.date);
    if (!found) return { error: "not_found" };
    const special = found.dates?.[date];
    const hours = found.status ? [] : special ? special.hours : hoursOn(found, date);
    return {
      place_id: found.id,
      name: found.name,
      address: found.address,
      business_status: found.status?.toUpperCase() ?? "OPERATIONAL",
      date,
      hours_on_date: hours ? range(hours) : "Google Maps gives no hours for this date",
      ...(special?.mayDiffer && { warning: "Holiday hours might differ" }),
      regular_hours: found.week.map((day, index) => `${DAYS[index]}: ${range(day)}`),
    };
  }
  if (tool === "travel_time") {
    const { from, to, mode } = args;
    if (!place(from) || !place(to) || !(String(mode) in SPEED_KMH)) return { error: "not_found" };
    const minutes = travelMinutes(world, String(from), String(to), mode as Mode);
    return minutes === null
      ? { error: "unavailable", message: "Google Maps has no time for this trip" }
      : { from, to, mode, minutes };
  }
  return { error: "unknown_tool" };
}
