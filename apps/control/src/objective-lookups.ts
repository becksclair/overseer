import type { OperatorToolBinding } from "@overseer/operator-contract";
import type { Browse } from "./objective-browse.ts";
import { objectiveBrowser } from "./objective-browser.ts";
import type { ObjectivePurchases } from "./objective-purchase-store.ts";
import { z } from "zod";
import type { HindsightIntegration } from "./hindsight-capture.ts";
import { recalledSources } from "./hindsight-recall.ts";
import type { ObjectiveToolOffer } from "./objective-authority.ts";
import type { ObjectiveRunner } from "./objective-wakes.ts";
import type { PlaceSearch } from "./phone-places.ts";
import { PUBLIC_WEB_TOOL_NAMES, WebAddresses } from "./public-web-verify.ts";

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
          "Find a business or category near verified coordinates. No device location is available. Request includeHours only when hours matter. Check the exact branch and date. Missing hours prove nothing.",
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

function recall(
  memory: Pick<HindsightIntegration, "bind">,
  id: string,
  signal: AbortSignal,
): OperatorToolBinding {
  const bound = memory.bind({
    scope: { sessionId: id, threadGeneration: 1 },
    trigger: "read-only",
    isCurrent: () => !signal.aborted,
    claimRetain: () => false,
  });
  return {
    tools: bound.tools,
    async invoke(name, args, call) {
      const result = await bound.invoke(name, args, call.toolCallId, call.signal);
      if (result.kind !== "recall") return { kind: "unavailable" };
      return {
        kind: "untrusted",
        source: "hindsight",
        sourceLabels: recalledSources(result.value.results),
        data: { results: result.value.results, ...result.value.page },
      };
    },
  };
}

/** Only these host bindings have been reviewed for unattended use. No device or plugin dispatch. */
export function objectiveLookups(options: {
  web: (addresses: WebAddresses, maxLookups: number) => OperatorToolBinding;
  search?: PlaceSearch;
  browse?: Browse | undefined;
  purchases?: ObjectivePurchases | undefined;
  memory?: Pick<HindsightIntegration, "bind">;
}): ObjectiveRunner["offers"] {
  return (objective, signal) => {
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
    if (options.memory)
      offers.push({
        binding: recall(options.memory, id, signal),
        effectOf: (name) => (name === "memory_recall" ? "read" : undefined),
      });
    if (options.search)
      offers.push({
        binding: places(options.search),
        effectOf: (name) => (name === "find_nearby_place" ? "read" : undefined),
      });
    if (options.browse && options.purchases)
      offers.push(objectiveBrowser(options.browse, options.purchases, objective));
    return offers;
  };
}
