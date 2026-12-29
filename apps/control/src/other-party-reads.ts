import type { OperatorToolBinding } from "@overseer/operator-contract";
import { joinSources, type Sources } from "@overseer/protocol";
import { combineOperatorToolBindings } from "./external-phone-policy.ts";
import { applyAsyncScrubber, type AsyncPersonalDataScrubber } from "./personal-data-scrubber.ts";
import { holdsPrivate, mayOpenUngiven, OWNERS_READING, sourcesRead } from "./private-reads.ts";
import { PUBLIC_WEB_FETCH_TOOL_NAME, type WebAddresses } from "./public-web-verify.ts";
import { pluginSources } from "./source-labels.ts";

const HER_ADDRESS =
  "Nothing was opened. You have read something private of the owner's on this call, and you put this address together yourself, so it could carry that away. Use an address as it was given, by a search, an opened page or what you read. If you have none, search for the page.";
const SECRETS = "Passwords and other secrets are not read on a call with somebody else.";

type Fields = Record<string, unknown>;
const fieldsOf = (value: unknown): Fields =>
  value && typeof value === "object" ? (value as Fields) : {};
const outsideResult = (result: unknown) => {
  const fields = fieldsOf(result);
  const { kind, source, data } = fields;
  return kind === "untrusted" && typeof source === "string"
    ? { ...fields, source, data }
    : undefined;
};

/** What the thread of each call has read so far. Its later requests still have it in front of them. */
const drawnOn = new WeakMap<WebAddresses, Sources>();

/**
 * All tools of a call with somebody else. What any of them read decides, as in the typed chat, which
 * address she may have opened afterwards.
 */
export function followAddresses(
  tools: OperatorToolBinding,
  /** What the public web gave on this call. */
  addresses: WebAddresses,
): OperatorToolBinding {
  return {
    get tools() {
      return tools.tools;
    },
    async invoke(name, args, call) {
      const read = drawnOn.get(addresses) ?? [];
      const { url, offset } = fieldsOf(args);
      const address = String(url);
      if (
        name === PUBLIC_WEB_FETCH_TOOL_NAME &&
        // The next part of a page that is here already asks nobody for anything.
        offset === undefined &&
        !addresses.isGiven(address, "") &&
        !mayOpenUngiven(address, read, addresses)
      )
        return { kind: "denied", reason: HER_ADDRESS };
      if (holdsPrivate(read)) addresses.wrote(args);

      const result = await tools.invoke(name, args, call);
      const outside = outsideResult(result);
      if (outside) {
        const now = drawnOn.get(addresses) ?? [];
        drawnOn.set(addresses, joinSources([now, sourcesRead(outside)]));
        if (OWNERS_READING.has(outside.source)) addresses.read(outside.data);
      }
      return result;
    },
  };
}

/**
 * What she can read on a call with somebody else: the sources of the typed chat, through the same
 * bindings, and the public web. Nothing here can write. What a source says is outside text. What she
 * tells the person on the line is hers to judge, by what the matter needs.
 */
export function readsOnCall(options: {
  own: OperatorToolBinding;
  web?: OperatorToolBinding | undefined;
  /** The phrase that opens the owner's line. It never reaches the thread of somebody else's call. */
  scrub?: AsyncPersonalDataScrubber | undefined;
  /** Tools that the call has already. Those keep their names. */
  taken?: ReadonlySet<string>;
}): OperatorToolBinding {
  const { own, web, scrub, taken = new Set() } = options;
  const isWeb = (name: string) => web?.tools.some((tool) => tool.name === name) === true;
  const reads = combineOperatorToolBindings([
    web,
    { ...own, tools: own.tools.filter(({ name }) => !taken.has(name) && !isWeb(name)) },
  ]);
  const withoutPhrase = async (value: unknown) => {
    if (!scrub || value === undefined) return value;
    const text = JSON.stringify(value);
    const scrubbed = await applyAsyncScrubber(text, scrub);
    if (scrubbed === text) return value;
    try {
      return JSON.parse(scrubbed) as unknown;
    } catch {
      return scrubbed;
    }
  };

  return {
    tools: reads.tools,
    async invoke(name, args, call) {
      const { plugin } = fieldsOf(args);
      if (typeof plugin === "string" && pluginSources(plugin) === "kept-out")
        return { kind: "denied", reason: SECRETS };
      let result: unknown;
      try {
        result = await reads.invoke(name, args, call);
      } catch (error) {
        if (call.signal?.aborted) throw error;
        // One source that is down must not end the work for the call.
        const reason = error instanceof Error ? error.message : String(error);
        return withoutPhrase({ kind: "unavailable", reason });
      }

      const outside = outsideResult(result);
      if (!outside) return withoutPhrase(result);
      if (sourcesRead(outside) === "kept-out") return { kind: "denied", reason: SECRETS };
      if (isWeb(name)) return result;
      // A picture is bytes, in which there is no phrase to find, and scrubbing could break them.
      const { images, ...words } = fieldsOf(outside.data);
      if (images === undefined) return { ...outside, data: await withoutPhrase(outside.data) };
      const scrubbed = await withoutPhrase(words);
      return {
        ...outside,
        data: typeof scrubbed === "string" ? scrubbed : { ...fieldsOf(scrubbed), images },
      };
    },
  };
}
