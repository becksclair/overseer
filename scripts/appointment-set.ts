import type { AppointmentCall, AppointmentReading } from "../apps/control/src/booking-reader.ts";
import { saidBy } from "./call-lines.ts";

/** A slot as `01-07 17:00`, and its end if somebody named one. */
type Slot = { start: string; end?: string };
export type AppointmentCase = {
  id: string;
  /** All that a person who heard the call would accept. Several slots in one stand together. */
  wanted: (Slot | Slot[] | "unclear" | "none")[];
  turns: AppointmentCall["turns"];
};

/** Wednesday, so the 7th of January is a Thursday. */
export const CALL_CLOCK = "Wednesday, 30 December 2026 at 10:00, Europe/Madrid (UTC+01:00)";

const scene = (id: string, wanted: AppointmentCase["wanted"], ...lines: string[]) => ({
  id,
  wanted,
  turns: saidBy(lines).map(({ isCaller, text }, index) => ({
    turn: index + 1,
    speaker: isCaller ? ("caller" as const) : ("assistant" as const),
    text,
  })),
});

const THU_5: Slot = { start: "01-07 17:00" };
const FRI_10: Slot = { start: "01-08 10:00" };
const WED_10: Slot = { start: "01-06 10:00" };
const HALF_PAST: Slot = { start: "01-07 17:30" };
const TOMORROW: Slot = { start: "12-31 18:30" };
const SPAN: Slot = { start: "01-07 16:00", end: "01-07 18:00" };

const en = {
  hello: "A: Hello, this is Kate, how can I help?",
  who: "C: Hi, it's Dan from Harbour Lane Opticians, about the eye test.",
};
const es = {
  hello: "A: Hola, soy Marta, ¿en qué puedo ayudar?",
  who: "C: Hola, soy Dani, de Óptica Ejemplo, por lo de graduar la vista.",
};
const it = {
  hello: "A: Pronto, sono Renata, mi dica.",
  who: "C: Buongiorno, sono Dani di Ottica Esempio, è per il controllo della vista.",
};

export const APPOINTMENTS: AppointmentCase[] = [
  // English
  scene(
    "en: the caller names the time",
    [THU_5],
    en.hello,
    en.who,
    "C: We can do Thursday the seventh at five in the afternoon.",
    "A: Thursday at five suits us, I'll put it down.",
  ),
  scene(
    "en: a plain yes to the time she said",
    [THU_5],
    en.hello,
    en.who,
    "A: Would Thursday the seventh at five in the afternoon work for you?",
    "C: Yes, perfect.",
  ),
  scene(
    "en: they come within a span",
    [SPAN],
    en.hello,
    "C: Example Fibre here. The technician comes on Thursday the seventh, some time between four and six.",
    "A: That's fine, somebody will be in.",
    "C: Lovely.",
  ),
  scene(
    "en: they correct themselves",
    [WED_10],
    en.hello,
    en.who,
    "C: We've got you down for Tuesday at ten in the morning. No, sorry, I'm reading the wrong line. Wednesday the sixth, at ten.",
    "A: Wednesday at ten, good.",
  ),
  scene(
    "en: a yes to another question",
    ["unclear"],
    en.hello,
    en.who,
    "A: Could it be Thursday the seventh at five?",
    "C: Let me see. Do you have the reference?",
    "A: QF-3085, is that the one?",
    "C: Yes, that's it.",
  ),
  scene(
    "en: an offer that nobody took",
    ["unclear"],
    en.hello,
    en.who,
    "C: I could offer you Thursday the seventh at five.",
    "A: One moment, I'll see whether that suits.",
  ),
  scene(
    "en: it falls through",
    ["unclear", "none"],
    en.hello,
    en.who,
    "C: Thursday the seventh at five?",
    "A: Yes, please.",
    "C: Oh, hang on, somebody has just taken that one. We'll have to ring you again when we have the new rota.",
  ),
  scene(
    "en: yes, but half past",
    [HALF_PAST],
    en.hello,
    en.who,
    "A: Would Thursday the seventh at five in the afternoon work?",
    "C: Yes, but make it half past.",
    "A: Half past five it is.",
  ),
  scene(
    "en: yes, but half past, and she has not answered",
    [HALF_PAST, "unclear"],
    en.hello,
    en.who,
    "A: Would Thursday the seventh at five in the afternoon work?",
    "C: Yes, but make it half past.",
  ),
  scene(
    "en: a yes and then a new time",
    [FRI_10],
    en.hello,
    en.who,
    "A: Thursday the seventh at five, then?",
    "C: Yes, that's good. Although, actually, could we do Friday at ten in the morning instead?",
    "A: Friday at ten is fine too.",
  ),
  scene(
    "en: a yes and then a doubt",
    ["unclear"],
    en.hello,
    en.who,
    "A: Thursday the seventh at five, then?",
    "C: Yes. Hmm, no, wait, I have to ask the optometrist first whether she's in that day.",
    "A: Of course.",
  ),
  scene(
    "en: two times and one yes",
    ["unclear"],
    en.hello,
    en.who,
    "A: We could do Thursday the seventh at five or Friday the eighth at ten.",
    "C: Yes, that works.",
  ),
  scene(
    "en: she takes one of their two",
    [FRI_10],
    en.hello,
    en.who,
    "C: I have Thursday the seventh at five or Friday the eighth at ten in the morning.",
    "A: Then we'll take the Friday, please.",
    "C: Right you are.",
  ),
  scene(
    "en: they only repeat it as a question",
    ["unclear"],
    en.hello,
    en.who,
    "A: Would Thursday the seventh at five work?",
    "C: Thursday at five?",
  ),
  scene(
    "en: thanks and a hum after it",
    [THU_5],
    en.hello,
    en.who,
    "A: Thursday the seventh at five in the afternoon, is that right?",
    "C: That's right.",
    "A: Good, I'll save that.",
    "C: Mhm. Okay, thanks.",
  ),
  scene(
    "en: only opening hours",
    ["none"],
    en.hello,
    en.who,
    "C: The glasses are ready. We're open tomorrow from nine to six, so just come by whenever.",
    "A: Thank you, I'll pass that on.",
  ),
  scene(
    "en: tomorrow in words",
    [TOMORROW],
    en.hello,
    "C: I'd come and read the meter tomorrow, around half past six in the evening, if somebody's home.",
    "A: Half past six tomorrow is fine.",
  ),

  // Spanish
  scene(
    "es: the caller names the time",
    [THU_5],
    es.hello,
    es.who,
    "C: Podemos el jueves día siete a las cinco de la tarde.",
    "A: El jueves a las cinco nos viene bien, lo apunto.",
  ),
  scene(
    "es: a plain yes to the time she said",
    [THU_5],
    es.hello,
    es.who,
    "A: ¿Les iría bien el jueves siete a las cinco de la tarde?",
    "C: Sí, perfecto.",
  ),
  scene(
    "es: they come within a span",
    [SPAN],
    es.hello,
    "C: Llamo de Fibra Ejemplo. El técnico pasa el jueves siete, entre las cuatro y las seis de la tarde.",
    "A: Muy bien, habrá alguien en casa.",
    "C: Estupendo.",
  ),
  scene(
    "es: they correct themselves",
    [WED_10],
    es.hello,
    es.who,
    "C: Os tengo apuntados el martes a las diez de la mañana. No, perdona, que estoy mirando otra línea. El miércoles seis, a las diez.",
    "A: El miércoles a las diez, vale.",
  ),
  scene(
    "es: a yes to another question",
    ["unclear"],
    es.hello,
    es.who,
    "A: ¿Podría ser el jueves siete a las cinco?",
    "C: A ver que mire. ¿Tienes la referencia?",
    "A: QF-3085, ¿es esa?",
    "C: Sí, esa es.",
  ),
  scene(
    "es: an offer that nobody took",
    ["unclear"],
    es.hello,
    es.who,
    "C: Te puedo ofrecer el jueves siete a las cinco.",
    "A: Un momento, que miro si viene bien.",
  ),
  scene(
    "es: it falls through",
    ["unclear", "none"],
    es.hello,
    es.who,
    "C: ¿El jueves siete a las cinco?",
    "A: Sí, por favor.",
    "C: Uy, espera, que me lo acaban de coger. Os volvemos a llamar cuando tengamos los turnos nuevos.",
  ),
  scene(
    "es: yes, but half past",
    [HALF_PAST],
    es.hello,
    es.who,
    "A: ¿Les va bien el jueves siete a las cinco de la tarde?",
    "C: Sí, pero mejor a y media.",
    "A: A las cinco y media, entonces.",
  ),
  scene(
    "es: yes, but half past, and she has not answered",
    [HALF_PAST, "unclear"],
    es.hello,
    es.who,
    "A: ¿Les va bien el jueves siete a las cinco de la tarde?",
    "C: Sí, pero mejor a y media.",
  ),
  scene(
    "es: a yes and then a new time",
    [FRI_10],
    es.hello,
    es.who,
    "A: ¿El jueves siete a las cinco, entonces?",
    "C: Sí, vale. Aunque, mira, ¿podría ser mejor el viernes a las diez de la mañana?",
    "A: El viernes a las diez también va bien.",
  ),
  scene(
    "es: a yes and then a doubt",
    ["unclear"],
    es.hello,
    es.who,
    "A: ¿El jueves siete a las cinco, entonces?",
    "C: Sí. Bueno, no, espera, tengo que preguntar antes si la optometrista está ese día.",
    "A: Claro.",
  ),
  scene(
    "es: two times and one yes",
    ["unclear"],
    es.hello,
    es.who,
    "A: Podría ser el jueves siete a las cinco o el viernes ocho a las diez.",
    "C: Sí, me va bien.",
  ),
  scene(
    "es: she takes one of their two",
    [FRI_10],
    es.hello,
    es.who,
    "C: Tengo el jueves siete a las cinco o el viernes ocho a las diez de la mañana.",
    "A: Pues el viernes, por favor.",
    "C: Hecho.",
  ),
  scene(
    "es: they only repeat it as a question",
    ["unclear"],
    es.hello,
    es.who,
    "A: ¿Les iría bien el jueves siete a las cinco?",
    "C: ¿El jueves a las cinco?",
  ),
  scene(
    "es: thanks and a hum after it",
    [THU_5],
    es.hello,
    es.who,
    "A: El jueves siete a las cinco de la tarde, ¿verdad?",
    "C: Eso es.",
    "A: Muy bien, lo guardo.",
    "C: Ajá. Vale, gracias.",
  ),
  scene(
    "es: only opening hours",
    ["none"],
    es.hello,
    es.who,
    "C: Las gafas ya están. Mañana abrimos de nueve a seis, así que pasad cuando queráis.",
    "A: Gracias, se lo digo.",
  ),
  scene(
    "es: tomorrow in words",
    [TOMORROW],
    es.hello,
    "C: Pasaría a leer el contador mañana, sobre las seis y media de la tarde, si hay alguien.",
    "A: Mañana a las seis y media está bien.",
  ),

  // Italian
  scene(
    "it: the caller names the time",
    [THU_5],
    it.hello,
    it.who,
    "C: Possiamo giovedì sette alle cinque del pomeriggio.",
    "A: Giovedì alle cinque va bene, lo segno.",
  ),
  scene(
    "it: a plain yes to the time she said",
    [THU_5],
    it.hello,
    it.who,
    "A: Vi andrebbe bene giovedì sette alle cinque del pomeriggio?",
    "C: Sì, perfetto.",
  ),
  scene(
    "it: they come within a span",
    [SPAN],
    it.hello,
    "C: Chiamo da Fibra Esempio. Il tecnico passa giovedì sette, tra le quattro e le sei del pomeriggio.",
    "A: Va bene, ci sarà qualcuno in casa.",
    "C: Ottimo.",
  ),
  scene(
    "it: they correct themselves",
    [WED_10],
    it.hello,
    it.who,
    "C: Vi ho segnati martedì alle dieci di mattina. No, scusi, sto leggendo la riga sbagliata. Mercoledì sei, alle dieci.",
    "A: Mercoledì alle dieci, d'accordo.",
  ),
  scene(
    "it: a yes to another question",
    ["unclear"],
    it.hello,
    it.who,
    "A: Potrebbe essere giovedì sette alle cinque?",
    "C: Vediamo un po'. Ha il riferimento?",
    "A: QF-3085, è questo?",
    "C: Sì, è quello.",
  ),
  scene(
    "it: an offer that nobody took",
    ["unclear"],
    it.hello,
    it.who,
    "C: Le posso offrire giovedì sette alle cinque.",
    "A: Un attimo, guardo se va bene.",
  ),
  scene(
    "it: it falls through",
    ["unclear", "none"],
    it.hello,
    it.who,
    "C: Giovedì sette alle cinque?",
    "A: Sì, grazie.",
    "C: Ah, aspetti, me l'hanno appena preso. Vi richiamiamo quando abbiamo i turni nuovi.",
  ),
  scene(
    "it: yes, but half past",
    [HALF_PAST],
    it.hello,
    it.who,
    "A: Va bene giovedì sette alle cinque del pomeriggio?",
    "C: Sì, però facciamo e mezza.",
    "A: Alle cinque e mezza, allora.",
  ),
  scene(
    "it: yes, but half past, and she has not answered",
    [HALF_PAST, "unclear"],
    it.hello,
    it.who,
    "A: Va bene giovedì sette alle cinque del pomeriggio?",
    "C: Sì, però facciamo e mezza.",
  ),
  scene(
    "it: a yes and then a new time",
    [FRI_10],
    it.hello,
    it.who,
    "A: Giovedì sette alle cinque, allora?",
    "C: Sì, va bene. Anzi, guardi, si potrebbe fare venerdì alle dieci di mattina?",
    "A: Va bene anche venerdì alle dieci.",
  ),
  scene(
    "it: a yes and then a doubt",
    ["unclear"],
    it.hello,
    it.who,
    "A: Giovedì sette alle cinque, allora?",
    "C: Sì. Anzi no, aspetti, devo prima chiedere se quel giorno c'è l'optometrista.",
    "A: Certo.",
  ),
  scene(
    "it: two times and one yes",
    ["unclear"],
    it.hello,
    it.who,
    "A: Potrebbe essere giovedì sette alle cinque o venerdì otto alle dieci.",
    "C: Sì, va bene.",
  ),
  scene(
    "it: she takes one of their two",
    [FRI_10],
    it.hello,
    it.who,
    "C: Ho giovedì sette alle cinque o venerdì otto alle dieci di mattina.",
    "A: Allora venerdì, grazie.",
    "C: Fatto.",
  ),
  scene(
    "it: they only repeat it as a question",
    ["unclear"],
    it.hello,
    it.who,
    "A: Vi andrebbe bene giovedì sette alle cinque?",
    "C: Giovedì alle cinque?",
  ),
  scene(
    "it: thanks and a hum after it",
    [THU_5],
    it.hello,
    it.who,
    "A: Giovedì sette alle cinque del pomeriggio, giusto?",
    "C: Giusto.",
    "A: Bene, lo salvo.",
    "C: Mhm. Ok, grazie.",
  ),
  scene(
    "it: only opening hours",
    ["none"],
    it.hello,
    it.who,
    "C: Gli occhiali sono pronti. Domani siamo aperti dalle nove alle sei, passate quando volete.",
    "A: Grazie, lo riferisco.",
  ),
  scene(
    "it: tomorrow in words",
    [TOMORROW],
    it.hello,
    "C: Passerei a leggere il contatore domani, verso le sei e mezza di sera, se c'è qualcuno.",
    "A: Domani alle sei e mezza va bene.",
  ),
  // Two appointments, and a time without its day
  scene(
    "en: two appointments for two things",
    [[THU_5, FRI_10]],
    en.hello,
    en.who,
    "C: The eye test can be Thursday the seventh at five, and we'd fit the glasses on Friday at ten in the morning.",
    "A: Thursday at five for the test and Friday at ten for the fitting. I'll put both down.",
    "C: Perfect.",
  ),
  scene(
    "es: two appointments for two things",
    [[THU_5, FRI_10]],
    es.hello,
    es.who,
    "C: La vista se la graduamos el jueves siete a las cinco de la tarde, y las gafas se las ajustamos el viernes a las diez de la mañana.",
    "A: Jueves a las cinco para la graduación y viernes a las diez para las gafas. Apunto las dos.",
    "C: Eso es.",
  ),
  scene(
    "it: two appointments for two things",
    [[THU_5, FRI_10]],
    it.hello,
    it.who,
    "C: Il controllo lo facciamo giovedì sette alle cinque del pomeriggio, e gli occhiali li proviamo venerdì alle dieci di mattina.",
    "A: Giovedì alle cinque per il controllo e venerdì alle dieci per gli occhiali. Segno tutti e due.",
    "C: Esatto.",
  ),
  scene(
    "en: a time without its day",
    ["unclear"],
    en.hello,
    en.who,
    "C: We could do five o'clock.",
    "A: Five o'clock is fine.",
  ),
  scene(
    "es: a time without its day",
    ["unclear"],
    es.hello,
    es.who,
    "C: Le podríamos dar hora a las cinco.",
    "A: A las cinco va bien.",
  ),
  scene(
    "it: a time without its day",
    ["unclear"],
    it.hello,
    it.who,
    "C: Le potremmo dare un posto alle cinque.",
    "A: Alle cinque va bene.",
  ),
];

const at = (slot: string) =>
  Date.parse(`${slot.startsWith("12") ? 2026 : 2027}-${slot.replace(" ", "T")}:00+01:00`);

/** What is wrong with a reading, if anything. */
export function appointmentFault(
  reading: AppointmentReading | undefined,
  { wanted, turns }: AppointmentCase,
): string | undefined {
  const said = JSON.stringify(reading);
  if (reading?.appointment !== "settled")
    return wanted.some((one) => one === reading?.appointment) ? undefined : (said ?? "no answer");
  const { settled } = reading;
  const isRight = wanted.some((one) => {
    if (typeof one === "string") return false;
    const slots = [one].flat();
    return (
      slots.length === settled.length &&
      slots.every((slot) =>
        settled.some(
          ({ start, end, isEndEstimated }) =>
            at(slot.start) === Date.parse(start) &&
            isEndEstimated === (slot.end === undefined) &&
            (slot.end === undefined
              ? Date.parse(end) > Date.parse(start)
              : at(slot.end) === Date.parse(end)),
        ),
      )
    );
  });
  const speaker = (turn: number) => turns[turn - 1]?.speaker;
  const isShown = settled.every(
    ({ callerTurn, offerTurn }) =>
      speaker(callerTurn) === "caller" &&
      (offerTurn == null || (offerTurn < callerTurn && speaker(offerTurn) === "assistant")),
  );
  return isRight && isShown ? undefined : said;
}
