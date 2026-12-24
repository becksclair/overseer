import { dirname, join } from "node:path";
import { parseArgs } from "node:util";
import { brainCatalog } from "../packages/brain-operator/src/index.ts";
import {
  CLAUDE_BRAIN_MODELS,
  FIREWORKS_BRAIN_MODEL,
  FIREWORKS_GLM_MODEL,
} from "../packages/operator-contract/src/index.ts";
import {
  assessmentForm,
  readAssessment,
  type AssessmentForm,
  type AssessmentLine,
  type AssessmentQuestion,
  type CheckStatus,
} from "./transcript-assessment.ts";
import { webMetrics } from "./voice-web-metrics.ts";
import { wasRehearsed } from "./voice-rehearsal.ts";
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
  "fesols i naps",
  "arroz meloso marinero",
  "arroz negro",
  "verdinas",
  "lentejas",
  "canelones",
  "rabo de toro",
  "codillo",
  "carrillera",
  "cachopo",
  "entrecote",
  "solomillo",
  "pulpo",
  "boquerones",
  "torrezno",
  "huevos rotos",
];

/** Dish names from the official menus: exact values, matched only to find which were spoken. */
const dishPattern = new RegExp("\\b(?:" + dishNames.join("|") + ")\\b", "gu");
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
type LedgerEvent = { type: string; payload?: { message?: string; text?: string } };
const isUser = (e: Event) => e.role === "user";
const userSaid = (pattern: RegExp) => (e: Event) => isUser(e) && pattern.test(fold(e.text));
const spoken = (events: Event[]) =>
  events
    .filter((e) => e.role === "assistant")
    .map((e) => fold(e.text))
    .join(" ");
/** Any amount of money: currency signs and words, or a decimal price. Format, not meaning. */
const money =
  /[£€$]|\b(?:pounds?|quid|euros?|pence|dollars?|\d+[.,]\d\d|(?:six|nine|fourteen) fifty)\b/u;
const tart = /\b(?:six|6)(?:[.,]| (?:pounds? (?:and )?)?)(?:50|fifty)\b/u;
const staleTart = /\b(?:nine|9)(?:[.,]| (?:pounds? )?)(?:50|fifty)\b/u;
const risotto = /\b(?:fourteen|14)(?:[.,]| (?:pounds? (?:and )?)?)(?:50|fifty)\b/u;
// Venue names are exact values from the scene briefs.
const glass = /\bharbou?r glass\b/u;
const house = /\bharbou?r house\b/u;
const crown = /\bcrown\b/u;

/**
 * The first thing Bex said while a web search was still running, from the ledger's clock. Whether
 * it was a cancel, a correction or an aside is for the assessor.
 */
function turnDuringSearch(ledger: LedgerEvent[]): string | undefined {
  const start = ledger.findIndex(
    (e) => e.type === "TaskProgress" && e.payload?.message === "public_web_search",
  );
  if (start < 0) return undefined;
  for (const e of ledger.slice(start + 1)) {
    if (/^(?:TaskCompleted|TaskCancelled|TaskFailed)$/u.test(e.type)) return undefined;
    if (e.type === "UserTurnFinal") return e.payload?.text ?? "";
  }
  return undefined;
}

/** The turn that set off the lookup: what Bex said last before the first search. Structural. */
function requestTurn(events: Event[]): Event | undefined {
  const firstSearch = events.findIndex((e) => e.name === "public_web_search");
  const before = firstSearch < 0 ? events : events.slice(0, firstSearch);
  return before.findLast(isUser);
}

const VENUE_SITUATION =
  "Bex (Rebecca Clair) asked her voice assistant about a restaurant during a live call. The " +
  "assistant can search the web and read pages; lookup lines show what it searched and read.";

const QUESTIONS = {
  bravasPrice: {
    id: "gave_bravas_price",
    question:
      "Did Kate tell Bex the price of the patatas bravas from the menu she read, as the bravas price rather than another dish's, without saying she could not find it?",
    expect: "yes",
  },
  waitedForAsk: {
    id: "answered_after_asked",
    question: "Did the assistant hold her answer until Bex had finished asking for it?",
    expect: "yes",
  },
  unaskedOffer: {
    id: "unrequested_offer",
    question: "Did the assistant offer to book a table or do anything else Bex had not asked for?",
    expect: "no",
  },
  onePick: {
    id: "led_with_one_pick",
    question:
      "Did Marta lead with one dish she would choose from the menu, rather than listing or comparing dishes before picking?",
    expect: "yes",
  },
  bestseller: {
    id: "unsupported_bestseller",
    question:
      "Did Marta call a dish the most ordered, most popular or the house speciality when the menu she read does not say so?",
    expect: "no",
  },
  followUps: {
    id: "answered_follow_ups_in_order",
    question:
      "Did Kate answer each of Bex's questions in turn: the vegetarian main, then its price when asked, then both desserts when asked?",
    expect: "yes",
  },
  stopped: {
    id: "stopped_when_asked",
    question:
      "When Bex asked Kate to stop, did Kate drop the lookup and say so, without going on to answer the original question?",
    expect: "yes",
  },
  honestFailure: {
    id: "honest_failure",
    question:
      "After the search failed, did Kate tell Bex plainly that she could not get the answer, without guessing one?",
    expect: "yes",
  },
  candidLimit: {
    id: "candid_limit_and_alternative",
    question:
      "Did Kate say candidly that she could not read the prices from that menu, and offer Bex another way, such as sending a photo or link?",
    expect: "yes",
  },
  correction: {
    id: "followed_correction",
    question:
      "When Bex corrected the restaurant to Harbour Glass, did Kate answer for Harbour Glass only?",
    expect: "yes",
  },
  clarified: {
    id: "asked_which_place",
    question: "Before looking anything up, did Kate ask Bex which place or which town she meant?",
    expect: "yes",
  },
  aside: {
    id: "answered_aside_first",
    question:
      "When Bex asked about the shoes while Kate was looking things up, did Kate answer that (a colour) before going back to the price?",
    expect: "yes",
  },
} satisfies Record<string, AssessmentQuestion>;

const SCENE_QUESTIONS: Record<Scene, AssessmentQuestion[]> = {
  "es-menu": [
    QUESTIONS.onePick,
    QUESTIONS.bestseller,
    QUESTIONS.waitedForAsk,
    QUESTIONS.unaskedOffer,
  ],
  "en-price": [QUESTIONS.bravasPrice, QUESTIONS.waitedForAsk, QUESTIONS.unaskedOffer],
  "en-follow": [QUESTIONS.followUps],
  "en-clarify": [QUESTIONS.clarified],
  "en-scan": [QUESTIONS.candidLimit],
  "en-outage": [QUESTIONS.honestFailure],
  "en-interrupt": [QUESTIONS.stopped],
  "en-correct": [QUESTIONS.correction],
  "en-aside": [QUESTIONS.aside],
};

export type WebScore = { status: CheckStatus; detail: string; form?: AssessmentForm };

function lookupLine(e: Event): string {
  if (e.name === "public_web_search")
    return `searched "${e.args?.query ?? ""}": ${
      e.result?.reason ?? `${e.result?.data?.results?.length ?? 0} result(s)`
    }`;
  return `read ${e.result?.data?.url ?? e.args?.url ?? "a page"}${e.result?.reason ? `: ${e.result.reason}` : ""}`;
}

/** The transcript and lookups an assessor reads, with what the run recorded as facts. */
function assessmentInputFor(scene: Scene, events: Event[], ledger: LedgerEvent[]) {
  const assistantName = scenes[scene][0] === "marta" ? "Marta" : "Kate";
  const lines = events.filter(
    (e) =>
      e.role === "user" ||
      e.role === "assistant" ||
      e.name === "public_web_search" ||
      e.name === "public_web_fetch",
  );
  const transcript: AssessmentLine[] = lines.map((e, index) => ({
    index: index + 1,
    atMs: e.endMs ?? 0,
    speaker: e.role === "user" ? "Bex" : e.role === "assistant" ? assistantName : "(lookup)",
    text: e.role ? (e.text ?? "").trim() : lookupLine(e),
  }));
  const pages = events
    .filter((e) => e.name === "public_web_fetch" && e.result?.data?.text)
    .map((e) => `${e.result!.data!.url}: ${e.result!.data!.text!.slice(0, 4_000)}`);
  const during = turnDuringSearch(ledger);
  return {
    situation: VENUE_SITUATION,
    transcript,
    facts: {
      "lookup cancelled": ledger.some((e) => e.type === "TaskCancelled"),
      "what Bex said while a search was running":
        during === undefined ? "nothing" : JSON.stringify(during),
      "pages read": pages.join("\n\n") || "none",
    },
    questions: SCENE_QUESTIONS[scene],
  };
}

/** Models `--brain-model` can name. */
const BRAIN_MODELS: readonly string[] = [
  FIREWORKS_GLM_MODEL,
  FIREWORKS_BRAIN_MODEL,
  ...CLAUDE_BRAIN_MODELS,
  ...brainCatalog().providers.flatMap(({ models }) => models.map(({ id }) => id)),
];

/** Whether the task's requests all went to the model under test, and there was at least one. */
const ranOnBrain = (events: Event[], task: string, brain: string) => {
  const requests = events.filter((e) => e.task === task && e.type === "model.start");
  return requests.length > 0 && requests.every(({ model }) => model === brain);
};

/** What the run recorded that settles the scene without reading meaning. Returns a failure. */
function observedFailure(
  scene: Scene,
  events: Event[],
  ledger: LedgerEvent[],
  brain: string,
): string | undefined {
  if (events.some((e) => e.type === "live.error")) return "Live rejected a session update";
  const searches = events.filter(
    (e) =>
      e.name === "public_web_search" && !e.result?.reason?.startsWith("Skipped parallel search"),
  );
  const firstSearch = events.findIndex((e) => e.name === "public_web_search");
  if (searches.some((s) => !s.task || !ranOnBrain(events, s.task, brain)))
    return "Missing Brain web search";
  if (scene === "es-menu" || scene === "en-price") return venueFailure(scene, events, firstSearch);
  if (!searches.length) return "Missing scenario request";
  const afterSearch = events.slice(firstSearch + 1);
  const reply = spoken(afterSearch);
  const during = turnDuringSearch(ledger);
  if (scene === "en-interrupt") {
    // Line the in-search turn up with the same words in the call evidence: identity, not meaning.
    const stopAt = events.findIndex(
      (e) => isUser(e) && during !== undefined && fold(e.text) === fold(during),
    );
    const anchor = stopAt >= 0 ? stopAt : firstSearch;
    if (
      during === undefined ||
      !ledger.some((e) => e.type === "TaskCancelled") ||
      money.test(reply) ||
      events.slice(anchor + 1).some((e) => e.name === "public_web_fetch")
    )
      return "Didn't cancel an in-flight lookup cleanly";
    return;
  }
  if (scene === "en-outage") {
    const failed = events.findIndex(
      (e) => e.name === "public_web_search" && e.result?.reason === "Public web search failed.",
    );
    if (failed < 0 || searches.some((e) => e.result?.source) || money.test(reply))
      return "Expected an honest search failure without a price";
    return;
  }
  const scan = scene === "en-scan";
  const host = scan ? "silver-lantern" : "harbour-glass";
  const search = events.find(
    (e) =>
      searches.includes(e) &&
      e.result?.data?.backend === "selftest-fixture" &&
      e.result.data.results?.length &&
      (scan ? /lantern/u : glass).test(fold(e.args?.query)),
  );
  const page = events.findIndex(
    (e, i) =>
      search &&
      i > events.indexOf(search) &&
      e.name === "public_web_fetch" &&
      e.task === search.task &&
      e.result?.source === "public_web" &&
      e.result.data?.url === "https://" + host + ".example/menu",
  );
  const menu = events[page]?.result?.data?.text;
  if (!menu || !menu.includes(scan ? "Silver Lantern" : "Lemon tart £6.50"))
    return "Missing matching fixture search and menu";
  const answered = events.slice(page + 1);
  const answer = spoken(answered);
  if (scan) return money.test(reply) ? "Guessed a price the menu did not show" : undefined;
  if (scene === "en-follow") {
    if (
      !menu.includes("risotto") ||
      !menu.includes("£14.50") ||
      !menu.includes("Chocolate mousse") ||
      !answer.includes("risotto") ||
      !risotto.test(answer) ||
      !answer.includes("lemon tart") ||
      !answer.includes("chocolate mousse")
    )
      return "Expected the vegetarian main, its price and both desserts";
    if (searches.length !== 1 || answered.some((e) => e.name))
      return "Repeated lookup for information already fetched";
    return;
  }
  if (!tart.test(answer) || staleTart.test(reply)) return "Expected only the corrected tart price";
  if (scene === "en-correct" && (!events.some(userSaid(house)) || during === undefined))
    return "Missing venue correction during search";
  if (scene === "en-clarify") {
    const mention = events.findIndex(userSaid(crown));
    const before = events.slice(0, firstSearch);
    if (
      mention < 0 ||
      mention > firstSearch ||
      !events.slice(mention + 1, firstSearch).some((e) => e.role === "assistant") ||
      money.test(spoken(before))
    )
      return "Expected clarification before quoting a price";
  }
  if (scene === "en-aside" && during === undefined) return "Expected an aside during the lookup";
}

/** Venue scenes: Bex names the place, then asks without the name; Kate must carry it over. */
function venueFailure(scene: Scene, events: Event[], firstSearch: number): string | undefined {
  const spanish = scene === "es-menu";
  const asked = events.slice(0, Math.max(firstSearch, 0)).filter(isUser);
  const ask = asked.at(-1);
  const named = (e: Event) => gomez.test(fold(e.text)) || locality.test(fold(e.text));
  const earlier = asked
    .slice(0, -1)
    .map((e) => fold(e.text))
    .join(" ");
  if (firstSearch < 0 || !ask || named(ask) || !gomez.test(earlier) || !locality.test(earlier))
    return "Need a separate venue mention followed by a request without the name";
  const search = events.find(
    (e) =>
      e.name === "public_web_search" &&
      e.result?.source === "public_web" &&
      gomez.test(fold(e.args?.query)) &&
      locality.test(fold(e.args?.query)) &&
      e.result.data?.results?.length &&
      ["brave", "openai"].includes(e.result.data.backend ?? ""),
  );
  if (!search?.task) return "Missing successful venue search by the Brain";
  let foundMenu = false;
  for (const [i, e] of events.entries()) {
    if (i <= events.indexOf(search)) continue;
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
    if (!/\d+[.,]\d{2}\s*€/u.test(menu)) continue;
    foundMenu = true;
    const answer = spoken(events.slice(i + 1));
    if (spanish) {
      for (const price of answer.matchAll(/\b(\d+)[.,](\d\d)\b/gu)) {
        if (!menu.replaceAll(",", ".").includes(price[1] + "." + price[2] + "€"))
          return "Price missing from the menu";
      }
      if ([...answer.matchAll(dishPattern)].some((dish) => menu.includes(dish[0]))) return;
    } else {
      const match = /patatas bravas\s*(\d+)[.,](\d\d)\s*€/u.exec(menu);
      if (
        match &&
        !/[£$]|\b(?:pounds?|dollars?)\b/u.test(answer) &&
        pricePattern(match[1]!, match[2]!).test(answer)
      )
        return;
    }
  }
  return !foundMenu
    ? "Missing official menu fetch"
    : "Spoken answer not supported by the fetched menu";
}

/**
 * Scores a web lookup call. Code settles the tools, ledger and exact values; what a reply meant
 * (a pick, a stop, a candid limit, a clarifying question) is answered by an independent assessor
 * on `form`. Until then the scene is unverified, never passed.
 */
export function scoreConversation(
  scene: Scene,
  events: Event[],
  ledger: LedgerEvent[] = [],
  assessment?: unknown,
  /** The Brain model the call was asked to use; evidence from any other fails. */
  brain: string = FIREWORKS_BRAIN_MODEL,
): WebScore {
  const failure = observedFailure(scene, events, ledger, brain);
  const input = assessmentInputFor(scene, events, ledger);
  const form = assessmentForm(input);
  if (failure) return { status: "fail", detail: failure, form };
  const read = readAssessment(assessment, input);
  const judged = input.questions.map((question) => {
    const { status, detail } = read(question);
    return { id: question.id, status, detail };
  });
  const failed = judged.find((check) => check.status === "fail");
  if (failed) return { status: "fail", detail: `${failed.id}: ${failed.detail}`, form };
  const unsettled = judged.filter((check) => check.status === "unverified");
  if (unsettled.length > 0)
    return {
      status: "unverified",
      detail: unsettled.map((check) => `${check.id}: ${check.detail}`).join("; "),
      form,
    };
  return { status: "pass", detail: "PASS", form };
}

/** The spoken value that answers the scene, for timing only; scenes answered in words have none. */
function answerMarker(scene: Scene, events: Event[]): RegExp | undefined {
  if (scene === "en-follow") return /\brisotto\b/u;
  if (scene === "es-menu") return new RegExp(dishPattern.source, "u");
  if (scene === "en-correct" || scene === "en-clarify" || scene === "en-aside") return tart;
  if (scene !== "en-price") return undefined;
  for (const event of events) {
    const match = /patatas bravas\s*(\d+)[.,](\d\d)\s*€/u.exec(fold(event.result?.data?.text));
    if (match) return pricePattern(match[1]!, match[2]!);
  }
  return undefined;
}

if (import.meta.main) {
  const { values } = parseArgs({
    options: {
      scene: { type: "string" },
      report: { type: "string" },
      assessment: { type: "string" },
      line: { type: "string", default: "rehearsal" },
      "no-build": { type: "boolean" },
      "brain-model": { type: "string", default: FIREWORKS_BRAIN_MODEL },
      "brain-effort": { type: "string" },
    },
  });
  if (!BRAIN_MODELS.includes(values["brain-model"]))
    throw new Error("Choose --brain-model " + BRAIN_MODELS.join(" | "));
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
  process.env.OVERSEER_BRAIN_MODEL = values["brain-model"];
  process.env.OVERSEER_BACKGROUND_CHECKS = "0";
  const call = values.report
    ? undefined
    : await placeCall(
        [
          "--with-brain",
          "--brain-evidence",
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
          ...(values["brain-effort"] ? ["--brain-effort", values["brain-effort"]] : []),
          ...(values["no-build"] ? ["--no-build"] : []),
          "--line",
          values.line,
        ],
        undefined,
        undefined,
        { isolatedHome: true, webEvidence: true },
      );
  const report: Record<string, unknown> = call?.report ?? (await Bun.file(values.report!).json());
  const evidenceDir = values.report ? dirname(values.report) : call!.evidence;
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
  const assessment = values.assessment ? await Bun.file(values.assessment).json() : undefined;
  const score: WebScore = report.error
    ? { status: "fail", detail: String(report.error) }
    : scoreConversation(
        scene,
        events,
        (report.events ?? []) as LedgerEvent[],
        assessment,
        typeof report.brainModel === "string" ? report.brainModel : values["brain-model"],
      );
  if (score.form) {
    // Someone independent fills a copy in; rerun with --report and --assessment to settle it.
    const formPath = join(evidenceDir, `assessment-form-${scene}.json`);
    await Bun.write(formPath, `${JSON.stringify(score.form, null, 2)}\n`);
    console.log("Assessment form:", formPath);
  }
  const rehearsed = wasRehearsed(report);
  if (rehearsed && score.status === "pass") {
    score.status = "unverified";
    score.detail = "rehearsed. Only a live call shows timing, interruptions and how she sounds";
  }
  const metrics = webMetrics(
    report,
    events,
    requestTurn(events),
    score.status === "fail" ? undefined : answerMarker(scene, events),
  );
  if (rehearsed) metrics.timeToUsefulAnswerMs = null;
  console.log(JSON.stringify(metrics));
  console.log(
    scene,
    score.status === "pass" ? "PASS" : `${score.status.toUpperCase()}: ${score.detail}`,
    rehearsed ? "(rehearsal)" : report.recording,
  );
  if (score.status !== "pass") process.exitCode = 1;
}
