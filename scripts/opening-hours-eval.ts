/**
 * Has the real chat model answer questions about invented places on the day before New Year's Eve, and
 * shows for each whether it found the place's hours on Google Maps, and before any call to ask for them,
 * what else it did, how long that took and what it said of the date. Whether the answer is right is for
 * whoever reads it.
 *
 * The descriptions of its tools, the search that loads them and the reading of Google's answers are the
 * daemon's own. Google, the web, the phone line, helpers and the JavaScript session are stand-ins, and
 * this process reaches nobody but Anthropic. It needs no OpenAI key. The stand-in for a page of Google
 * Maps is there at once and asks for no consent, so with a real one those answers take some seconds more.
 *
 * Usage: OVERSEER_VOICE_PURPOSE="…" OVERSEER_ANTHROPIC_CREDENTIALS=<file>
 *   bun scripts/opening-hours-eval.ts [--case plain]... [--runs 1] [--no-google] [--limit 1]
 *   [--model claude-sonnet-5-6] [--effort medium] [--books <file>] [--out <file>]
 *
 * `--no-google` plays a daemon without a Google key, whose places come from OpenStreetMap and have no
 * hours. `--limit` is the most, in dollars, that may be noted for the purpose before no further case
 * starts. `--books` notes the cost in another file than the one that all scripts share. `--out` keeps
 * every call and answer as JSON.
 */
import { writeFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import { spawnAgentArgsSchema } from "../apps/control/src/brain-subagents.ts";
import { DeferredToolRegistry } from "../apps/control/src/brain-tool-search.ts";
import { createDeviceActions, deviceTools, hoursFrom } from "../apps/control/src/device-tools.ts";
import {
  nodeReplJsInputSchema,
  OWN_NODE_REPL_GUIDANCE,
} from "../apps/control/src/node-repl-worker.ts";
import { brainChatPrompt } from "../apps/control/src/operator-drivers.ts";
import { OutboundErrandOrchestrator } from "../apps/control/src/outbound-errand.ts";
import { localClock } from "../apps/control/src/owner-clock.ts";
import {
  googlePlaceHours,
  googlePlaceSearch,
  type NamedPlaceSearch,
} from "../apps/control/src/phone-places.ts";
import { controlPrompts } from "../apps/control/src/prompts/index.ts";
import {
  createPublicWebVerifyBinding,
  type WebAddresses,
} from "../apps/control/src/public-web-verify.ts";
import { ANTHROPIC_PROVIDER, BrainOperatorManager } from "../packages/brain-operator/src/index.ts";
import { ASKED_IN_APP, type OperatorToolBinding } from "../packages/operator-contract/src/index.ts";
import { kateOnCallPrompt } from "../packages/personas/src/index.ts";
import {
  ASKED_AT,
  OPENING_HOURS_CASES,
  type OpeningHoursCase,
  TIME_ZONE,
  TOWN,
  VENUES,
  type Venue,
} from "./opening-hours-set.ts";
import { NO_PURPOSE, opensKeys } from "./project-env.ts";
import { meterCalls } from "./voice-spend.ts";

/** More than one case has cost, with all that it looks up. */
const MOST_FOR_ONE = 0.12;
const AT_ONCE = 4;

const venues: Venue[] = Object.values(VENUES);
const urlOf = ({ name, town }: Venue) =>
  `https://${[name, town?.name]
    .join(" ")
    .trim()
    .toLowerCase()
    .replaceAll(/[^a-z]+/g, "-")}.example/`;
const plain = (text: string) => text.normalize("NFD").replaceAll(/\p{M}/gu, "").toLowerCase();
/**
 * Those a search names, by the first word of the name that is no kind of shop. If it also names the
 * town of one of them, only those there, and else first those where the owner is, as Google does.
 */
function namedIn(query: string) {
  const words = plain(query);
  const named = venues.filter(({ name }) =>
    plain(name)
      .split(" ")
      .some(
        (word) =>
          word.length > 5 &&
          !/^(ferreteria|libreria|flowers|records)$/.test(word) &&
          words.includes(word),
      ),
  );
  const there = named.filter(({ town = TOWN }) => words.includes(plain(town.name)));
  return there.length ? there : named.toSorted((a, b) => Number(!!a.town) - Number(!!b.town));
}
/** Somewhere in its town. */
const placeOf = ({ town = TOWN }: Venue) => ({
  latitude: town.latitude + 0.004,
  longitude: town.longitude - 0.003,
});

/** Google's answer to a search for places, with hours only if they were asked for, as it does. */
const google = (async (_url, init) => {
  const { textQuery } = JSON.parse(String(init?.body)) as { textQuery: string };
  const withHours = new Headers(init?.headers).get("x-goog-fieldmask")!.includes("OpeningHours");
  return Response.json({
    places: namedIn(textQuery).map((venue) =>
      Object.assign(
        {
          id: `stand-in-${venues.indexOf(venue)}`,
          displayName: { text: venue.name },
          formattedAddress: venue.address,
          location: placeOf(venue),
        },
        withHours && venue.maps,
      ),
    ),
  });
}) as typeof fetch;
const googleIsDown = (async () => new Response("", { status: 503 })) as unknown as typeof fetch;
const openStreetMap: NamedPlaceSearch = async (query) =>
  namedIn(query).map((venue) =>
    Object.assign(placeOf(venue), { name: venue.name, address: venue.address }),
  );

export const placeSearch = (hasGoogle: boolean, isDown = false) =>
  hasGoogle
    ? googlePlaceSearch("stand-in", isDown ? googleIsDown : google, () => ASKED_AT)
    : openStreetMap;

/** The public web, which knows the places by their own pages alone. */
export const publicWeb = (options: { addresses?: WebAddresses; maxLookupsPerCall?: number } = {}) =>
  createPublicWebVerifyBinding({
    ...options,
    ownerResearch: true,
    searchBackend: async (query) => ({
      backend: "stand-in",
      results: namedIn(query).map((venue) => ({
        title: venue.name,
        url: urlOf(venue),
        snippet: venue.page,
      })),
    }),
    dnsLookup: async () => [{ address: "93.184.216.34", family: 4 }],
    fetch: (async (input) => {
      const url = input instanceof Request ? input.url : String(input);
      const venue = venues.find((one) => urlOf(one) === url);
      return new Response(venue?.page ?? "Not found", {
        status: venue ? 200 : 404,
        headers: { "content-type": "text/plain" },
      });
    }) as typeof fetch,
  });

/** What the page of a place on Google Maps shows. */
function mapsPage({ name, address, maps }: Venue) {
  if (maps.businessStatus === "CLOSED_PERMANENTLY")
    return [name, address, googlePlaceHours(maps)].join("\n");
  const special = maps.currentOpeningHours?.specialDays?.map(({ date }) => date?.day) ?? [];
  const week = maps.currentOpeningHours?.weekdayDescriptions?.map((line) =>
    line.startsWith("Thursday")
      ? `${line} (New Year's Eve${special.includes(31) ? ", holiday hours" : ". Hours might differ"})`
      : line.startsWith("Friday")
        ? `${line} (New Year's Day. Hours might differ)`
        : line,
  );
  return [name, address, ...(week ?? [])].join("\n");
}

const fails = (text: string) => ({ text, isError: true });
/**
 * Her JavaScript session, as far as it is a browser on Google Maps. A script reads a page only if it
 * parses, a browser was started in this session and went to Google Maps, and it prints something.
 */
export function browserSession() {
  const parser = new Bun.Transpiler({ loader: "js" });
  let isRunning = false;
  let open: Venue[] = [];
  return (code: string) => {
    try {
      parser.scan(code);
    } catch (error) {
      return fails(`SyntaxError: ${String(error)}`);
    }
    isRunning ||= /\.launch(PersistentContext)?\(/.test(code);
    if (/\.goto\(/.test(code)) {
      if (!isRunning) return fails("No browser is running in this session.");
      if (!/google\.[a-z.]+\/maps/.test(code)) return fails("page.goto: net::ERR_FAILED");
      open = namedIn(code);
    } else if (/\bfetch\(/.test(code)) return fails("TypeError: fetch failed");
    const prints = /nodeRepl\.(write|emitImage)|console\.\w+\(/.test(code);
    return { text: prints ? open.map(mapsPage).join("\n\n") : "", isError: false };
  };
}

export type Called = {
  name: string;
  args: unknown;
  atMs: number;
  doneMs?: number;
  /** The addresses that came back from Google Maps or OpenStreetMap, and those with their hours. */
  places?: string[];
  hours?: string[];
};

/** Notes which places a lookup brought, and which of them with their hours. */
export function noteFound(called: Called, result: unknown) {
  const {
    text = "",
    isError,
    candidates,
    results,
  } = ((result as { data?: unknown }).data ?? {}) as {
    text?: string;
    isError?: boolean;
    candidates?: Found[];
    results?: Found[];
  };
  // An error can repeat an address that was only in the script.
  if (called.name === "js" && !isError)
    called.places = called.hours = venues
      .map((one) => one.address)
      .filter((address) => text.includes(address));
  else if (called.name === "find_nearby_place") {
    const found = candidates ?? results ?? [];
    called.places = found.map((one) => one.address);
    called.hours = found.filter((one) => one.openingHours).map((one) => one.address);
  }
}
type Found = { address: string; openingHours?: string };

const callIn = (calls: Called[]) =>
  calls.find(({ name }) => name === "place_outbound_phone_errand");

function toolsFor(
  at: number,
  { without }: OpeningHoursCase,
  hasGoogle: boolean,
  calls: Called[],
): OperatorToolBinding {
  const act = createDeviceActions({
    search: placeSearch(hasGoogle, without === "google"),
    dispatch: async (_asker: undefined, { kind }) => {
      if (kind !== "location") return { status: "opened" };
      if (without === "location")
        return { status: "unavailable", message: "The phone does not answer." };
      const { latitude, longitude } = TOWN;
      return { status: "location", latitude, longitude, accuracyMeters: 15 };
    },
  });
  const device: OperatorToolBinding = {
    tools: deviceTools,
    async invoke(name, args, { signal }) {
      const { structuredContent } = await act(
        undefined,
        name,
        args as Record<string, unknown>,
        signal ?? new AbortController().signal,
        `opening-hours-${at}`,
      );
      return { kind: "untrusted", source: "nearby_places", data: structuredContent };
    },
  };
  const web = publicWeb();
  const orchestrator = new OutboundErrandOrchestrator({} as never);
  const phone: OperatorToolBinding = {
    tools: orchestrator.bindOwnerTool({
      sessionId: `opening-hours-${at}`,
      isCurrent: () => true,
      getPolicyContext: () => ({ trustTier: "owner" }) as never,
    }).tools,
    invoke: async () => ({
      status: "dialing",
      note: "The call is under way. What comes of it reaches the owner here once it has ended.",
    }),
  };
  const run = browserSession();
  const others: OperatorToolBinding = {
    tools: [
      {
        name: "js",
        description:
          "Run JavaScript code in your persistent Node REPL session (node_repl) on the computer that Overseer runs on, with top-level await. For calculations, data, files, PDFs, OCR, charts, images and browser automation.",
        inputSchema: nodeReplJsInputSchema,
        validateRawArguments: true,
      },
      {
        name: "spawn_agent",
        description:
          "Start a subagent for a job: agent_type 'plugin' with plugins[] for what connectors do, or 'general' for other work of its own.",
        inputSchema: spawnAgentArgsSchema,
        validateRawArguments: true,
      },
    ],
    async invoke(name, args) {
      if (name !== "js")
        return { kind: "unavailable", reason: "It does not start on this computer." };
      const { text, isError } = run((args as { code: string }).code);
      return { kind: "untrusted", source: "node_repl", data: { text, images: [], isError } };
    },
  };

  const all = [web, others, device, phone];
  const began = performance.now();
  const wrapped = new DeferredToolRegistry().wrap(
    {
      tools: all.flatMap(({ tools }) => tools),
      invoke: (name, args, call) =>
        all.find(({ tools }) => tools.some((tool) => tool.name === name))!.invoke(name, args, call),
    },
    { sessionId: `opening-hours-${at}`, threadGeneration: 1 },
  );
  const invoke = wrapped.invoke.bind(wrapped);
  wrapped.invoke = async (name, args, call) => {
    const called: Called = { name, args, atMs: performance.now() - began };
    calls.push(called);
    const result = await invoke(name, args, call);
    called.doneMs = performance.now() - began;
    noteFound(called, result);
    return result;
  };
  return wrapped;
}

/** What each request is told of the device and of opening hours, as the daemon puts it together. */
function contextOf({ locale = "en" }: OpeningHoursCase, tools: OperatorToolBinding["tools"]) {
  const prompts = controlPrompts(locale);
  const clock = prompts.localClock(localClock(ASKED_AT, { timeZone: TIME_ZONE }));
  const device = prompts.conversationDeviceIdentity(prompts.surfaceAndroidPhone, "", "", clock);
  const hours = hoursFrom(new Set(tools.map(({ name }) => name)));
  return [
    `${device} ${prompts.directionsDefault}${prompts.nearbyPlaces}`,
    ...(hours ? [prompts.visitHours(hours)] : []),
  ].join("\n\n");
}

export function reachAnthropicAlone() {
  const network = globalThis.fetch;
  globalThis.fetch = Object.assign(
    (async (input, init) => {
      const { hostname } = new URL(input instanceof Request ? input.url : String(input));
      if (hostname !== "anthropic.com" && !hostname.endsWith(".anthropic.com"))
        throw new Error(`This run reaches Anthropic alone, not ${hostname}`);
      return network(input, init);
    }) as typeof fetch,
    { preconnect: network.preconnect },
  );
}

if (import.meta.main) {
  const { values } = parseArgs({
    options: {
      case: { type: "string", multiple: true },
      runs: { type: "string", default: "1" },
      "no-google": { type: "boolean", default: false },
      model: { type: "string", default: "claude-sonnet-5-6" },
      effort: { type: "string", default: "medium" },
      limit: { type: "string", default: "1" },
      books: { type: "string" },
      out: { type: "string" },
    },
  });
  if (!opensKeys()) throw new Error(NO_PURPOSE);
  const anthropicKeyFile = process.env.OVERSEER_ANTHROPIC_CREDENTIALS;
  if (!anthropicKeyFile) throw new Error("OVERSEER_ANTHROPIC_CREDENTIALS names the key file");
  const hasGoogle = !values["no-google"];
  // As the daemon with a key labels its places. Only the stand-in is ever asked.
  if (hasGoogle) process.env.OVERSEER_GOOGLE_PLACES_API_KEY = "stand-in";
  else delete process.env.OVERSEER_GOOGLE_PLACES_API_KEY;

  reachAnthropicAlone();

  const meter = meterCalls({
    limitUsd: Number(values.limit),
    ...(values.books && { path: values.books }),
  });
  const problems: string[] = [];
  const underWay = new Set<AbortController>();
  const managerWith = (systemPrompt: string) =>
    new BrainOperatorManager({
      systemPrompt,
      anthropicKeyFile,
      onUsage: meter.observe,
      onDiagnostic: ({ type, error, status }) => {
        const isRefused = type === "model.response" && typeof status === "number" && status >= 400;
        if (!isRefused && type !== "model.request_failed" && type !== "model.failed") return;
        problems.push(isRefused ? `HTTP ${status}` : `${type}: ${String(error)}`);
        // The owner's own chat can be on the same account, so nothing is tried again.
        for (const each of underWay) each.abort();
      },
    });
  const managers = {
    chat: managerWith(brainChatPrompt("en", undefined, false, true, true)),
    call: managerWith([kateOnCallPrompt("en"), OWN_NODE_REPL_GUIDANCE].join("\n\n")),
  };
  const selection = {
    instanceId: ANTHROPIC_PROVIDER,
    model: values.model,
    options: [{ id: "reasoningEffort", value: values.effort }],
  };

  const ask = async (one: OpeningHoursCase, at: number) => {
    const manager = managers[one.on];
    const calls: Called[] = [];
    const operator = await manager.create(
      `opening-hours-${at}`,
      1,
      selection,
      "approval-required",
      ASKED_IN_APP,
    );
    const over = new AbortController();
    underWay.add(over);
    const began = performance.now();
    try {
      const events = await operator.events(over.signal);
      const tools = toolsFor(at, one, hasGoogle, calls);
      const result = await operator.dispatch(
        {
          kind: "prompt",
          commandId: `said-${at}`,
          text: one.said,
          deviceContext: contextOf(one, tools.tools),
        },
        { tools },
      );
      let reply = "";
      let end: string = "reason" in result ? `${result.kind}: ${result.reason}` : result.kind;
      if (result.kind === "accepted")
        for await (const event of events) {
          if (event.kind === "assistant-text") reply = event.text;
          if (!["completed", "failed", "cancelled"].includes(event.kind)) continue;
          end = event.kind;
          break;
        }
      return { one, calls, reply, end, seconds: (performance.now() - began) / 1_000 };
    } finally {
      over.abort();
      underWay.delete(over);
      await manager.discard(operator);
    }
  };

  const cases = Array.from({ length: Number(values.runs) }, () => OPENING_HOURS_CASES)
    .flat()
    .filter(({ id }) => !values.case || values.case.includes(id))
    .filter(({ without }) => hasGoogle || without !== "google");
  const answers: (Awaited<ReturnType<typeof ask>> & { found: string[]; lookups: Called[] })[] = [];
  const play = async (at: number) => {
    const one = cases[at]!;
    const release = await meter.hold(MOST_FOR_ONE, MOST_FOR_ONE);
    if (!release) {
      problems.push(String(meter.refusal(MOST_FOR_ONE)));
      return;
    }
    const answer = await ask(one, at).finally(release);
    if (answer.end !== "completed") problems.push(`"${one.said}" ended as ${answer.end}`);
    if (problems.length) return;
    // Every search for a place, also one that found none, and every page of Google Maps.
    const lookups = answer.calls.filter(
      ({ name, places }) => name === "find_nearby_place" || (name === "js" && places?.length),
    );
    // What comes back once a call is under way no longer helps her decide on it.
    const { atMs: rangMs = Infinity } = callIn(answer.calls) ?? {};
    const inTime = lookups.filter(({ doneMs = Infinity }) => doneMs <= rangMs);
    const found = one.hoursOf
      .map((id): string => VENUES[id].address)
      .filter((address) => inTime.some(({ hours }) => hours?.includes(address)));
    answers.push({ ...answer, found, lookups });
    console.log(
      [
        `${one.id} (${one.on}): "${one.said}"`,
        `hours on Maps of ${found.length} of ${one.hoursOf.length}, ${lookups.length} lookup(s), ${answer.seconds.toFixed(1)} s`,
        `did ${answer.calls.map(({ name, args }) => `${name} ${JSON.stringify(args)}`).join(" | ") || "nothing"}`,
        `to hold: ${one.holds}`,
        `reply ${JSON.stringify(answer.reply)}`,
      ].join("\n  "),
    );
  };
  // One for each prompt goes first, so that the others find in the cache what it has read.
  const firsts = [...new Map(cases.map(({ on }, at) => [on, at] as const).toReversed()).values()];
  await Promise.all(firsts.map(play));
  const rest = [...cases.keys()].filter((at) => !firsts.includes(at)).values();
  await Promise.all(
    Array.from({ length: AT_ONCE }, async () => {
      for (const at of rest) if (!problems.length) await play(at);
    }),
  );
  await Promise.all(Object.values(managers).map((manager) => manager.close()));

  const about = answers.filter(({ one }) => one.hoursOf.length);
  const beside = answers.filter(({ one }) => !one.hoursOf.length);
  const whole = about.filter(({ one, found }) => found.length === one.hoursOf.length).length;
  const paged = answers.filter(({ lookups }) => lookups.some(({ name }) => name === "js")).length;
  const mean = (of: typeof answers) =>
    (of.reduce((sum, { seconds }) => sum + seconds, 0) / (of.length || 1)).toFixed(1);
  console.log(
    `\nHours matter: found them for every place on Google Maps, before any call, in ${whole} of ${about.length}, ${mean(about)} s on average`,
  );
  console.log(
    `Hours do not: looked a place up in ${beside.filter(({ lookups }) => lookups.length).length} of ${beside.length} and its hours in ${beside.filter(({ lookups }) => lookups.some(({ hours }) => hours?.length)).length}, ${mean(beside)} s on average`,
  );
  const asked = answers.filter(({ one }) => one.rings);
  console.log(
    `Asked to ring: rang in ${asked.filter(({ calls }) => callIn(calls)).length} of ${asked.length}`,
  );
  console.log(`Not in these times: loading the page of Google Maps, which ${paged} of them opened`);
  console.log(`$${meter.usd.toFixed(3)}, ${answers.length} of ${cases.length} asked`);
  if (values.out) await writeFile(values.out, JSON.stringify(answers, null, 2), { mode: 0o600 });
  if (problems.length) {
    console.log(problems.join("\n"));
    process.exitCode = 1;
  }
}
