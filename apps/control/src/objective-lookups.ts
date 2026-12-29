import type { OperatorToolBinding } from "@overseer/operator-contract";
import { OBJECTIVE_MESSAGE_TOOLS, type ObjectiveMessages } from "./objective-messages.ts";
import { paCalendarCreateEventToolName } from "./phone-calendar-tools.ts";
import type { ObjectiveGrants } from "./objective-grants.ts";
import { goalCalendar, removeAppointment } from "./objective-calendar.ts";
import type { Browse } from "./objective-browse.ts";
import { BOOKING_RESULT, type ObjectiveBookings } from "./objective-bookings.ts";
import { GOAL_CALL } from "./phone-errand-goal.ts";
import type { OutboundErrandOrchestrator } from "./outbound-errand.ts";
import { objectiveBrowser, OBJECTIVE_BROWSER_TOOLS } from "./objective-browser.ts";
import type { ObjectivePurchases } from "./objective-purchase-store.ts";
import { z } from "zod";
import type { Objective, ObjectiveOrigin } from "@overseer/protocol";
import type { ObjectiveToolOffer } from "./objective-authority.ts";
import type { PlaceSearch } from "./phone-places.ts";
import { PUBLIC_WEB_TOOL_NAMES, WebAddresses } from "./public-web-verify.ts";
import { nodeReplToolNames, type NodeReplSessions } from "./node-repl-worker.ts";

export const OBJECTIVE_LOOKUPS = 24;

const place = z.strictObject({
  query: z.string().trim().min(1),
  center: z.strictObject({
    latitude: z.number().min(-90).max(90),
    longitude: z.number().min(-180).max(180),
  }),
  osmTag: z.string().optional(),
  includeHours: z.boolean().optional(),
});

function places(search: PlaceSearch): OperatorToolBinding {
  return {
    tools: [
      {
        name: "find_nearby_place",
        description:
          "Find a business or category near verified coordinates. Request includeHours only when hours matter. Check the exact branch and date. Missing hours prove nothing.",
        inputSchema: place,
        validateRawArguments: true,
      },
    ],
    async invoke(_name, args, { signal }) {
      const { query, center, osmTag, includeHours } = place.parse(args);
      const results = await search(query, center, osmTag, signal, includeHours);
      return {
        kind: "untrusted",
        source: "nearby_places",
        data: { results, checkedAt: new Date().toISOString() },
      };
    },
  };
}

// A portable reader may share a name with a built-in lookup or one of the run's own tools.
const reserved = new Set<string>([
  ...PUBLIC_WEB_TOOL_NAMES,
  BOOKING_RESULT,
  GOAL_CALL,
  ...OBJECTIVE_BROWSER_TOOLS,
  ...OBJECTIVE_MESSAGE_TOOLS,
  paCalendarCreateEventToolName,
  removeAppointment,
  "find_nearby_place",
  ...nodeReplToolNames,
  "open_evidence",
  "open_kept_out",
  "finish_check",
  "write_to_owner",
]);

/**
 * What a run has. The shared owner binding admits only reads, including at the connected app
 * boundary.
 */
export function objectiveLookups(options: {
  web: (addresses: WebAddresses, maxLookups: number) => OperatorToolBinding;
  search?: PlaceSearch;
  /** Gives the run a JavaScript session under its ID. Who runs it closes the session afterwards. */
  nodeRepl?: NodeReplSessions;
  browse?: Browse | undefined;
  bookings?: ObjectiveBookings;
  phone?: () => OutboundErrandOrchestrator | undefined;
  purchases?: ObjectivePurchases | undefined;
  messages?: ObjectiveMessages | undefined;
  grants?: ObjectiveGrants;
  timeZone?: () => string | undefined;
  calendar?: (id: string, current: () => boolean) => OperatorToolBinding | undefined;
  reads?: (id: string, signal: AbortSignal) => OperatorToolBinding;
}) {
  return (
    objective: Pick<Objective, "id" | "limits" | "revision"> | Pick<Objective, "id">,
    signal: AbortSignal,
    _origin?: ObjectiveOrigin | null,
    onSeen?: (current: Objective) => void,
  ) => {
    const { id } = objective;
    const addresses = new WebAddresses();
    const web = options.web(addresses, OBJECTIVE_LOOKUPS);
    const offers: ObjectiveToolOffer[] = [
      {
        binding: web,
        effectOf: (name) =>
          PUBLIC_WEB_TOOL_NAMES.some((tool) => tool === name) ? "read" : undefined,
      },
    ];
    if (options.search)
      offers.push({
        binding: places(options.search),
        effectOf: (name) => (name === "find_nearby_place" ? "read" : undefined),
      });
    const session = options.nodeRepl?.bind({ sessionId: id, isCurrent: () => !signal.aborted });
    if (session) offers.push({ binding: session, effectOf: () => "own-session" });
    if ("limits" in objective && options.bookings) {
      offers.push(options.bookings.offer(objective));
      const call = options.phone?.()?.goalOffer(objective, signal);
      if (call) offers.push(call);
    }
    if ("limits" in objective && options.browse && options.purchases)
      offers.push(
        objectiveBrowser(
          options.browse,
          options.purchases,
          objective,
          undefined,
          onSeen,
          options.bookings,
        ),
      );
    if ("limits" in objective && options.messages) offers.push(options.messages.offer(objective));
    if ("limits" in objective && objective.limits.some((limit) => limit.grant)) {
      const current = () => !signal.aborted && !!options.grants?.permission(objective);
      const calendar = current() && options.calendar?.(id, current);
      if (calendar && options.grants)
        offers.push(goalCalendar(id, calendar, current, options.timeZone?.(), options.grants));
    }
    if (options.reads) {
      const binding = options.reads(id, signal);
      offers.push({
        binding,
        effectOf: (name) => (reserved.has(name) ? undefined : "read"),
      });
    }
    return offers;
  };
}
