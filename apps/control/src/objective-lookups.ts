import type { OperatorToolBinding } from "@overseer/operator-contract";
import { z } from "zod";
import type { HindsightIntegration } from "./hindsight-capture.ts";
import { recalledSources } from "./hindsight-recall.ts";
import type { ObjectiveToolOffer } from "./objective-authority.ts";
import type { ObjectiveRunner } from "./objective-wakes.ts";
import type { Coordinates, NearbyPlace, PlaceSearch } from "./phone-places.ts";
import {
  isTypedIn,
  PUBLIC_WEB_FETCH_TOOL_NAME,
  PUBLIC_WEB_TOOL_NAMES,
  WebAddresses,
} from "./public-web-verify.ts";

const place = z.strictObject({
  query: z.string().trim().min(1),
  center: z.strictObject({
    latitude: z.number().min(-90).max(90),
    longitude: z.number().min(-180).max(180),
  }),
  osmTag: z.string().optional(),
  includeHours: z.boolean().optional(),
});

function places(
  search: (
    query: string,
    center: Coordinates,
    osmTag?: string,
    signal?: AbortSignal,
    includeHours?: boolean,
  ) => Promise<NearbyPlace[]>,
): OperatorToolBinding {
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
  web: (addresses: WebAddresses) => OperatorToolBinding;
  search?: PlaceSearch;
  memory?: Pick<HindsightIntegration, "bind">;
}): ObjectiveRunner["offers"] {
  return ({ id }, signal, origin) => {
    const addresses = new WebAddresses();
    const web = options.web(addresses);
    const words = origin?.text ?? "";
    const offers: ObjectiveToolOffer[] = [
      {
        binding: {
          tools: web.tools,
          async invoke(name, args, call) {
            // As in the owner's other unattended checks, a private document cannot supply an
            // action link. Continuations read the page already here, with no network request.
            if (name === PUBLIC_WEB_FETCH_TOOL_NAME) {
              const { url, offset } = z
                .object({ url: z.string(), offset: z.number().optional() })
                .parse(args);
              if (!offset && !(addresses.isOffered(url) || isTypedIn(words, url)))
                return {
                  kind: "denied",
                  reason: "Open only an address the owner gave or a public search found.",
                };
            }
            return web.invoke(name, args, call);
          },
        },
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
    return offers;
  };
}
