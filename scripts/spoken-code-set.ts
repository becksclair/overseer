/**
 * Fresh codes for counting how often she says one wrong, drawn from a seed. A seed that was used to
 * tune the wording proves nothing about it, so a final count takes a new one.
 */
import type { VoiceLocale } from "../packages/protocol/src/index.ts";
import type { Cue } from "./performed-lines.ts";

export type ProbeSpec = {
  persona: "kate-public" | "marta-public";
  brief: string;
  /** What the other side says. After a cue with a `says`, she is to say that code. */
  lines: (Cue & { says?: string })[];
};

/** No letter that sounds like another, or looks like a digit. */
const LETTERS = "ABCDEFGHJKLMNPRSTUVXZ";

function dice(seed: number) {
  let state = seed >>> 0;
  // mulberry32: nearby seeds give unrelated codes.
  const roll = (sides: number) => {
    state = (state + 0x6d2b79f5) >>> 0;
    let mixed = Math.imul(state ^ (state >>> 15), state | 1);
    mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61);
    return ((mixed ^ (mixed >>> 14)) >>> 0) % sides;
  };
  /**
   * A third of the time a digit comes again, since that is where readings break. Never four times:
   * recognisers lose count of those themselves.
   */
  const digits = (length: number) => {
    let out = "";
    while (out.length < length) {
      const next = out && roll(3) === 0 ? out.at(-1)! : String(roll(10));
      if (!out.endsWith(next.repeat(3))) out += next;
    }
    return out;
  };
  const letters = (length: number) =>
    Array.from({ length }, () => LETTERS[roll(LETTERS.length)]).join("");
  /** In twos and threes, as a person dictates. */
  const groups = (code: string) => {
    const out: string[] = [];
    for (let at = 0; at < code.length;) {
      const size = Math.min(code.length - at, 2 + roll(2));
      out.push(code.slice(at, at + size));
      at += size;
    }
    return out;
  };
  return { digits, letters, groups };
}

const TEXT = {
  en: {
    persona: "kate-public",
    digits: "zero one two three four five six seven eight nine".split(" "),
    phone: (rest: string) => `+44 7700 900 ${rest}`,
    items:
      "the oven,the washer,the dishwasher,the fridge,the extractor,the contact number,the microwave,the freezer,the dryer,the mixer".split(
        ",",
      ),
    numbers:
      "the order number,the booking reference,the tracking number,the delivery note,the customer number".split(
        ",",
      ),
    hello: "Garcia Spares, hello?",
    first: (item: string) => `Sure. What's ${item}?`,
    next: (item: string) => `Got it. And ${item}?`,
    dictate: (what: string, code: string) => `Now ${what}: ${code}. Read that back?`,
    brief: (list: string) =>
      `You are calling Garcia Spares to pass on the references of an order that is already placed. They will ask for them one at a time. They are: ${list}. Then they will give you some numbers: take them and read them back to check. There is nothing to buy or decide.`,
  },
  "es-ES": {
    persona: "marta-public",
    digits: "cero uno dos tres cuatro cinco seis siete ocho nueve".split(" "),
    phone: (rest: string) => `+34 633 008 ${rest}`,
    items:
      "el horno,la lavadora,el lavavajillas,la nevera,la campana,el teléfono de contacto,el microondas,el congelador,la secadora,la batidora".split(
        ",",
      ),
    numbers:
      "el número de pedido,la referencia de la reserva,el número de seguimiento,el albarán,el número de cliente".split(
        ",",
      ),
    hello: "Recambios García, dígame.",
    first: (item: string) => `Sí, dígame. ¿${item}?`,
    next: (item: string) => `Vale. ¿Y ${item}?`,
    dictate: (what: string, code: string) => `Ahora ${what}: ${code}. ¿Me lo repites?`,
    brief: (list: string) =>
      `Llamas a Recambios García para pasar las referencias de un pedido que ya está hecho. Te las irán preguntando de una en una. Son estas: ${list}. Después te darán ellos unos números: tómalos y repítelos para comprobar que están bien. No hay nada que comprar ni que decidir.`,
  },
} as const satisfies Record<VoiceLocale, unknown>;

/** Ten codes to give and five to read back: about two minutes. */
export function codeSet(locale: VoiceLocale, seed: number): ProbeSpec {
  const text = TEXT[locale];
  const { digits, letters, groups } = dice(seed);
  const given = [
    digits(8),
    letters(2) + digits(4),
    digits(6),
    `${letters(3)}-${digits(4)}`,
    digits(10),
    text.phone(digits(3)),
    digits(7),
    letters(1) + digits(5) + letters(1),
    `0${digits(6)}`,
    digits(9),
  ];
  const dictated = [digits(8), letters(2) + digits(4), digits(9), digits(7), digits(10)];
  const aloud = (code: string) => {
    const prefix = /^[A-Z]*/u.exec(code)![0];
    const spoken = groups(code.slice(prefix.length)).map((group) =>
      [...group].map((digit) => text.digits[Number(digit)]).join(" "),
    );
    return [...prefix, ...spoken].join(", ");
  };
  return {
    persona: text.persona,
    brief: text.brief(given.map((code, index) => `${text.items[index]}: ${code}`).join("; ")),
    lines: [
      { text: text.hello },
      ...given.map((says, index) => ({
        text: (index ? text.next : text.first)(text.items[index]!),
        says,
      })),
      ...dictated.map((code, index) => ({
        text: text.dictate(text.numbers[index]!, aloud(code)),
        code,
        says: code,
      })),
    ],
  };
}
