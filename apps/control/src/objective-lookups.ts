import type { OperatorToolBinding } from "@overseer/operator-contract";
import { OBJECTIVE_MESSAGE_TOOLS, type ObjectiveMessages } from "./objective-messages.ts";
import { paCalendarCreateEventToolName } from "./phone-calendar-tools.ts";
import type { ObjectiveGrants } from "./objective-grants.ts";
import { goalCalendar, removeAppointment } from "./objective-calendar.ts";
import type { Browse } from "./objective-browse.ts";
import type { SavedLogins } from "./saved-logins.ts";
import { BOOKING_RESULT, type ObjectiveBookings } from "./objective-bookings.ts";
import { GOAL_CALL, WITHDRAW_GOAL_CALL } from "./phone-errand-goal.ts";
import type { OutboundErrandOrchestrator } from "./outbound-errand.ts";
import { objectiveBrowser, OBJECTIVE_BROWSER_TOOLS } from "./objective-browser.ts";
import type { ObjectivePurchases } from "./objective-purchase-store.ts";
import { z } from "zod";
import { isObjectiveOpen, type Objective, type ObjectiveOrigin } from "@overseer/protocol";
import type { Ledger } from "./ledger.ts";
import { isHeld } from "./objective-changes.ts";
import { workerLaneToolNames, type createCodingWorkerLane } from "./worker-lane.ts";
import type { ObjectiveToolOffer } from "./objective-authority.ts";
import {
  MORE_PLACES,
  type NamedPlaceSearch,
  PLACE_HOURS_HELP,
  placeSource,
} from "./phone-places.ts";
import { PUBLIC_WEB_TOOL_NAMES } from "./public-web-verify.ts";
import { OWNERS_THINGS } from "./owners-things.ts";
import { nodeReplToolNames, type NodeReplSessions } from "./node-repl-worker.ts";

export const OBJECTIVE_LOOKUPS = 24;

const place = z.strictObject({
  query: z.string().trim().min(1),
  center: z
    .strictObject({
      latitude: z.number().min(-90).max(90),
      longitude: z.number().min(-180).max(180),
    })
    .optional(),
  osmTag: z.string().optional(),
  includeHours: z.boolean().optional(),
});

export function places(search: NamedPlaceSearch): OperatorToolBinding {
  return {
    tools: [
      {
        name: "find_nearby_place",
        description:
          "Find a business by its name, or places of a category, anywhere in the world. Put the town or country in the query, or give the verified coordinates of a center for what is near it. Include an osmTag such as amenity:pharmacy for a category, and none for a business name. Request hours only when they matter, for the exact branch and date. Missing hours prove nothing. " +
          PLACE_HOURS_HELP,
        inputSchema: place,
        validateRawArguments: true,
      },
    ],
    async invoke(_name, args, { signal }) {
      const { query, center, osmTag, includeHours } = place.parse(args);
      const results = await search(query, center, osmTag, signal, includeHours, !osmTag);
      return {
        kind: "untrusted",
        source: "nearby_places",
        data: {
          source: placeSource(),
          results: [...results],
          ...(results.hasMore && { hasMore: MORE_PLACES }),
          checkedAt: new Date().toISOString(),
        },
      };
    },
  };
}

// A portable reader may share a name with a built-in lookup or one of the run's own tools.
const reserved = new Set<string>([
  ...PUBLIC_WEB_TOOL_NAMES,
  ...workerLaneToolNames,
  BOOKING_RESULT,
  GOAL_CALL,
  WITHDRAW_GOAL_CALL,
  ...OBJECTIVE_BROWSER_TOOLS,
  ...OBJECTIVE_MESSAGE_TOOLS,
  paCalendarCreateEventToolName,
  removeAppointment,
  ...OWNERS_THINGS,
  "find_nearby_place",
  ...nodeReplToolNames,
  "open_evidence",
  "open_kept_out",
  "finish_check",
  "write_to_owner",
]);

/** An owner's goal keeps the coding tools of the conversation that started it. */
export function goalCoding(
  ledger: Ledger,
  workers: Pick<ReturnType<typeof createCodingWorkerLane>, "bind">,
  isOwner: (sessionId: string) => boolean,
) {
  return (
    goal: Pick<Objective, "id" | "revision" | "origin">,
    signal: AbortSignal,
  ): ObjectiveToolOffer | undefined => {
    if (!goal.origin) return;
    const { sessionId, id: taskId } = goal.origin;
    const generation =
      ledger.operatorGeneration(sessionId, "chat") ?? ledger.operatorGeneration(sessionId);
    if (generation?.driver !== "brain") return;
    const { threadGeneration } = generation;
    const current = () => {
      if (
        signal.aborted ||
        !isOwner(sessionId) ||
        !ledger.isCurrentGeneration(sessionId, threadGeneration)
      )
        return false;
      const live = ledger.objectives.readable(goal.id);
      return (
        !!live &&
        !isHeld(live) &&
        isObjectiveOpen(live) &&
        ledger.objectives.ownerRevision(goal.id) <= goal.revision
      );
    };
    if (!current()) return;
    const binding = workers.bind(
      {
        sessionId,
        threadGeneration,
        taskId,
        dispatchId: goal.id,
        startedFrom: "goal",
        goalId: goal.id,
      },
      current,
    );
    if (binding)
      return { binding, grant: { id: goal.id, allows: current }, effectOf: () => "grant" };
  };
}

/**
 * What a run has. The shared owner binding admits only reads, including at the connected app
 * boundary.
 */
export function objectiveLookups(options: {
  web: (maxLookups: number) => OperatorToolBinding;
  search?: NamedPlaceSearch;
  /** Gives the run a JavaScript session under its ID. Who runs it closes the session afterwards. */
  nodeRepl?: NodeReplSessions;
  browse?: Browse | undefined;
  savedLogins?: (() => SavedLogins | undefined) | undefined;
  coding?: ReturnType<typeof goalCoding> | undefined;
  bookings?: ObjectiveBookings;
  phone?: () => OutboundErrandOrchestrator | undefined;
  purchases?: ObjectivePurchases | undefined;
  messages?: ObjectiveMessages | undefined;
  grants?: ObjectiveGrants;
  timeZone?: () => string | undefined;
  calendar?: (id: string, current: () => boolean) => OperatorToolBinding | undefined;
  reads?: (id: string, signal: AbortSignal) => OperatorToolBinding;
  /** What she keeps right of the owner's, as in their chat: calendar, reminders and phone. */
  ownersThings?: (
    goal: Pick<Objective, "origin">,
    signal: AbortSignal,
  ) => OperatorToolBinding | undefined;
}) {
  return (
    objective: Pick<Objective, "id" | "limits" | "revision" | "origin"> | Pick<Objective, "id">,
    signal: AbortSignal,
    origin?: ObjectiveOrigin | null,
    onSeen?: (current: Objective) => void,
  ) => {
    const { id } = objective;
    const web = options.web(OBJECTIVE_LOOKUPS);
    const offers: ObjectiveToolOffer[] = [
      {
        binding: web,
        effectOf: (name) =>
          PUBLIC_WEB_TOOL_NAMES.some((tool) => tool === name) ? "read" : undefined,
      },
    ];
    if ("origin" in objective && origin) {
      const offer = options.coding?.(objective, signal);
      if (offer) offers.push(offer);
    }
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
          options.savedLogins,
        ),
      );
    if ("limits" in objective && options.messages) offers.push(options.messages.offer(objective));
    if ("limits" in objective && objective.limits.some((limit) => limit.grant)) {
      const current = () => !signal.aborted && !!options.grants?.permission(objective);
      const calendar = current() && options.calendar?.(id, current);
      if (calendar && options.grants)
        offers.push(goalCalendar(id, calendar, current, options.timeZone?.(), options.grants));
    }
    const things = "limits" in objective && options.ownersThings?.(objective, signal);
    if (things)
      offers.push({
        binding: things,
        effectOf: (name) => (OWNERS_THINGS.has(name) ? "owners-own" : undefined),
      });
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
