const KEY = "overseer.desktop.addresses";
type Part = { sessionId: string };
type Page = { leg: Part; events: readonly Part[] };
/** Which Overseer was at an address, with some parts of its conversation. */
type Known = Record<string, { overseer: string; legs: string[] }>;

const legsOf = ({ leg, events }: Page) =>
  Array.from(new Set([leg.sessionId, ...events.map(({ sessionId }) => sessionId)]));

/**
 * Tells one Overseer from another, for what this computer keeps for each. The address alone would
 * not do, because an Overseer can get a new one, and neither would the control token.
 */
export function createKnownOverseers(storage: Pick<Storage, "getItem" | "setItem">) {
  function read(): Known {
    try {
      return JSON.parse(storage.getItem(KEY) ?? "{}") as Known;
    } catch {
      return {};
    }
  }
  return {
    /** The ID of the Overseer at this address. Undefined if only its conversation can tell. */
    at(address: string): string | undefined {
      const known = read();
      return known[address]?.overseer ?? (Object.keys(known).length ? undefined : address);
    },
    /** Notes what is at this address, and returns its ID. No two conversations share a part. */
    recognise(address: string, page: Page): string {
      const known = read();
      const legs = legsOf(page);
      const overseer =
        known[address]?.overseer ??
        Object.values(known).find((other) => other.legs.some((leg) => legs.includes(leg)))
          ?.overseer ??
        address;
      try {
        storage.setItem(KEY, JSON.stringify({ ...known, [address]: { overseer, legs } }));
      } catch (error) {
        // The storage is full. The conversation tells again after the next start.
        console.error("The address could not be noted", error);
      }
      return overseer;
    },
  };
}
