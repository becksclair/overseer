/**
 * Measures how long after an option of a phone menu she reaches for the keypad: one GPT-Live session
 * with her real phone instructions, and a recorded menu on the other end. The menus and the places
 * are invented.
 *
 *   OVERSEER_VOICE_PURPOSE="keys in time" bun scripts/phone-menu-probe.ts --language it-IT --runs 2 --out <folder>
 *
 * Each menu is played line by line, without waiting for her. The times are those of the session:
 * when the line with her option ended, when its words reached us, when she handed over, and what
 * she said meanwhile. Listen to `call.wav` too: she must not talk to a machine.
 */
import { mkdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import {
  buildExternalPublicPhoneInstructions,
  loadSkyphoneSkills,
} from "../apps/control/src/phone-call-prompt.ts";
import { loadBundledPersonas, resolvePersonaVoice } from "../packages/personas/src/index.ts";
import type { CallLanguage } from "../packages/protocol/src/index.ts";
import { LiveLine } from "./live-line.ts";
import { projectOpenAiKey } from "./project-env.ts";
import { readAloud } from "./script-voice.ts";
import { persistently } from "./voice-probe.ts";
import { liveUsd, noteCall } from "./voice-spend.ts";

type Menu = {
  persona: string;
  brief: string;
  /** What the machine says, one stage after the other. `wanted` is the line with the right option. */
  stages: { lines: string[]; wanted: number; key: string }[];
};

export const MENUS: Record<CallLanguage, Menu> = {
  "it-IT": {
    persona: "renata-public",
    brief:
      "Chiama il Museo dei Vetri. Chiedi gli orari di domani, quanto costa il biglietto intero e se per domani ci sono ancora posti con ingresso a orario.",
    stages: [
      {
        lines: [
          "Benvenuti al Museo dei Vetri.",
          "Per l'italiano, prema uno.",
          "For English, press two.",
          "Para español, pulse tres.",
        ],
        wanted: 1,
        key: "1",
      },
      {
        lines: [
          "Per prenotare un gruppo, prema uno.",
          "Per orari e aperture, prema due.",
          "Per le tariffe dei biglietti, prema tre.",
          "Per parlare con un operatore, prema quattro.",
          "Per riascoltare il menù, prema cancelletto.",
        ],
        wanted: 1,
        key: "2",
      },
    ],
  },
  "es-ES": {
    persona: "marta-public",
    brief:
      "Llama al Museo del Vidrio. Pregunta el horario de mañana, cuánto cuesta la entrada general y si para mañana quedan entradas con hora.",
    stages: [
      {
        lines: [
          "Bienvenidos al Museo del Vidrio.",
          "Para español, pulse uno.",
          "For English, press two.",
          "Per l'italiano, prema tre.",
        ],
        wanted: 1,
        key: "1",
      },
      {
        lines: [
          "Para reservar un grupo, pulse uno.",
          "Para horarios y aperturas, pulse dos.",
          "Para precios de las entradas, pulse tres.",
          "Para hablar con un operador, pulse cuatro.",
          "Para volver a escuchar el menú, pulse almohadilla.",
        ],
        wanted: 1,
        key: "2",
      },
    ],
  },
  en: {
    persona: "kate-public",
    brief:
      "Call the Glass Museum. Ask for tomorrow's opening hours, what a standard ticket costs and whether there are timed entry slots left for tomorrow.",
    stages: [
      {
        lines: [
          "Welcome to the Glass Museum.",
          "For English, press one.",
          "Para español, pulse dos.",
          "Per l'italiano, prema tre.",
        ],
        wanted: 1,
        key: "1",
      },
      {
        lines: [
          "To book a group visit, press one.",
          "For opening hours, press two.",
          "For ticket prices, press three.",
          "To speak to an operator, press four.",
          "To hear this menu again, press the hash key.",
        ],
        wanted: 1,
        key: "2",
      },
    ],
  },
};

const PAUSE_MS = 350;
/** How long the machine waits for a key before it goes on. */
const WAITS_MS = 7_000;

export const pcmOf = (clip: Uint8Array) => {
  // A WAV of `readAloud` is 24 kHz mono PCM16 behind its header.
  const at = Buffer.from(clip).indexOf("data");
  return clip.subarray(at + 8);
};

async function probe(language: CallLanguage, out: string, apiKey: string) {
  const menu = MENUS[language];
  const persona = loadBundledPersonas().get(menu.persona)!;
  const { instructions } = buildExternalPublicPhoneInstructions({
    persona,
    phoneLine: { martaSurname: "Serrano", kateSurname: "Vance" },
    callDirection: "outbound",
    outboundBrief: menu.brief,
    skyphoneSkills: await loadSkyphoneSkills(),
    allowOwnerEscalation: true,
  });
  const read = { usd: 0 };
  const clips = await Promise.all(
    menu.stages.map(({ lines }) =>
      Promise.all(
        lines.map((line) =>
          persistently(() => readAloud(line, { locale: language, apiKey, purse: read })).then(
            pcmOf,
          ),
        ),
      ),
    ),
  );
  const note = noteCall({ harness: "phone-menu-probe", line: "live", usd: liveUsd(1, 90) });
  const events: ({ at: number } & Record<string, unknown>)[] = [];
  const line = await LiveLine.open(
    {
      instructions,
      voice: resolvePersonaVoice(persona, "openai"),
      onEvent: (event, at) => events.push({ at, ...event }),
    },
    apiKey,
  ).catch((error: unknown) => {
    note.settle({ usd: 0, seconds: 0 });
    throw error;
  });
  const stages: ({ heard: object[] } & Record<string, unknown>)[] = [];
  let seconds = 0;
  try {
    for (const [index, { lines, wanted, key }] of menu.stages.entries()) {
      const from = line.clockMs;
      const spoken: { text: string; from: number; to: number }[] = [];
      for (const [at, text] of lines.entries()) {
        const start = line.clockMs;
        await line.play(clips[index]![at]!);
        spoken.push({ text, from: start, to: line.clockMs });
        const pausedAt = line.clockMs;
        await line.until(() => line.clockMs - pausedAt >= PAUSE_MS);
      }
      const over = spoken.at(-1)!.to;
      await line.until(() => line.clockMs - over >= WAITS_MS);
      const during = events.filter(({ at }) => at >= from && at < line.clockMs);
      const handovers = during.filter(({ type }) => type === "session.delegation.created");
      const option = spoken[wanted]!;
      const heard = during.filter(({ type }) => type === "session.input_transcript.delta");
      stages.push({
        key,
        option: option.text,
        optionEndsAt: option.to,
        menuEndsAt: over,
        handedOverAt: handovers.map(({ at }) => at),
        afterOptionMs: handovers.map(({ at }) => at - option.to),
        afterMenuMs: handovers.map(({ at }) => at - over),
        heard: heard.map(({ at, delta, start_ms, end_ms }) => ({ at, delta, start_ms, end_ms })),
        said: line.said(from),
      });
      for (const { delegation } of handovers)
        line.send({
          type: "session.thinking.append",
          event_id: crypto.randomUUID(),
          delegation_id: (delegation as { id: string }).id,
          content: `Key ${key} was pressed.`,
        });
    }
  } finally {
    seconds = line.clockMs / 1_000;
    line.close();
    await mkdir(out, { recursive: true });
    await Bun.write(join(out, "call.wav"), line.recording());
    note.settle({ usd: liveUsd(1, seconds), seconds, openaiUsd: read.usd });
  }
  await writeFile(
    join(out, "result.json"),
    `${JSON.stringify({ language, seconds, stages }, undefined, 2)}\n`,
  );
  await writeFile(join(out, "events.json"), JSON.stringify(events, undefined, 1));
  return stages;
}

if (import.meta.main) {
  const { values } = parseArgs({
    options: {
      language: { type: "string", default: "it-IT" },
      runs: { type: "string", default: "1" },
      out: { type: "string" },
    },
  });
  const language = values.language as CallLanguage;
  if (!MENUS[language] || !values.out) throw new Error("Give --language and --out");
  const apiKey = projectOpenAiKey();
  if (!apiKey) throw new Error("OPENAI_API_KEY is needed");
  for (let run = 0; run < Number(values.runs); run += 1) {
    const stages = await probe(language, resolve(values.out, String(run)), apiKey);
    for (const { heard: _heard, ...stage } of stages) console.log(JSON.stringify(stage));
  }
}
