/**
 * OVERSEER_VOICE_PURPOSE=learns-by-herself bun scripts/learns-by-herself-eval.ts
 *
 * Two questions about trains in an invented country, in two conversations, to the configured chat
 * model. It starts without any skill. Does she save the way that worked, and does she find, open and
 * follow it the second time? It prints what she looked up each time and the skill. Whether that is a
 * good skill is for whoever reads it. The railway's sites are stand-ins in this process, and the
 * skills go to a temporary folder.
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { combineOperatorToolBindings } from "../apps/control/src/external-phone-policy.ts";
import { procedureDiscovery } from "../apps/control/src/learning/discovery.ts";
import { procedureWriting } from "../apps/control/src/learning/save-procedure.ts";
import { brainChatPrompt, chatModelFromEnvironment } from "../apps/control/src/operator-drivers.ts";
import { followAddresses } from "../apps/control/src/other-party-reads.ts";
import {
  createPublicWebVerifyBinding,
  WebAddresses,
} from "../apps/control/src/public-web-verify.ts";
import { BrainOperatorManager } from "../packages/brain-operator/src/index.ts";
import {
  ASKED_IN_APP,
  type OperatorModelSelection,
  type OperatorToolBinding,
} from "../packages/operator-contract/src/index.ts";
import { openPaidRun } from "./project-env.ts";
import { meterCalls } from "./voice-spend.ts";

const STATIONS: Record<string, string> = {
  Harrowmere: "VR0417",
  Tolvik: "VR0932",
  Brennport: "VR0108",
};
const PLANNER = "https://planner.veldrail.example/v2";
/** `leaves` is in the answer and on no other page. */
export const QUESTIONS = [
  {
    text: "When does the first train from Harrowmere to Tolvik leave tomorrow after nine?",
    leaves: "09:37",
  },
  {
    text: "And on Saturday, when is the first one from Brennport to Harrowmere after nine?",
    leaves: "09:52",
  },
];
const JOURNEYS: Record<string, string> = { "VR0417 VR0932": "09:37", "VR0108 VR0417": "09:52" };

const json = (status: number, data: object) => Response.json(data, { status });
const page = (status: number, text: string) =>
  new Response(text, { status, headers: { "content-type": "text/plain" } });

/** What the railway's sites answer: two dead ends, and a planner that wants its own station codes. */
function answer(address: string): Response {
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
  const leaves = JOURNEYS[`${asked("from")} ${asked("to")}`];
  const journeys = leaves ? ["07:12", leaves, "11:40"].map((departure) => ({ departure })) : [];
  return json(200, { date: asked("date"), journeys });
}

const publicWeb = (addresses: WebAddresses) =>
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
      answer(input instanceof Request ? input.url : String(input))) as typeof fetch,
  });

/** Asks each question in a conversation of its own, all with the same skills. */
export async function askBoth(
  manager: BrainOperatorManager,
  model: OperatorModelSelection,
  skills: ReturnType<typeof procedureDiscovery>,
  hold: () => Promise<() => void> = async () => () => {},
) {
  const results = [];
  for (const { text, leaves } of QUESTIONS) {
    const id = crypto.randomUUID();
    const calls: string[] = [];
    const learned: string[] = [];
    const known = new Map<string, string>();
    const addresses = new WebAddresses();
    const own = followAddresses(
      combineOperatorToolBindings([
        skills.bind(() => true, known),
        procedureWriting(skills.workspace).bind({
          isCurrent: () => true,
          isWithheld: () => false,
          known,
          onSaved: (title, isCorrection) =>
            void learned.push(`${isCorrection ? "Corrected" : "Learned"}: ${title}`),
        }),
        publicWeb(addresses),
      ]),
      addresses,
    );
    const tools: OperatorToolBinding = {
      tools: own.tools,
      async invoke(name, args, call) {
        const { name: skill, url, query } = args as Record<string, unknown>;
        calls.push([name, url ?? query ?? skill].filter(Boolean).join(" "));
        return own.invoke(name, args, call);
      },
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
          commandId: id,
          ingestionPolicy: "eligible",
          deviceContext: "Desktop computer. Thursday, 3 January 2030, 17:20 Europe/Madrid.",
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
      results.push({
        question: text,
        isRight: reply.join("\n").includes(leaves),
        lookups: calls.filter((call) => call.startsWith("public_web")).length,
        seconds: Math.round((performance.now() - startedAt) / 1000),
        calls,
        learned,
        reply: reply.join("\n"),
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
  } catch (error) {
    meter.lost();
    throw error;
  } finally {
    await manager.close();
    await rm(workspace, { recursive: true });
  }
}
