import { outsideSources } from "@overseer/brain-operator";
import type { OperatorToolBinding } from "@overseer/operator-contract";
import { joinSources, type PhoneCallDirection, type Sources } from "@overseer/protocol";
import { combineOperatorToolBindings } from "./external-phone-policy.ts";
import { applyAsyncScrubber, type AsyncPersonalDataScrubber } from "./personal-data-scrubber.ts";
import { PUBLIC_WEB_FETCH_TOOL_NAME, type WebAddresses } from "./public-web-verify.ts";
import { withoutSecrets } from "./secrets-left-out.ts";
import { areOnly, KEPT_BY_OWNER, PUBLIC_KINDS } from "./source-labels.ts";

const HER_ADDRESS =
  "Nothing was opened. You have read something private of the owner's on this call, and you put this address together yourself, so it could carry that away. Use an address as it was given, by a search, an opened page or what you read. If you have none, search for the page.";
const SECRETS = "Passwords and other secrets are not read on a call with somebody else.";

type Fields = Record<string, unknown>;
const fieldsOf = (value: unknown): Fields =>
  value && typeof value === "object" ? (value as Fields) : {};

/** What the thread of each call has read so far. Its later requests still have it in front of them. */
const drawnOn = new WeakMap<WebAddresses, Sources>();

/**
 * What she can read on a call with somebody else: the sources of the typed chat, through the same
 * bindings, and the public web. Nothing here can write. What a source says is outside text. What she
 * tells the person on the line is hers to judge, by what the matter needs.
 */
export function readsOnCall(options: {
  own: OperatorToolBinding;
  web?: OperatorToolBinding | undefined;
  /** What the public web gave on this call. Private details must not leave in an address (ADR 0003). */
  addresses: WebAddresses;
  /** On a call that came in, one-time codes, passwords and keys are marked as left out. */
  callDirection: PhoneCallDirection;
  /** The phrase that opens the owner's line. It never reaches the thread of somebody else's call. */
  scrub?: AsyncPersonalDataScrubber | undefined;
  /** Tools that the call has already. Those keep their names. */
  taken?: ReadonlySet<string>;
}): OperatorToolBinding {
  const { own, web, addresses, callDirection, scrub, taken = new Set() } = options;
  const isWeb = (name: string) => web?.tools.some((tool) => tool.name === name) === true;
  const reads = combineOperatorToolBindings([
    web,
    { ...own, tools: own.tools.filter(({ name }) => !taken.has(name) && !isWeb(name)) },
  ]);
  const read = () => drawnOn.get(addresses) ?? [];
  const mayOpen = (args: unknown) => {
    const { url, offset } = fieldsOf(args);
    if (offset !== undefined || areOnly(read(), PUBLIC_KINDS)) return true;
    const address = String(url);
    return (
      addresses.isGiven(address, "") ||
      addresses.isRead(address) ||
      (areOnly(read(), KEPT_BY_OWNER) && addresses.addsToPage(address, ""))
    );
  };
  const withoutPhrase = async (value: unknown) => {
    if (!scrub || value === undefined) return value;
    const text = JSON.stringify(value);
    const clean = await applyAsyncScrubber(text, scrub);
    if (clean === text) return value;
    try {
      return JSON.parse(clean) as unknown;
    } catch {
      return clean;
    }
  };

  return {
    tools: reads.tools,
    async invoke(name, args, call) {
      if (name === PUBLIC_WEB_FETCH_TOOL_NAME && !mayOpen(args))
        return { kind: "denied", reason: HER_ADDRESS };
      if (!areOnly(read(), PUBLIC_KINDS)) addresses.wrote(args);

      let result: unknown;
      try {
        result = await reads.invoke(name, args, call);
      } catch (error) {
        if (call.signal?.aborted) throw error;
        // One source that is down must not end the work for the call.
        const reason = error instanceof Error ? error.message : String(error);
        return withoutPhrase({ kind: "unavailable", reason });
      }

      const { kind, source, data } = fieldsOf(result);
      if (kind !== "untrusted" || typeof source !== "string") return withoutPhrase(result);
      const sources = outsideSources({ ...fieldsOf(result), source });
      if (sources === "kept-out") return { kind: "denied", reason: SECRETS };
      drawnOn.set(addresses, joinSources([read(), sources]));
      if (isWeb(name)) return result;
      // A server can repeat an address that she gave it. What the daemon read itself is as it stood.
      if (source !== "portable-mcp") addresses.read(data);
      const shown = callDirection === "inbound" ? withoutSecrets(data) : data;
      return { ...fieldsOf(result), data: await withoutPhrase(shown) };
    },
  };
}
