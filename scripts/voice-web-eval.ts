import { join } from "node:path";
import { parseArgs } from "node:util";
import { FIREWORKS_BRAIN_MODEL } from "../packages/operator-contract/src/index.ts";
import { placeCall } from "./voice-selftest.ts";

const scenes = {
  "es-menu": ["marta", "es-ES", "elena-madrid", "web-menu-marta.md"],
  "en-price": ["sky", "en", "willow", "web-price-kate.md"],
} as const;
type Scene = keyof typeof scenes;
type Event = {
  type: string;
  task?: string;
  model?: string;
  role?: string;
  text?: string;
  name?: string;
  args?: { query?: string; url?: string };
  result?: {
    source?: string;
    data?: { backend?: string; results?: unknown[]; text?: string; url?: string };
    reason?: string;
  };
};
const fold = (text = "") =>
  text.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase().replace(/\s+/gu, " ").trim();
const venue = /\b(?:l[ao]s gomez|pobla|farnals)\b/u;
const dishNames = [
  "bravas",
  "croquetas",
  "berenjenas",
  "bunuelos",
  "bacalao",
  "paella",
  "arroz al horno",
  "arroz del senyoret",
  "tellinas",
  "puchero",
  "tempura",
  "albondigas",
  "chuleton",
  "fideua",
  "calamares",
  "ensaladilla",
  "clochinas",
];

function spokenNumber(value: number): string {
  const small =
    "zero one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen".split(
      " ",
    );
  if (value < 20) return small[value]!;
  if (value >= 100) return String(value);
  const tens = "zero ten twenty thirty forty fifty sixty seventy eighty ninety".split(" ");
  return tens[Math.floor(value / 10)] + (value % 10 ? " " + small[value % 10] : "");
}

function hasPrice(text: string, whole: string, cents: string) {
  const units = `(?:${whole}|${spokenNumber(Number(whole))})`;
  const fraction = `(?:${cents}|${spokenNumber(Number(cents))})`;
  const price = new RegExp(`\\b${units}(?:[.,]| (?:euros? (?:and )?)?)${fraction}\\b`, "u");
  const sentences = text.replaceAll("-", " ").split(/[.!?]\s+/u);
  return sentences.some((sentence) => {
    const found = price.exec(sentence);
    if (!found) return false;
    const prefix = sentence.slice(0, found.index).trim().replace(/€$/u, "").trim();
    return (
      /^(?:(?:they(?:’|')re|it(?:’|')s|that(?:’|')s|they are|it is|listed at))?$/u.test(prefix) ||
      /\bbravas\b(?:\s+(?:are|is|cost|costs|listed|priced|at|for|come|in|to|on|the|menu|official|winter|go))*[\s,:—]*$/u.test(
        prefix,
      ) ||
      /^\s*(?:euros?\s+)?for (?:the )?(?:patatas )?bravas\b/u.test(
        sentence.slice(found.index + found[0].length),
      )
    );
  });
}

export function scoreConversation(scene: Scene, events: Event[]) {
  if (events.some((e) => e.type === "live.error")) return "Live rejected a session update";
  const spanish = scene === "es-menu";
  const request = events.findIndex(
    (e) =>
      e.type === "turn" &&
      e.role === "user" &&
      (spanish ? /\b(?:carta|menu)\b/u : /\bbravas\b/u).test(fold(e.text)),
  );
  const before = events
    .slice(0, request)
    .filter((e) => e.type === "turn" && e.role === "user")
    .map((e) => fold(e.text))
    .join(" ");
  if (
    request < 1 ||
    !/l[ao]s gomez/u.test(before) ||
    !/pobla|farnals/u.test(before) ||
    venue.test(fold(events[request]?.text))
  )
    return "Need a separate venue mention followed by a request without the name";
  const after = events.slice(request + 1);
  const search = after.find(
    (e) =>
      e.name === "public_web_search" &&
      e.result?.source === "public_web" &&
      /l[ao]s gomez/u.test(fold(e.args?.query)) &&
      /pobla|farnals/u.test(fold(e.args?.query)) &&
      e.result.data?.results?.length &&
      ["brave", "openai"].includes(e.result.data.backend ?? ""),
  );
  if (
    !search?.task ||
    !after.some((e) => e.task === search.task && e.model === FIREWORKS_BRAIN_MODEL)
  )
    return "Missing successful venue search by Fireworks Brain";
  let foundMenu = false;
  for (const [i, e] of after.entries()) {
    if (i <= after.indexOf(search)) continue;
    const data = e.result?.data;
    if (
      e.task !== search.task ||
      e.name !== "public_web_fetch" ||
      e.result?.source !== "public_web" ||
      !/^https:\/\/(?:www\.)?(?:grupogomez\.es|losgomeztaberna\.com)\//u.test(data?.url ?? "") ||
      !data?.text
    )
      continue;
    const menu = fold(data.text);
    const answer = after
      .slice(i + 1)
      .filter((t) => t.type === "turn" && t.role === "assistant")
      .map((t) => fold(t.text))
      .join(" ");
    if (!/\d+[.,]\d{2}\s*€/u.test(menu)) continue;
    foundMenu = true;
    if (spanish) {
      if (/\b(?:el|la) mas (?:pedid[oa]|vendid[oa]|popular)\b/u.test(answer))
        return "Unsupported bestseller claim";
      if (
        /\b(?:yo me mojaria|para picar|pediria|yo iria|recomiendo|probaria|pedid|empezaria|para compartir|me iria|os diria|arrancaria|para empezar|me quedo|iria a por|pide)\b/u.test(
          answer,
        ) &&
        dishNames.some((dish) => menu.includes(dish) && answer.includes(dish))
      )
        return;
    } else {
      const match = /patatas bravas\s*(\d+)[.,](\d\d)\s*€/u.exec(menu);
      if (match && hasPrice(answer, match[1]!, match[2]!)) return;
    }
  }
  return !foundMenu
    ? "Missing official menu fetch"
    : "Spoken answer not supported by the fetched menu";
}

if (import.meta.main) {
  const { values } = parseArgs({
    options: {
      scene: { type: "string" },
      report: { type: "string" },
      "no-build": { type: "boolean" },
    },
  });
  const scene = values.scene;
  if (scene !== "es-menu" && scene !== "en-price")
    throw new Error("Choose --scene es-menu or --scene en-price");
  const [persona, lang, voice, brief] = scenes[scene];
  process.env.OVERSEER_OPERATOR_DRIVER = "brain";
  process.env.OVERSEER_BRAIN_MODEL = FIREWORKS_BRAIN_MODEL;
  process.env.OVERSEER_BACKGROUND_CHECKS = "0";
  const report: Record<string, unknown> = values.report
    ? await Bun.file(values.report).json()
    : (
        await placeCall(
          [
            "--with-brain",
            "--no-live-context",
            "--persona",
            persona,
            "--partner-lang",
            lang,
            "--partner-voice",
            voice,
            "--partner-s",
            "100",
            "--partner",
            join(import.meta.dir, "../.agents/skills/verify-overseer-voice/scenes", brief),
            ...(values["no-build"] ? ["--no-build"] : []),
          ],
          undefined,
          undefined,
          { isolatedHome: true, webEvidence: true },
        )
      ).report;
  const events = (report.webEvidence ?? []) as Event[];
  for (const e of events) {
    if (e.role) console.log(e.role, e.text);
    if (e.name)
      console.log(
        e.name,
        e.args,
        e.result?.data?.backend ?? "",
        e.result?.reason ?? e.result?.data?.url ?? e.result?.data?.results?.length,
      );
  }
  const failure = report.error || scoreConversation(scene, events);
  console.log(scene, failure || "PASS", report.recording);
  if (failure) process.exitCode = 1;
}
