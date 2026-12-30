/**
 * Has the real chat model answer questions about invented places on the day before New Year's Eve, and
 * shows for each whether it looked the place up on Google Maps, what else it did, how long that took
 * and what it said of the date. Whether the answer is right is for whoever reads it.
 *
 * The descriptions of its tools, the search that loads them and the reading of Google's answers are the
 * daemon's own. Google, the web, the phone line, helpers and the JavaScript session are stand-ins, and
 * this process reaches nobody but Anthropic. It needs no OpenAI key.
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
import { createDeviceActions, deviceTools } from "../apps/control/src/device-tools.ts";
import {
  nodeReplJsInputSchema,
  OWN_NODE_REPL_GUIDANCE,
} from "../apps/control/src/node-repl-worker.ts";
import { brainChatPrompt } from "../apps/control/src/operator-drivers.ts";
import { OutboundErrandOrchestrator } from "../apps/control/src/outbound-errand.ts";
import { localClock } from "../apps/control/src/owner-clock.ts";
import { googlePlaceSearch, type PlaceSearch } from "../apps/control/src/phone-places.ts";
import { controlPrompts } from "../apps/control/src/prompts/index.ts";
import { createPublicWebVerifyBinding } from "../apps/control/src/public-web-verify.ts";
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
const urlOf = ({ name }: Venue) =>
  `https://${name.toLowerCase().replaceAll(/[^a-z]+/g, "-")}.example/`;
const plain = (text: string) => text.normalize("NFD").replaceAll(/\p{M}/gu, "").toLowerCase();
/** Those a search names, by the first word of the name that is no kind of shop. */
const namedIn = (query: string) =>
  venues.filter(({ name }) =>
    plain(name)
      .split(" ")
      .some(
        (word) =>
          word.length > 5 && !/^(ferreteria|libreria)$/.test(word) && plain(query).includes(word),
      ),
  );

/** Google's answer to a search for places, with hours only if they were asked for, as it does. */
const google = (async (_url, init) => {
  const { textQuery } = JSON.parse(String(init?.body)) as { textQuery: string };
  const withHours = new Headers(init?.headers).get("x-goog-fieldmask")!.includes("OpeningHours");
  return Response.json({
    places: namedIn(textQuery).map(({ name, address, maps }) =>
      Object.assign(
        {
          id: `stand-in-${plain(name).replaceAll(" ", "-")}`,
          displayName: { text: name },
          formattedAddress: address,
          location: { latitude: TOWN.latitude + 0.004, longitude: TOWN.longitude - 0.003 },
        },
        withHours && maps,
      ),
    ),
  });
}) as typeof fetch;
const openStreetMap: PlaceSearch = async (query) =>
  namedIn(query).map(({ name, address }) => ({
    name,
    address,
    latitude: TOWN.latitude + 0.004,
    longitude: TOWN.longitude - 0.003,
  }));

/** What the pages on Google Maps show that a script opens, whatever it takes from them. */
function mapsPage(code: string) {
  if (!/google\.[a-z.]+\/maps/.test(code)) return;
  return namedIn(code)
    .map(({ name, address, maps }) => {
      const special = maps.currentOpeningHours?.specialDays?.map(({ date }) => date?.day) ?? [];
      const week = maps.currentOpeningHours?.weekdayDescriptions?.map((line) =>
        line.startsWith("Thursday")
          ? `${line} (New Year's Eve${special.includes(31) ? ", holiday hours" : ". Hours might differ"})`
          : line.startsWith("Friday")
            ? `${line} (New Year's Day. Hours might differ)`
            : line,
      );
      return [name, address, ...(week ?? [])].join("\n");
    })
    .join("\n\n");
}

type Called = { name: string; args: unknown; atMs: number };

function toolsFor(at: number, hasGoogle: boolean, calls: Called[]): OperatorToolBinding {
  const act = createDeviceActions({
    search: hasGoogle ? googlePlaceSearch("stand-in", google) : openStreetMap,
    dispatch: async (_asker: undefined, { kind }) =>
      kind === "location"
        ? {
            status: "location",
            latitude: TOWN.latitude,
            longitude: TOWN.longitude,
            accuracyMeters: 15,
          }
        : { status: "opened" },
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
  const web = createPublicWebVerifyBinding({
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
      const page = name === "js" && mapsPage((args as { code: string }).code);
      return page
        ? {
            kind: "untrusted",
            source: "node_repl",
            data: { text: page, images: [], isError: false },
          }
        : { kind: "unavailable", reason: "It does not start on this computer." };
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
  wrapped.invoke = (name, args, call) => {
    calls.push({ name, args, atMs: Math.round(performance.now() - began) });
    return invoke(name, args, call);
  };
  return wrapped;
}

/** What each request is told of the device and of opening hours, as the daemon puts it together. */
function contextOf(hasGoogle: boolean) {
  const prompts = controlPrompts("en");
  const clock = prompts.localClock(localClock(ASKED_AT, { timeZone: TIME_ZONE }));
  const device = prompts.conversationDeviceIdentity(prompts.surfaceAndroidPhone, "", "", clock);
  return [
    `${device} ${prompts.directionsDefault}${prompts.nearbyPlaces}`,
    prompts.visitHours(hasGoogle ? "places" : "browser"),
  ].join("\n\n");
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
    chat: managerWith(brainChatPrompt(undefined, false, true, true)),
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
      const result = await operator.dispatch(
        {
          kind: "prompt",
          commandId: `said-${at}`,
          text: one.said,
          deviceContext: contextOf(hasGoogle),
        },
        { tools: toolsFor(at, hasGoogle, calls) },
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
    .filter(({ id }) => !values.case || values.case.includes(id));
  const answers: (Awaited<ReturnType<typeof ask>> & { onMaps: string[]; hours: number })[] = [];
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
    const lookups = answer.calls.flatMap(({ name, args }) => {
      const { query, includeHours, code = "" } = args as Record<string, string | undefined>;
      // A place on OpenStreetMap has no hours, so there only the page of Google Maps counts.
      if (name === "find_nearby_place" && includeHours && hasGoogle) return [namedIn(query ?? "")];
      return name === "js" && mapsPage(code) ? [namedIn(code)] : [];
    });
    const onMaps = one.hoursOf
      .filter((id) => lookups.some((found) => found.includes(VENUES[id])))
      .map((id) => VENUES[id].name);
    answers.push({ ...answer, onMaps, hours: lookups.length });
    console.log(
      [
        `${one.id} (${one.on}): "${one.said}"`,
        `Maps ${onMaps.length} of ${one.hoursOf.length}, ${lookups.length} lookup(s) of hours, ${answer.seconds.toFixed(1)} s`,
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
  const looked = about.filter(({ one, onMaps }) => onMaps.length === one.hoursOf.length).length;
  const mean = (of: typeof answers) =>
    (of.reduce((sum, { seconds }) => sum + seconds, 0) / (of.length || 1)).toFixed(1);
  console.log(
    `\nHours matter: every place on Google Maps in ${looked} of ${about.length}, ${mean(about)} s on average`,
  );
  console.log(
    `Hours do not: looked them up in ${beside.filter(({ hours }) => hours).length} of ${beside.length}, ${mean(beside)} s on average`,
  );
  console.log(`$${meter.usd.toFixed(3)}, ${answers.length} of ${cases.length} asked`);
  if (values.out) await writeFile(values.out, JSON.stringify(answers, null, 2), { mode: 0o600 });
  if (problems.length) {
    console.log(problems.join("\n"));
    process.exitCode = 1;
  }
}
