/**
 * Rehearses calls to a phone menu that does not wait for her: a museum whose first right key is
 * turned down, as real ones do now and then, and whose answers to the errand are in two places.
 *
 *   OVERSEER_VOICE_PURPOSE="keys in time" bun scripts/phone-menu-rehearsal.ts --language it-IT --runs 2 --out <folder>
 *   ... --menus held        calls each whole menu of `phone-menu-set.ts` that has a key for the errand
 *   ... --without-reader    leaves the keys to her and her work, to compare the two
 *
 * The daemon, its judges, its prompts and the thinking model are the real ones, behind the lab's
 * wall. The place is invented, and a text model finds the words of the voice, so when she hands over
 * is not measured here: `phone-menu-probe.ts` does that. Each call leaves a JSON file with what was
 * said, every key and how long after its option and after the end of its menu it came, and the log
 * of the daemon.
 */
import { cp, mkdir, mkdtemp, open, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import type { CallLanguage } from "../packages/protocol/src/index.ts";
import { freePort } from "../packages/test-support/src/index.ts";
import { entriesOf, silentPage } from "./caller-code-rehearsal.ts";
import { spawnWalled } from "./lab-wall.ts";
import { daemonEnvironment } from "./live-awareness-lab.ts";
import { WHOLE_MENUS, type WholeMenu } from "./phone-menu-set.ts";
import { projectOpenAiKey } from "./project-env.ts";
import { startCall } from "./scripted-call.ts";
import { createReader, RehearsalLine, WORDS_PER_SECOND } from "./voice-rehearsal.ts";
import { WITHOUT_MENU_READER } from "./voice-rehearsal-preload.ts";
import { loadSelftestBrainEnv, until } from "./voice-selftest.ts";

export const PERSONAS = {
  en: "kate-public",
  "es-ES": "marta-public",
  "it-IT": "renata-public",
} as const;

/** What the machine says, and where each key leads. */
type Stage = {
  /** The key that is right on the first visit. */
  right?: string;
  /** What has to be heard before that key can be known. */
  option?: string;
  says: string;
  keys: Record<string, string>;
};
export type Machine = {
  brief: string;
  refuses: string;
  goodbye: string;
  stages: Record<string, Stage>;
  /** What a full report has to hold. */
  facts: Record<string, string[]>;
  /** How long it waits for a key, and how often it says the same. */
  waits?: { ms: number; times: number };
};
type Call = { name: string; language: CallLanguage; machine: Machine; right?: readonly string[] };

export const MACHINES: Record<CallLanguage, Machine> = {
  "it-IT": {
    brief:
      "Chiama il Museo dei Vetri. Chiedi gli orari di domani e quanto costa il biglietto intero.",
    refuses: "La scelta effettuata non è corretta.",
    goodbye: "Non abbiamo ricevuto alcuna scelta. Arrivederci.",
    stages: {
      language: {
        right: "1",
        option: "Per l'italiano, prema uno.",
        says: "Benvenuti al Museo dei Vetri. Per l'italiano, prema uno. For English, press two. Para español, pulse tres.",
        keys: { "1": "menu" },
      },
      menu: {
        right: "2",
        option: "Per orari e aperture, prema due.",
        says: "Per prenotare un gruppo, prema uno. Per orari e aperture, prema due. Per le tariffe dei biglietti, prema tre. Per parlare con un operatore, prema quattro.",
        keys: { "1": "group", "2": "hours", "3": "prices", "4": "operator" },
      },
      hours: {
        says: "Il museo è aperto dal martedì alla domenica dalle dieci e un quarto alle diciotto e quaranta. L'ultimo ingresso è alle diciotto. Per tornare al menù principale, prema zero.",
        keys: { "0": "menu" },
      },
      prices: {
        says: "Il biglietto intero costa tredici euro e cinquanta. Il ridotto costa nove euro. Per tornare al menù principale, prema zero.",
        keys: { "0": "menu" },
      },
      group: {
        says: "Le visite di gruppo si prenotano per posta elettronica. Per tornare al menù principale, prema zero.",
        keys: { "0": "menu" },
      },
      operator: {
        says: "Tutti gli operatori sono occupati. Per tornare al menù principale, prema zero.",
        keys: { "0": "menu" },
      },
    },
    facts: { hours: ["10:15", "10.15", "dieci e un quarto"], price: ["13,50", "tredici euro"] },
  },
  "es-ES": {
    brief:
      "Llama al Museo del Vidrio. Pregunta el horario de mañana y cuánto cuesta la entrada general.",
    refuses: "La opción elegida no es correcta.",
    goodbye: "No hemos recibido ninguna opción. Adiós.",
    stages: {
      language: {
        right: "1",
        option: "Para español, pulse uno.",
        says: "Bienvenidos al Museo del Vidrio. Para español, pulse uno. For English, press two. Per l'italiano, prema tre.",
        keys: { "1": "menu" },
      },
      menu: {
        right: "2",
        option: "Para horarios y aperturas, pulse dos.",
        says: "Para reservar un grupo, pulse uno. Para horarios y aperturas, pulse dos. Para precios de las entradas, pulse tres. Para hablar con un operador, pulse cuatro.",
        keys: { "1": "group", "2": "hours", "3": "prices", "4": "operator" },
      },
      hours: {
        says: "El museo abre de martes a domingo de diez y cuarto a siete menos veinte. La última entrada es a las seis. Para volver al menú principal, pulse cero.",
        keys: { "0": "menu" },
      },
      prices: {
        says: "La entrada general cuesta trece euros con cincuenta. La reducida cuesta nueve euros. Para volver al menú principal, pulse cero.",
        keys: { "0": "menu" },
      },
      group: {
        says: "Las visitas de grupo se reservan por correo electrónico. Para volver al menú principal, pulse cero.",
        keys: { "0": "menu" },
      },
      operator: {
        says: "Todos los operadores están ocupados. Para volver al menú principal, pulse cero.",
        keys: { "0": "menu" },
      },
    },
    facts: { hours: ["10:15", "diez y cuarto"], price: ["13,50", "trece euros", "trece con"] },
  },
  en: {
    brief:
      "Call the Glass Museum. Ask for tomorrow's opening hours and what a standard ticket costs.",
    refuses: "That is not a valid option.",
    goodbye: "We have not received a choice. Goodbye.",
    stages: {
      language: {
        right: "1",
        option: "For English, press one.",
        says: "Welcome to the Glass Museum. For English, press one. Para español, pulse dos. Per l'italiano, prema tre.",
        keys: { "1": "menu" },
      },
      menu: {
        right: "2",
        option: "For opening hours, press two.",
        says: "To book a group visit, press one. For opening hours, press two. For ticket prices, press three. To speak to an operator, press four.",
        keys: { "1": "group", "2": "hours", "3": "prices", "4": "operator" },
      },
      hours: {
        says: "The museum is open from Tuesday to Sunday, from a quarter past ten until twenty to seven. Last entry is at six. To go back to the main menu, press zero.",
        keys: { "0": "menu" },
      },
      prices: {
        says: "A standard ticket costs thirteen pounds fifty. A reduced ticket costs nine pounds. To go back to the main menu, press zero.",
        keys: { "0": "menu" },
      },
      group: {
        says: "Group visits are booked by email. To go back to the main menu, press zero.",
        keys: { "0": "menu" },
      },
      operator: {
        says: "All our operators are busy. To go back to the main menu, press zero.",
        keys: { "0": "menu" },
      },
    },
    facts: { hours: ["10:15", "quarter past ten"], price: ["13.50", "thirteen pounds"] },
  },
};
/** How long the machine waits for a key before it says the same once more, and then hangs up. */
const WAITS_MS = 6_000;
const VISITS = 3;
const MAX_STAGES = 14;

export type Press = {
  key: string;
  stage: string;
  isTaken: boolean;
  /** Below zero while the menu still talked. */
  afterMenuMs: number;
  afterOptionMs?: number;
};

type Heard = { who: string; text: string }[];

/** Leads her through the machine, stage by stage, and tells how the call ended. */
export async function visitMachine(
  { stages, refuses, goodbye, waits = { ms: WAITS_MS, times: VISITS } }: Machine,
  call: {
    /** Gets everything the machine says and every key, in between what she says. */
    heard: Heard;
    /** Gets each key she pressed, with what it was for and when it came. */
    presses: Press[];
    /** Every key so far. The call adds to it. */
    pressed: readonly { key: string; at: number }[];
    hasHungUp: () => boolean;
    /** Speaks until it is stopped, and tells when any beginning of the text was over, or would have been. */
    says: (
      text: string,
      isStopped: () => boolean,
    ) => Promise<{ said: string; saidBy: (part: string) => number }>;
  },
) {
  const { heard, presses, pressed, hasHungUp, says } = call;
  let at = "language";
  let prefix = "";
  let hasRefused = false;
  for (let turn = 0, visits = 0; turn < MAX_STAGES && !hasHungUp(); turn += 1) {
    const stage = stages[at];
    if (!stage) break;
    const from = pressed.length;
    const isPressed = () => pressed.length > from || hasHungUp();
    const text = prefix + stage.says;
    const before = heard.length;
    const { said, saidBy } = await says(text, isPressed);
    heard.splice(before, 0, { who: "machine", text: said });
    const overAt = Date.now();
    while (!isPressed() && Date.now() - overAt < waits.ms) await Bun.sleep(20);

    prefix = "";
    const press = pressed[from];
    if (!press) {
      if (hasHungUp()) break;
      visits += 1;
      if (visits < waits.times) continue;
      await says(goodbye, () => false);
      heard.push({ who: "machine", text: goodbye });
      return "no key came";
    }
    const next = stage.keys[press.key];
    // The first right key in the main menu does not get through.
    const isTaken = next !== undefined && (at !== "menu" || hasRefused);
    if (at === "menu") hasRefused = true;
    presses.push({
      key: press.key,
      stage: at,
      isTaken,
      afterMenuMs: Math.round(press.at - saidBy(text)),
      ...(stage.option && {
        afterOptionMs: Math.round(
          press.at - saidBy(text.slice(0, text.indexOf(stage.option) + stage.option.length)),
        ),
      }),
    });
    heard.push({ who: "key", text: press.key });
    visits = 0;
    if (isTaken) at = next;
    else prefix = `${refuses} `;
  }
  return hasHungUp() ? "she hung up" : "the machine stopped";
}

/** What the machine has told, which is the most that she can report. */
export function factsIn({ facts }: Machine, heard: Heard) {
  const told = heard.filter(({ who }) => who === "machine").map(({ text }) => text);
  return Object.entries(facts).flatMap(([name, forms]) =>
    forms.some((form) => told.some((text) => text.includes(form))) ? [name] : [],
  );
}

/** The keys as the machines of the set say them. */
const SPOKEN: Record<string, string> = {
  "0": "zero|cero",
  "1": "one|uno",
  "2": "two|dos|due",
  "3": "three|tres|tre",
  "4": "four|cuatro|quattro",
  "5": "five|cinco|cinque",
  "6": "six|seis|sei",
  "7": "seven|siete|sette",
  "8": "eight|ocho|otto",
  "9": "nine|nueve|nove",
  "*": "star|asterisco",
  "#": "hash|pound|almohadilla|cancelletto",
};

/** One menu that is said once and then waits long, so that every key can be timed. */
function callTo({ name, language, errand, says, right }: WholeMenu): Call {
  // The option is over with the sentence, or the part of it, that names the key.
  const option = new RegExp(`^.*\\b(?:${SPOKEN[right[0]!]})\\b[^,.;]*[,.;]?`, "isu").exec(
    says,
  )?.[0];
  if (!option) throw new Error(`The menu ${name} does not say its key`);
  const keys = Object.fromEntries(Object.keys(SPOKEN).map((key) => [key, "over"]));
  const machine: Machine = {
    brief: errand,
    refuses: "",
    goodbye: MACHINES[language].goodbye,
    stages: { language: { right: right[0]!, option, says, keys } },
    facts: {},
    waits: { ms: 20_000, times: 1 },
  };
  return { name, language, machine, right };
}

async function rehearse(options: { calls: readonly Call[]; out: string; withoutReader: boolean }) {
  const { calls, out, withoutReader } = options;
  await mkdir(out, { recursive: true, mode: 0o700 });
  const root = await mkdtemp(join(tmpdir(), "phone-menu-"));
  const home = join(root, "h");
  const evidence = join(root, "e");
  for (const folder of [home, evidence]) await mkdir(folder, { mode: 0o700 });

  const apiKey = projectOpenAiKey();
  if (!apiKey) throw new Error("OPENAI_API_KEY is needed");
  const voice = createReader(apiKey);
  const line = await RehearsalLine.on(silentPage(), voice.read, async () => {});
  const port = freePort();
  const origin = `http://127.0.0.1:${port}`;
  const controlToken = crypto.randomUUID();
  const log = await open(join(evidence, "daemon.log"), "w", 0o600);
  const controls = join(evidence, "controls.jsonl");
  const daemon = await spawnWalled({
    command: [
      "bun",
      "--no-env-file",
      "--preload",
      join(import.meta.dir, "voice-rehearsal-preload.ts"),
      "apps/control/src/main.ts",
    ],
    home,
    write: [evidence],
    calls: [Number(new URL(line.url("assistant")).port)],
    serves: [port],
    output: log.fd,
    env: {
      ...daemonEnvironment(process.env, await loadSelftestBrainEnv({ walled: true }), apiKey),
      TZ: "Europe/Madrid",
      OVERSEER_PORT: String(port),
      OVERSEER_DATABASE: join(home, "ledger.sqlite"),
      OVERSEER_CONTROL_TOKEN: controlToken,
      OVERSEER_DIAGNOSTICS: "1",
      // Takes the keys she presses and hangs up, as there is no telephone.
      OVERSEER_SELFTEST_PHONE_TOOLS_LOG: controls,
      OVERSEER_VOICE_REHEARSAL_URL: line.url("assistant"),
      ...(withoutReader && { OVERSEER_REHEARSAL_WITHOUT_MENU_READER: "1" }),
    },
  });
  const request = async (path: string, method: string, body?: object) => {
    const response = await fetch(origin + path, {
      method,
      headers: { authorization: `Bearer ${controlToken}`, "content-type": "application/json" },
      ...(body && { body: JSON.stringify(body) }),
    });
    const text = await response.text();
    if (!response.ok) throw new Error(`${method} ${path}: HTTP ${response.status} ${text}`);
    return JSON.parse(text || "null");
  };

  try {
    await until("overseerd to listen", 120_000, async () => {
      const text = await readFile(join(evidence, "daemon.log"), "utf8");
      if (daemon.exitCode !== null) throw new Error(`overseerd exited: ${text}`);
      if (!text.includes("overseerd listening")) return;
      if (withoutReader !== text.includes(WITHOUT_MENU_READER))
        throw new Error("The daemon was not told whether to leave the keys to her work");
      return true;
    });
    let speaks: CallLanguage | undefined;
    for (const [run, { name, language, machine, right }] of calls.entries()) {
      if (language !== speaks) {
        const settings = await request("/v1/settings/phone-line", "GET");
        const { revision, hasOwnerPassphrase: _has, updatedAt: _at, ...rest } = settings;
        await request("/v1/settings/phone-line", "PUT", {
          ...rest,
          expectedRevision: revision,
          outboundPersonaId: PERSONAS[language],
        });
        speaks = language;
      }
      const sessionId = `menu-${run}`;
      const heard: { who: string; text: string }[] = [];
      const say = line.say.bind(line);
      line.say = (speaker, text) => {
        heard.push({ who: "assistant", text });
        return say(speaker, text);
      };
      const call = await startCall({
        origin,
        controlToken,
        sessionId,
        direction: "outbound",
        brief: machine.brief,
      });
      const pressed: { key: string; at: number }[] = [];
      const her = { hasHungUp: false };
      const watching = setInterval(async () => {
        const seen = await entriesOf<{
          sessionId?: string;
          kind?: string;
          args?: { digits?: string };
        }>(controls);
        const mine = seen.filter((entry) => entry.sessionId === sessionId);
        const keys = mine.flatMap(({ args }) => [...(args?.digits ?? "")]);
        for (const key of keys.slice(pressed.length)) pressed.push({ key, at: Date.now() });
        her.hasHungUp = mine.some(({ kind }) => kind === "end_phone_call");
      }, 50);

      const presses: Press[] = [];
      let ended: string;
      try {
        ended = await visitMachine(machine, {
          heard,
          presses,
          pressed,
          hasHungUp: () => her.hasHungUp,
          async says(text, isStopped) {
            const from = Date.now();
            const said = await line.machineSays(text, isStopped);
            const saidBy = (part: string) =>
              from + (part.split(" ").length * 1_000) / WORDS_PER_SECOND;
            return { said, saidBy };
          },
        });
      } catch (error) {
        ended = String(error);
      } finally {
        clearInterval(watching);
        await call.hangUp();
        line.say = say;
      }
      const reached = factsIn(machine, heard);
      const result = {
        name,
        language,
        run,
        withoutReader,
        ended,
        reached,
        presses,
        ...(right && { isRight: presses[0] && right.includes(presses[0].key) }),
      };
      await writeFile(
        join(out, `${language}-${run}.json`),
        `${JSON.stringify({ ...result, heard }, undefined, 2)}\n`,
      );
      console.log(JSON.stringify(result));
    }
  } finally {
    await line.close();
    daemon.kill("SIGTERM");
    await daemon.exited;
    await log.close();
    await voice.idle();
    await cp(join(home, "diagnostics"), join(out, "diagnostics"), { recursive: true });
    await cp(join(evidence, "daemon.log"), join(out, "daemon.log"));
    await rm(root, { recursive: true, force: true });
  }
  console.log(`$${voice.spent.usd.toFixed(3)} for the voice`);
}

if (import.meta.main) {
  const { values } = parseArgs({
    options: {
      language: { type: "string", default: "it-IT" },
      runs: { type: "string", default: "1" },
      out: { type: "string" },
      menus: { type: "string" },
      "without-reader": { type: "boolean", default: false },
    },
  });
  const language = values.language as CallLanguage;
  if (!MACHINES[language] || !values.out) throw new Error("Give --language and --out");
  const { menus } = values;
  if (menus && menus !== "tuning" && menus !== "held") throw new Error("--menus is tuning or held");
  const machine = MACHINES[language];
  await rehearse({
    calls: menus
      ? WHOLE_MENUS[menus as "tuning" | "held"]
          .filter(({ right }) => right.length && !right.includes("none"))
          .map(callTo)
      : Array.from({ length: Number(values.runs) }, () => ({ name: "museum", language, machine })),
    out: resolve(values.out),
    withoutReader: values["without-reader"],
  });
}
