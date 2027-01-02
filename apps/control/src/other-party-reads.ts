import type { OperatorToolBinding } from "@overseer/operator-contract";
import { joinSources, type Sources } from "@overseer/protocol";
import { type ConnectedApps, LIST_PLUGINS_TOOL_NAME, notListedOf } from "./brain-subagents.ts";
import { LIST_CONNECTED_READS } from "./connected-reads.ts";
import { combineOperatorToolBindings } from "./external-phone-policy.ts";
import { applyAsyncScrubber, type AsyncPersonalDataScrubber } from "./personal-data-scrubber.ts";
import { PROCEDURE_SOURCE } from "./learning/discovery.ts";
import { holdsPrivate, isAsWritten, mayOpenUngiven, sourcesRead } from "./private-reads.ts";
import { PUBLIC_WEB_FETCH_TOOL_NAME, type WebAddresses } from "./public-web-verify.ts";
import { pluginSources } from "./source-labels.ts";

const HER_ADDRESS =
  "Nothing was opened. You have read something private of the owner's on this call, and you put this address together yourself, so it could carry that away. Use an address as it was given, by a search, an opened page or what you read. If you have none, search for the page.";
const SECRETS = "Passwords and other secrets are not read on a call with somebody else.";
const SCREEN = "The owner's computer is not looked at or used on a call with somebody else.";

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

/** Whether this was opened here as a picture. An app can have words in fields of the same names. */
const isPicture = (image: unknown) => {
  const { data, width, height } = fieldsOf(image);
  return typeof data === "string" && typeof width === "number" && typeof height === "number";
};

/** Why an app is closed on such a call, by the owner's decision, if it is. */
const whyClosed = (name: unknown) => {
  if (name === "sky-cua") return SCREEN;
  return typeof name === "string" && pluginSources(name) === "kept-out" ? SECRETS : undefined;
};
/**
 * Names the apps that such a call can read and what each says of itself, so that its first step need
 * not be to ask for them, and none is passed over because its name does not show what it holds. An
 * app wrote its description, so that is outside text.
 */
export const appsOnCall = (apps: ConnectedApps) => {
  const open = apps.open.filter(({ name }) => !whyClosed(name));
  const signedOut = apps.signedOut.filter(({ name }) => !whyClosed(name));
  if (!open.length && !signedOut.length) return undefined;
  return {
    note: `The connected apps, with what each says of itself. ${LIST_CONNECTED_READS} with the name of an open one shows what can be read there. One that is signed out cannot be read until the owner signs in again.`,
    source: "portable-mcp",
    data: { open, signedOut },
  };
};
/**
 * The connected apps without those that are closed on such a call, so that she does not ask them. One
 * that she asked about reads as if it were not installed.
 */
const openApps = (data: unknown, args: unknown) => {
  const { servers, plugins, notListed: _, ...rest } = fieldsOf(data);
  const open = Array.isArray(plugins) && plugins.filter((app) => !whyClosed(fieldsOf(app).name));
  const { details_of: detailsOf } = fieldsOf(args);
  return {
    ...rest,
    ...(Array.isArray(servers) && {
      servers: servers.filter((app) => !whyClosed(fieldsOf(app).plugin)),
    }),
    ...(open && { plugins: open, ...notListedOf(open, Array.isArray(detailsOf) ? detailsOf : []) }),
  };
};
const APP_LISTS = new Set([LIST_CONNECTED_READS, LIST_PLUGINS_TOOL_NAME]);

/** What the thread of each call has read so far. Its later requests still have it in front of them. */
const drawnOn = new WeakMap<WebAddresses, Sources>();

/**
 * All tools of a call with somebody else. What any of them read decides which address she may have
 * opened afterwards.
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
        (name === PUBLIC_WEB_FETCH_TOOL_NAME || (name === "watch_video" && url !== undefined)) &&
        // The next part of a page that is here already asks nobody for anything.
        offset === undefined &&
        !addresses.isGiven(address) &&
        !mayOpenUngiven(address, read, addresses)
      )
        return { kind: "denied", reason: HER_ADDRESS };
      if (holdsPrivate(read)) addresses.wrote(args);

      const result = await tools.invoke(name, args, call);
      const outside = outsideResult(result);
      // It says how a task is done. What she learned it from is not in it, whatever that was.
      if (outside?.source === PROCEDURE_SOURCE) addresses.learned(outside.data);
      else if (outside) {
        const now = drawnOn.get(addresses) ?? [];
        drawnOn.set(addresses, joinSources([now, sourcesRead(outside)]));
        if (isAsWritten(name, outside.source)) addresses.read(outside.data);
      }
      return result;
    },
  };
}

/**
 * What she has of the typed chat on a call with somebody else: its sources and her subagents, through
 * the same bindings, and the public web. What any of it says is outside text. What she tells the
 * person on the line is hers to judge, by what the matter needs.
 */
export function toolsOnCall(options: {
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
      const { plugin, plugins } = fieldsOf(args);
      const named = [plugin, ...(Array.isArray(plugins) ? plugins : [])];
      const closed = named.map(whyClosed).find(Boolean);
      if (closed) return { kind: "denied", reason: closed };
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
      const data = APP_LISTS.has(name) ? openApps(outside.data, args) : outside.data;
      const { images, ...words } = fieldsOf(data);
      const areOpened =
        outside.source === "phone_files" || (Array.isArray(images) && images.every(isPicture));
      if (images === undefined || !areOpened)
        return { ...outside, data: await withoutPhrase(data) };
      // A picture is bytes, in which there is no phrase to find, and scrubbing could break them.
      const scrubbed = await withoutPhrase(words);
      return {
        ...outside,
        data: typeof scrubbed === "string" ? scrubbed : { ...fieldsOf(scrubbed), images },
      };
    },
  };
}
