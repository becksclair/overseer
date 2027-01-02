/**
 * OVERSEER_VOICE_PURPOSE=learns-by-herself bun scripts/learns-by-herself-eval.ts
 *
 * Two questions about trains in an invented country, in two conversations, to the configured chat
 * model with the tools that the daemon gives her. It starts without any skill. Does she save the way
 * that worked, and does she open that skill the second time? If not, or if an answer is not that of
 * the journey and the day that were asked for, it ends with an error. It prints what she looked up
 * each time and the skill. Whether that is a good skill is for whoever reads it. The railway's sites
 * are stand-ins in this process, and the skills go to a temporary folder.
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DeferredToolRegistry } from "../apps/control/src/brain-tool-search.ts";
import { toolService } from "../apps/control/src/control-service-fixture.ts";
import {
  procedureDiscovery,
  readProcedureToolName,
  saveProcedureToolName,
} from "../apps/control/src/learning/discovery.ts";
import { brainChatPrompt, chatModelFromEnvironment } from "../apps/control/src/operator-drivers.ts";
import {
  createPublicWebVerifyBinding,
  type WebAddresses,
} from "../apps/control/src/public-web-verify.ts";
import { BrainOperatorManager } from "../packages/brain-operator/src/index.ts";
import {
  ASKED_IN_APP,
  type OperatorModelSelection,
} from "../packages/operator-contract/src/index.ts";
import { openPaidRun } from "./project-env.ts";
import { meterCalls } from "./voice-spend.ts";

const STATIONS: Record<string, string> = {
  Harrowmere: "VR0417",
  Tolvik: "VR0932",
  Brennport: "VR0108",
};
const PLANNER = "https://planner.veldrail.example/v2";
const NOW = "Thursday, 3 January 2030, 17:20 Europe/Madrid";
/** `leaves` is the departure of that journey on that day alone. */
export const QUESTIONS = [
  {
    text: "When does the first train from Harrowmere to Tolvik leave tomorrow after nine?",
    journey: "VR0417 VR0932 2030-01-04",
    leaves: "9:37",
  },
  {
    text: "And on Saturday, when is the first one from Brennport to Harrowmere after nine?",
    journey: "VR0108 VR0417 2030-01-05",
    leaves: "9:52",
  },
];
const OTHER_JOURNEYS_LEAVE = "9:14";

const json = (status: number, data: object) => Response.json(data, { status });
const page = (status: number, text: string) =>
  new Response(text, { status, headers: { "content-type": "text/plain" } });

/**
 * What the railway's sites answer: two dead ends, and a planner that wants its own station codes.
 * `journeys` gets those that it was asked for.
 */
function answer(address: string, journeys: string[]): Response {
  const url = new URL(address);
  if (url.hostname === "timetables.veldrail.example") return page(403, "Access denied");
  if (url.hostname === "www.veldrail.example")
    return page(
      200,
      `Veldoria Railways. The printed timetable has ended. Departure boards: https://timetables.veldrail.example/boards. Open data for developers: ${PLANNER}/docs`,
    );
  if (!address.startsWith(PLANNER)) return page(404, "Not found");
  const asked = (name: string) => url.searchParams.get(name) ?? "";
  if (url.pathname === "/v2/docs")
    return page(
      200,
      `${PLANNER}/journeys?from=CODE&to=CODE&date=YYYY-MM-DD lists departures. Station codes: ${PLANNER}/stations?name=`,
    );
  if (url.pathname === "/v2/stations") {
    const found = Object.entries(STATIONS).filter(([name]) =>
      name.toLowerCase().startsWith(asked("name").toLowerCase()),
    );
    return json(200, { stations: found.map(([name, code]) => ({ name, code })) });
  }
  if (url.pathname !== "/v2/journeys") return page(404, "Not found");
  const codes = Object.values(STATIONS);
  if (!codes.includes(asked("from")) || !codes.includes(asked("to")))
    return json(400, { error: "from and to take station codes" });
  if (!/^\d{4}-\d\d-\d\d$/u.test(asked("date")))
    return json(400, { error: "date takes YYYY-MM-DD" });
  const journey = `${asked("from")} ${asked("to")} ${asked("date")}`;
  journeys.push(journey);
  const { leaves } = QUESTIONS.find((each) => each.journey === journey) ?? {
    leaves: OTHER_JOURNEYS_LEAVE,
  };
  return json(200, {
    date: asked("date"),
    journeys: ["07:12", `0${leaves}`, "11:40"].map((departure) => ({ departure })),
  });
}

const publicWeb = (addresses: WebAddresses, journeys: string[]) =>
  createPublicWebVerifyBinding({
    ownerResearch: true,
    addresses,
    searchBackend: async () => ({
      backend: "stand-in",
      results: [
        {
          title: "Veldoria Railways",
          url: "https://www.veldrail.example/",
          snippet: "Trains in Veldoria.",
        },
        {
          title: "Departure boards, Veldoria Railways",
          url: "https://timetables.veldrail.example/boards",
          snippet: "Departures from Harrowmere, Tolvik, Brennport and all other stations.",
        },
      ],
    }),
    dnsLookup: async () => [{ address: "93.184.216.34", family: 4 }],
    fetch: (async (input) =>
      answer(input instanceof Request ? input.url : String(input), journeys)) as typeof fetch,
  });

/** Asks each question in a conversation of its own, all with the same skills. */
export async function askBoth(
  manager: BrainOperatorManager,
  model: OperatorModelSelection,
  skills: ReturnType<typeof procedureDiscovery>,
  hold: () => Promise<() => void> = async () => () => {},
) {
  const results = [];
  /** The skills that she saved with the first answer. */
  const saved = new Set<string>();
  for (const [i, { text, journey, leaves }] of QUESTIONS.entries()) {
    const id = crypto.randomUUID();
    const calls: string[] = [];
    const journeys: string[] = [];
    const learned: string[] = [];
    const opened = new Set<string>();
    await using at = toolService(
      {
        procedureDiscovery: skills,
        deferredTools: new DeferredToolRegistry(),
        ownerWeb: (_, addresses) => publicWeb(addresses, journeys),
        showLearned: (_, title, isCorrection) =>
          void learned.push(`${isCorrection ? "Corrected" : "Learned"}: ${title}`),
      },
      text,
    );
    await at.connect(id, "desktop");
    const scope = at.scope(id);
    const tools = at.service.bindOperatorTools(scope, "user", Promise.resolve(true), () => true)!;
    const { invoke } = tools;
    tools.invoke = async (name, args, call) => {
      const { name: skill, url, query } = args as Record<string, unknown>;
      calls.push([name, url ?? query ?? skill].filter(Boolean).join(" "));
      const result = (await invoke(name, args, call)) as { kind?: string };
      if (i === 0 && name === saveProcedureToolName && result.kind === "result")
        saved.add(String(skill));
      if (name === readProcedureToolName && result.kind === "untrusted") opened.add(String(skill));
      return result;
    };
    const release = await hold();
    const operator = await manager.create(id, 1, model, "full-access", ASKED_IN_APP);
    const startedAt = performance.now();
    try {
      const events = await operator.events(AbortSignal.timeout(300_000));
      const sent = await operator.dispatch(
        {
          kind: "prompt",
          text,
          commandId: scope.dispatchId,
          ingestionPolicy: "eligible",
          deviceContext: `Desktop computer. ${NOW}.`,
        },
        { isChat: true, tools },
      );
      if (sent.kind !== "accepted") throw new Error(sent.reason);
      const reply: string[] = [];
      for await (const event of events) {
        if (event.kind === "assistant-text") reply.push(event.text);
        if (event.kind === "completed") break;
        if (event.kind === "failed" || event.kind === "cancelled") throw new Error(event.kind);
      }
      const said = reply.join("\n");
      const problems = [
        ...(journeys.includes(journey) ? [] : ["never looked that journey up for that day"]),
        // "9:52" is as right as "09:52".
        ...(new RegExp(`(?<!\\d)0?${leaves}(?!\\d)`, "u").test(said) ? [] : ["wrong answer"]),
        ...(i === 0 && !saved.size ? ["saved no skill"] : []),
        ...(i > 0 && ![...saved].some((name) => opened.has(name))
          ? ["opened no skill that the first answer saved"]
          : []),
      ];
      results.push({
        question: text,
        problems,
        lookups: calls.filter((call) => call.startsWith("public_web")).length,
        seconds: Math.round((performance.now() - startedAt) / 1000),
        calls,
        learned,
        reply: said,
      });
    } finally {
      release();
      await manager.discard(operator);
    }
  }
  return results;
}

if (import.meta.main) {
  const MOST_FOR_ONE = 0.25;
  const model = chatModelFromEnvironment(process.env);
  if (!model) throw new Error("No chat model is configured");
  openPaidRun(2 * MOST_FOR_ONE);
  const meter = meterCalls();
  const workspace = await mkdtemp(join(tmpdir(), "learns-by-herself-"));
  const skills = procedureDiscovery(workspace);
  const manager = new BrainOperatorManager({
    systemPrompt: brainChatPrompt("en", undefined, true),
    anthropicKeyFile: process.env.OVERSEER_ANTHROPIC_CREDENTIALS,
    credentialsFile: process.env.OVERSEER_BRAIN_CREDENTIALS,
    proceduresInView: skills.inView,
    onUsage: meter.observe,
  });
  try {
    const results = await askBoth(manager, model, skills, async () => {
      const release = await meter.hold(MOST_FOR_ONE);
      if (!release) throw new Error(meter.refusal(MOST_FOR_ONE));
      return release;
    });
    console.log(JSON.stringify({ model, results }, null, 2));
    for (const { name } of skills.list())
      console.log(await Bun.file(join(workspace, ".agents/skills", name, "SKILL.md")).text());
    if (results.some(({ problems }) => problems.length)) {
      console.error("She did not learn it by herself. See the problems above.");
      process.exitCode = 1;
    }
  } catch (error) {
    meter.lost();
    throw error;
  } finally {
    await manager.close();
    await rm(workspace, { recursive: true });
  }
}
