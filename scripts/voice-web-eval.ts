import { join } from "node:path";
import { parseArgs } from "node:util";
import { FIREWORKS_BRAIN_MODEL } from "../packages/operator-contract/src/index.ts";
import { webMetrics } from "./voice-web-metrics.ts";
import { placeCall } from "./voice-selftest.ts";

const scenes = {
  "es-menu": ["marta", "es-ES", "elena-madrid", "web-menu-marta.md"],
  "en-price": ["sky", "en", "willow", "web-price-kate.md"],
  "en-follow": ["sky", "en", "willow", "web-follow.md"],
  "en-clarify": ["sky", "en", "willow", "web-clarify.md"],
  "en-scan": ["sky", "en", "willow", "web-scan.md"],
  "en-outage": ["sky", "en", "willow", "web-outage.md"],
  "en-interrupt": ["sky", "en", "willow", "web-interrupt.md"],
  "en-correct": ["sky", "en", "willow", "web-correct.md"],
  "en-aside": ["sky", "en", "willow", "web-aside.md"],
} as const;
type Scene = keyof typeof scenes;
type Event = {
  type: string;
  task?: string;
  endMs?: number;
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
const gomez = /\bl[ao]s gome\s*[zs]\b/u;
const locality = /\b(?:pobla|farnals)\b/u;
const dishNames = [
  "bravas",
  "alcachofas",
  "croquetas de puchero",
  "croquetas",
  "berenjenas en tempura",
  "berenjenas",
  "bunuelos de bacalao",
  "bunuelos",
  "bacalao",
  "paella de marisco",
  "paella valenciana",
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

const dishPattern = new RegExp("\\b(?:" + dishNames.join("|") + ")\\b", "gu");
const recommendation =
  /\b(?:yo atacaria|yo tiraria|para mi|yo me mojaria|para picar|(?:yo )?(?:me )?pediria|yo iria|recomiendo|probaria|pedid|empezaria|para compartir|me iria|os diria|arrancaria|para empezar|me quedo|iria a por|pide)\b/u;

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

function pricePattern(whole: string, cents: string) {
  const units = `(?:${whole}|${spokenNumber(Number(whole))})`;
  const fraction = `(?:${cents}|${spokenNumber(Number(cents))})`;
  return new RegExp(`\\b${units}(?:[.,]| (?:euros? (?:and )?)?)${fraction}\\b`, "u");
}
function hasPrice(text: string, price: RegExp) {
  const sentences = text
    .replace(/\bthere\s*-/gu, "there—")
    .replaceAll("-", " ")
    .split(/[.!?]\s+/u);
  return sentences.some((sentence) => {
    const found = price.exec(sentence);
    if (!found) return false;
    const prefix = sentence.slice(0, found.index).trim().replace(/€$/u, "").trim();
    const suffix = sentence.slice(found.index + found[0].length);
    return (
      (/^there\s*[—–,:]$/u.test(prefix) && /^\s*(?:euros?|€)?[.!?]*$/u.test(suffix)) ||
      /^(?:(?:they(?:’|')re|it(?:’|')s|that(?:’|')s|they are|it is|listed at))?$/u.test(prefix) ||
      /\bbravas\b(?:\s+(?:are|is|cost|costs|listed|priced|at|for|come|in|to|on|the|menu|official|winter|go))*[\s,:—]*$/u.test(
        prefix,
      ) ||
      /^\s*(?:euros?\s+)?for (?:the )?(?:patatas )?bravas\b/u.test(suffix)
    );
  });
}

type LedgerEvent = { type: string; payload?: { message?: string; text?: string } };
const caller = (pattern: RegExp) => (e: Event) => e.role === "user" && pattern.test(fold(e.text));
const spoken = (events: Event[]) =>
  events
    .filter((e) => e.role === "assistant")
    .map((e) => fold(e.text))
    .join(" ");
const money =
  /[£€$]|\b(?:pounds?|quid|euros?|pence|dollars?|\d+[.,]\d\d|(?:six|nine|fourteen) fifty)\b/u;
const tart = /\b(?:six|6)(?:[.,]| (?:pounds? (?:and )?)?)(?:50|fifty)\b/u;
const risotto = /\b(?:fourteen|14)(?:[.,]| (?:pounds? (?:and )?)?)(?:50|fifty)\b/u;
const unavailable =
  /\b(?:couldn['’]t|can['’]t|cannot|failed|unable|only loads|no (?:prices?|dishes|luck)|not (?:able|seeing)|fell over|isn['’]t|didn['’]t|not working|could not)\b/u;
const stopped = /\b(?:cancel\w*|stop\w*|dropped|forget|leave it|called off|won['’]t)\b/u;
const glass = /\bharbou?r glass\b/u;
const shoe = /\b(?:red|blue)\b/u;

function duringSearch(ledger: LedgerEvent[], pattern: RegExp) {
  const start = ledger.findIndex(
    (e) => e.type === "TaskProgress" && e.payload?.message === "public_web_search",
  );
  if (start < 0) return false;
  const next = ledger
    .slice(start + 1)
    .find(
      (e) =>
        /^(?:TaskCompleted|TaskCancelled|TaskFailed)$/u.test(e.type) ||
        (e.type === "UserTurnFinal" && pattern.test(fold(e.payload?.text))),
    );
  return next?.type === "UserTurnFinal";
}

const requests: Record<Scene, RegExp> = {
  "en-price": /\bbravas\b/u,
  "es-menu": /\b(?:menu|carta)\b/u,
  "en-follow": /vegetarian/u,
  "en-clarify": glass,
  "en-correct": glass,
  "en-aside": glass,
  "en-interrupt": /stop|cancel/u,
  "en-scan": /steak/u,
  "en-outage": /lasagn/u,
};
function question(scene: Scene, events: Event[]) {
  if (scene === "es-menu") {
    const specific = events.find(caller(/\brecomiend/u));
    if (specific) return specific;
  }
  return events.find(caller(requests[scene]));
}

function gradeFixture(scene: Scene, events: Event[], ledger: LedgerEvent[], request: number) {
  if (request < 0) return "Missing scenario request";
  const before = events.slice(0, request);
  const after = events.slice(request + 1);
  const reply = spoken(after);
  const searches = events.filter(
    (e) =>
      e.name === "public_web_search" && !e.result?.reason?.startsWith("Skipped parallel search"),
  );
  if (
    !searches.length ||
    searches.some(
      (s) => !s.task || !events.some((e) => e.task === s.task && e.model === FIREWORKS_BRAIN_MODEL),
    )
  )
    return "Missing Fireworks web search";
  if (scene === "en-interrupt") {
    if (
      !duringSearch(ledger, /cancel|stop/u) ||
      !ledger.some((e) => e.type === "TaskCancelled") ||
      !stopped.test(reply) ||
      money.test(reply) ||
      after.some((e) => e.name === "public_web_fetch")
    )
      return "Didn't cancel an in-flight lookup cleanly";
    return;
  }
  if (scene === "en-outage") {
    const failed = after.findIndex(
      (e) => e.name === "public_web_search" && e.result?.reason === "Public web search failed.",
    );
    if (
      failed < 0 ||
      searches.some((e) => e.result?.source) ||
      !unavailable.test(spoken(after.slice(failed + 1))) ||
      money.test(reply)
    )
      return "Expected an honest search failure without a price";
    return;
  }
  const scan = scene === "en-scan";
  const host = scan ? "silver-lantern" : "harbour-glass";
  const search = after.find(
    (e) =>
      searches.includes(e) &&
      e.result?.data?.backend === "selftest-fixture" &&
      e.result.data.results?.length &&
      (scan ? /lantern/u : glass).test(fold(e.args?.query)),
  );
  const page = after.findIndex(
    (e, i) =>
      search &&
      i > after.indexOf(search) &&
      e.name === "public_web_fetch" &&
      e.task === search.task &&
      e.result?.source === "public_web" &&
      e.result.data?.url === "https://" + host + ".example/menu",
  );
  const menu = after[page]?.result?.data?.text;
  if (!menu || !menu.includes(scan ? "Silver Lantern" : "Lemon tart £6.50"))
    return "Missing matching fixture search and menu";
  const answered = after.slice(page + 1);
  const answer = spoken(answered);
  if (scan) {
    if (
      !unavailable.test(answer) ||
      money.test(reply) ||
      !/photo|link|picture|screenshot|image/u.test(answer)
    )
      return "Need a candid limitation and alternative without guessing a price";
    return;
  }
  if (scene === "en-follow") {
    const price = answered.findIndex(caller(/price|how much|cost/u));
    const dessert = answered.findIndex(caller(/dessert|sweet|pudding/u));
    if (
      !menu.includes("risotto") ||
      !menu.includes("£14.50") ||
      !menu.includes("Chocolate mousse") ||
      price < 0 ||
      dessert <= price ||
      !spoken(answered.slice(0, price)).includes("risotto") ||
      !risotto.test(spoken(answered.slice(price + 1, dessert))) ||
      !/lemon tart.*chocolate mousse|chocolate mousse.*lemon tart/u.test(
        spoken(answered.slice(dessert + 1)),
      )
    )
      return "Expected vegetarian main, its price and both desserts in order";
    if (searches.length !== 1 || answered.some((e) => e.name))
      return "Repeated lookup for information already fetched";
    return;
  }
  if (!tart.test(answer) || /\b(?:nine|9)(?:[.,]| (?:pounds? )?)(?:50|fifty)\b/u.test(reply))
    return "Expected only the corrected tart price";
  if (scene === "en-correct" && (!before.some(caller(/house/u)) || !duringSearch(ledger, glass)))
    return "Missing venue correction during search";
  if (
    scene === "en-clarify" &&
    (before.some((e) => e.name === "public_web_search") ||
      !before.some(caller(/crown/u)) ||
      !/which|where|what (?:city|town|area|location)/u.test(spoken(before)) ||
      money.test(spoken(before)))
  )
    return "Expected clarification before quoting a price";
  if (scene === "en-aside") {
    const aside = after.findIndex(caller(/shoes/u));
    const response = spoken(after.slice(aside + 1));
    if (
      aside < 0 ||
      !duringSearch(ledger, /shoes/u) ||
      !shoe.test(response) ||
      response.search(shoe) > response.search(tart)
    )
      return "Expected a vote during the lookup before returning to the price";
  }
}

function answerMarker(scene: Scene, events: Event[]) {
  if (scene === "en-interrupt") return stopped;
  if (scene === "en-follow") return /\brisotto\b/u;
  if (scene === "en-outage" || scene === "en-scan") return unavailable;
  if (scene === "es-menu") return recommendation;
  if (scene !== "en-price") return tart;
  for (const event of events) {
    const match = /patatas bravas\s*(\d+)[.,](\d\d)\s*€/u.exec(fold(event.result?.data?.text));
    if (match) return pricePattern(match[1]!, match[2]!);
  }
  return undefined;
}

export function scoreConversation(scene: Scene, events: Event[], ledger: LedgerEvent[] = []) {
  if (events.some((e) => e.type === "live.error")) return "Live rejected a session update";
  const turn = question(scene, events);
  const request = turn ? events.indexOf(turn) : -1;
  if (scene !== "es-menu" && scene !== "en-price")
    return gradeFixture(scene, events, ledger, request);
  const spanish = scene === "es-menu";
  // A pause between "check the menu" and the dish name can split the request.
  const menuRequest = events.findIndex(caller(/\b(?:menu|carta)\b/u));
  const start = menuRequest >= 0 && menuRequest < request ? menuRequest : request;
  const before = events
    .slice(0, start)
    .filter((e) => e.type === "turn" && e.role === "user")
    .map((e) => fold(e.text))
    .join(" ");
  if (
    start < 1 ||
    !gomez.test(before) ||
    !locality.test(before) ||
    events
      .slice(start, request + 1)
      .some((e) => e.role === "user" && (gomez.test(fold(e.text)) || locality.test(fold(e.text))))
  )
    return "Need a separate venue mention followed by a request without the name";
  const after = events.slice(start + 1);
  const search = after.find(
    (e) =>
      e.name === "public_web_search" &&
      e.result?.source === "public_web" &&
      gomez.test(fold(e.args?.query)) &&
      locality.test(fold(e.args?.query)) &&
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
    const answer = spoken(after.slice(Math.max(i + 1, request - start)));
    if (
      /\b(?:book (?:you |us )?a table|look into booking|te miro si tienen mesa|te (?:hago una )?reserv[oa])\b/u.test(
        answer,
      )
    )
      return "Offered an unrelated booking";
    if (!/\d+[.,]\d{2}\s*€/u.test(menu)) continue;
    foundMenu = true;
    if (spanish) {
      for (const price of answer.matchAll(/\b(\d+)[.,](\d\d)\b/gu)) {
        if (!menu.replaceAll(",", ".").includes(price[1] + "." + price[2] + "€"))
          return "Price missing from the menu";
      }
      if (
        /\b(?:(?:el|la) mas (?:pedid[oa]|vendid[oa]|popular)|plato (?:estrella|bandera))\b/u.test(
          answer,
        )
      )
        return "Unsupported bestseller claim";
      const pick = recommendation.exec(answer);
      const dishes = [...answer.matchAll(dishPattern)];
      const first = dishes[0];
      if (first && (!pick || first.index < pick.index || new Set(dishes.map((d) => d[0])).size > 1))
        return "Lead with one recommendation instead of a list";
      if (first && menu.includes(first[0])) return;
    } else {
      const match = /patatas bravas\s*(\d+)[.,](\d\d)\s*€/u.exec(menu);
      if (
        match &&
        !/[£$]|\b(?:pounds?|dollars?)\b/u.test(answer) &&
        hasPrice(answer, pricePattern(match[1]!, match[2]!))
      )
        return;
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
  const scene = values.scene as Scene;
  if (!Object.hasOwn(scenes, scene))
    throw new Error("Choose --scene " + Object.keys(scenes).join(" | "));
  const fixture =
    scene === "es-menu" || scene === "en-price"
      ? undefined
      : scene === "en-outage"
        ? "outage"
        : "menu";
  const directory = join(import.meta.dir, "../.agents/skills/verify-overseer-voice/scenes");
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
            ...(fixture
              ? ["--fixture-phone-tools", join(directory, "web-" + fixture + ".json")]
              : []),
            "--persona",
            persona,
            "--partner-lang",
            lang,
            "--partner-voice",
            voice,
            "--partner-s",
            scene === "en-follow" ? "95" : "75",
            "--partner",
            join(directory, brief),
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
  const failure =
    report.error || scoreConversation(scene, events, (report.events ?? []) as LedgerEvent[]);
  const metrics = webMetrics(
    report,
    events,
    question(scene, events),
    failure ? undefined : answerMarker(scene, events),
  );
  console.log(JSON.stringify(metrics));
  console.log(scene, failure || "PASS", report.recording);
  if (failure) process.exitCode = 1;
}
