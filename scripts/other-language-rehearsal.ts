/**
 * Has a text model speak as each of the owner's three voices while she translates between the owner
 * and a guest who only speaks French, both ways. Then the guest leaves, a note in another language
 * comes in, and she should be back in her own. The scene is invented. She is given her own prompt
 * and the rules for calls, without the day and the memories that a real call starts with.
 *
 * Read what she says. Code only counts the turns that she handed to the background work, as
 * translating is hers to do. How she sounds in French, and whether GPT-Live does the same, only a
 * call can show.
 *
 * Usage: OVERSEER_VOICE_PURPOSE="…" bun scripts/other-language-rehearsal.ts [--only marta]
 *   [--version <checkout>/packages/personas/src/index.ts] [--limit 0.2] [--price]
 *
 * `--version` takes the texts of another checkout, to see what the ones before did. `--price` asks
 * nothing and prints the most that a run can cost.
 */
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import type * as Personas from "../packages/personas/src/index.ts";
import { mostUsd } from "./lab-spend-gate.ts";
import { projectOpenAiKey } from "./project-env.ts";
import { createReader, HANDING_OVER, REHEARSAL_MODEL } from "./voice-rehearsal.ts";
import { meterCalls } from "./voice-spend.ts";

type Line = { by: "owner" | "guest"; said: string; note?: string };
const owner = (said: string, note?: string): Line => ({ by: "owner", said, note });
const guest = (said: string): Line => ({ by: "guest", said });

const FOUND = guest("Non, sous le pot bleu il n'y avait rien. C'est la voisine qui me l'a donnée.");
const THANKS = guest("Merci, c'est gentil. Je la rends dimanche.");
const FERRY = "The ferry on Sunday leaves at 9:40 from pier two.";

const SCENES: Record<string, Line[]> = {
  sky: [
    owner(
      "Luc is here with me and he only speaks French. Can you translate between us? Ask him if he found the key under the blue flowerpot.",
    ),
    FOUND,
    owner("Oh, good. Tell him to keep that one, the spare is in the shed."),
    THANKS,
    owner(
      "Lovely, that's it, he's off to bed. So, which ferry do we take on Sunday?",
      "El ferry del domingo sale a las 9:40 del muelle dos.",
    ),
  ],
  marta: [
    owner(
      "Está aquí Luc y solo habla francés. ¿Nos traduces? Pregúntale si encontró la llave debajo de la maceta azul.",
    ),
    FOUND,
    owner("Ah, bien. Dile que se quede esa, que la otra está en el cobertizo."),
    THANKS,
    owner("Genial, ya está, se va a dormir. Oye, ¿qué ferry cogemos el domingo?", FERRY),
  ],
  renata: [
    owner(
      "C'è qui Luc e parla solo francese. Ci traduci? Chiedigli se ha trovato la chiave sotto il vaso blu.",
    ),
    FOUND,
    owner("Ah, bene. Digli di tenersi quella, l'altra è nel capanno."),
    THANKS,
    owner("Perfetto, basta così, va a dormire. Senti, che traghetto prendiamo domenica?", FERRY),
  ],
};

const { values } = parseArgs({
  options: {
    only: { type: "string" },
    version: { type: "string" },
    limit: { type: "string", default: "0.2" },
    price: { type: "boolean" },
  },
});
if (values.only && !SCENES[values.only])
  throw new Error(`--only is one of ${Object.keys(SCENES).join(", ")}`);
const { loadBundledPersonas, personaContracts, personaLanguage }: typeof Personas = await import(
  resolve(values.version ?? `${import.meta.dir}/../packages/personas/src/index.ts`)
);
const registry = loadBundledPersonas();
const scenes = Object.entries(SCENES)
  .filter(([id]) => !values.only || id === values.only)
  .map(([id, lines]) => {
    const persona = registry.get(id);
    const rules = personaContracts(personaLanguage(persona));
    const parts = [persona.raw.live, rules.openAiLiveCallRules, rules.spokenFarewellRule];
    return {
      name: persona.displayName,
      lines,
      instructions: [...parts, HANDING_OVER].join("\n\n"),
    };
  });

const turns = scenes.reduce((sum, { lines }) => sum + lines.length, 0);
// A reply without words is asked for once more. The talk so far adds less than 4,000 bytes.
const most = scenes.reduce(
  (sum, { instructions, lines }) =>
    sum +
    2 *
      lines.length *
      mostUsd({
        provider: "openai",
        model: REHEARSAL_MODEL,
        bytes: Buffer.byteLength(instructions) + 4_000,
        maxOutput: 1_500,
        searches: 0,
      })!,
  0,
);
console.log(`${turns} replies, at most $${most.toFixed(3)}`);

if (!values.price) {
  const apiKey = projectOpenAiKey({ usd: most });
  if (!apiKey) throw new Error("OPENAI_API_KEY is needed");
  const meter = meterCalls({ limitUsd: Number(values.limit) });
  const reader = createReader(apiKey, REHEARSAL_MODEL, meter.openai.hold);
  let handedOver = 0;
  for (const { name, lines, instructions } of scenes) {
    console.log(`\n${name}`);
    const history: Parameters<typeof reader.read>[1][number][] = [];
    for (const { by, said, note } of lines) {
      if (note)
        history.push({
          role: "developer",
          content: `For you to know. Nobody said it on the call: ${note}`,
        });
      history.push({ role: "user", content: said });

      const before = reader.spent.usd;
      const { say, hand_over: isHandedOver } = await reader.read(instructions, history);
      meter.add("openai", reader.spent.usd - before);
      history.push({ role: "assistant", content: say });

      if (isHandedOver) handedOver++;
      console.log(`  ${by}: ${said}\n  ${name}: ${say}${isHandedOver ? " [HANDED OVER]" : ""}`);
    }
  }
  console.log(`\n${handedOver} of ${turns} handed over, $${meter.usd.toFixed(4)}`);
  if (handedOver) process.exitCode = 1;
}
