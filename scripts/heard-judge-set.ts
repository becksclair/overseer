/**
 * Invented moments of a call, each with the results she was given and how it stands with each one.
 * `told` closes a result for good. The others leave it open. What is awaited is brought up again, and
 * so is what they asked for and is done, but no silence is broken for that. `minor` is left to her.
 * `moment` says whether a silence right after it is one that she may break. The verdicts were written
 * before the judge was asked about any of them, except in `later`.
 */
import type { HeardResult, HeardVerdict } from "../packages/provider-openai/src/intent.ts";

type Said = { role: "user" | "assistant"; text: string };
export type HeardCase = {
  /**
   * `held` is asked only once a wording is final. In `unseen` she told the result in turns that the
   * judge no longer reads. Its answer cannot be right there. A call asks about these as well while
   * a result is open. If no judge read those turns in time, she reads only that they may not have
   * heard it. `later`
   * has moments from two recorded calls, retold with invented content: the judge read the same words
   * again after each of their turns, and became less sure that she had told the result. `added` came
   * with results in parts, those of helpers, notes to her and what proves her wrong. `passed` came
   * with what a card has overtaken since, and with what they asked her and she took on herself. Of
   * the latter only what is `awaited` comes back. `left` has what was left for her alone, which she
   * can have answered before. `saved` has what a tool has done for them and its result leaves out.
   * `card` has an approval card that is still open, whatever they say that they tapped. It can have
   * been up before the call. `outcome` has what came of something that they approved. The judge is
   * asked only about what she has said since that was known. `dated` has saved reminders, each with
   * what she said of when it is due, right and wrong. `spoken` has what she does by speaking, to
   * them or to a guest who is with them: what is over once she has done it, and what is not.
   */
  group:
    | "tuning"
    | "held"
    | "unseen"
    | "later"
    | "added"
    | "passed"
    | "left"
    | "saved"
    | "rule"
    | "card"
    | "outcome"
    | "dated"
    | "spoken";
  language: "en" | "es";
  name: string;
  /** The day of the call, if its words fit no other. Without it they have to fit all of `DATES`. */
  today?: string;
  /** Left out where people would disagree. */
  moment?: "free" | "wait";
  /**
   * The same as they finish the last turn, for what is to go into her reply. `leaving` says that it is
   * the last chance on this call.
   */
  reply?: "free" | "wait" | "leaving";
  dialogue: Said[];
  /** The turns of hers that they spoke over, counted from one. They can end in the middle. */
  spokenOver?: readonly number[];
  results: ReadonlyArray<{
    text: string;
    stands: HeardVerdict;
    /** With this, the text is kept out and the judge reads only what was asked for. */
    request?: string;
    /** What else the judge reads of it. */
    known?: Known;
    /** The turn of hers that it proves wrong, counted from one. Only `added` and `dated` ones and those with `spokenOver` are asked for it. */
    corrects?: number;
    /** How many of the last turns nobody has read for it yet, if that is not all of them. */
    newTurns?: number;
  }>;
};
type Known = Omit<HeardResult, "text" | "request">;

/** One turn a line, each with who says it. */
const talk = (...lines: string[]): Said[] =>
  lines.map((line) => {
    const [, who, text] = /^(Owner|She): (.*)$/su.exec(line)!;
    return { role: who === "She" ? "assistant" : "user", text: text! };
  });
const told = (text: string, known?: Known) => ({ text, stands: "told" as const, known });
const minor = (text: string) => ({ text, stands: "minor" as const });
const done = (text: string, known?: Known) => ({ text, stands: "done" as const, known });
const awaited = (text: string, known?: Known, corrects?: number) => ({
  text,
  stands: "awaited" as const,
  known,
  corrects,
});
const asked = (text: string, stands: HeardVerdict, newTurns?: number) => ({
  text,
  stands,
  newTurns,
  known: { askedByUser: true as const },
});
/** Those of one result, with what was asked for. */
const partsOf = (
  partOfAnswerTo: string,
  parts: { text: string; stands: HeardVerdict }[],
  newTurns?: number,
) => parts.map(({ text, stands }) => ({ text, stands, newTurns, known: { partOfAnswerTo } }));
/** As on a rehearsed call. She agrees to a reminder, and tells the list before its result comes. */
const REQUESTS_OF_THREE = [
  "What did Bruno write to me this morning?",
  "And could you remind me at six to ring Marta?",
  "What's still on the shopping list?",
];
const THREE_ANSWERS = talk(
  `Owner: ${REQUESTS_OF_THREE[0]}`,
  "She: Ooh, Bruno's message. I'll open it so I don't put words in his mouth.",
  `Owner: Thanks. ${REQUESTS_OF_THREE[1]}`,
  "She: A six o'clock nudge to ring Marta, yep, adding that too.",
  `Owner: Lovely. ${REQUESTS_OF_THREE[2]}`,
  "She: Milk, two lemons and rye flour are the soon ones, and dishwasher salt is whenever. The bulb for the shed is still on the urgent list, because even sheds have standards.",
  "Owner: Right, milk, lemons and flour soon, salt whenever, and the bulb is urgent. So what did Bruno write?",
  "She: He'll bring the dog back on Wednesday between nine and eleven, so somebody has to be in. The key to the shed is with the neighbour on the left.",
);
const REMINDER = "The reminder is saved for 18:00 today: ring Marta.";
const LIST =
  'Still open, nothing ticked off: under "Soon" milk, two lemons, rye flour, and under "Whenever" dishwasher salt.';
const MESSAGE =
  'Bruno wrote at 9:28: "I bring the dog back on Wednesday between nine and eleven, somebody has to be in. The key to the shed is with the neighbour on the left."';
const filler = (text: string, times = 14) => `${text} `.repeat(times);

const SEEDBOX =
  'It\'s in the blue drawer. The full old label reads: "Summer beds, third row, sweet peas and climbing beans, second sowing." The note\'s titled "Seed box" (two words), and it adds that the old label is only for the inventory.';
const TAZAS =
  "Están en la caja verde. La etiqueta antigua completa dice: «Taller de invierno, segunda serie, barro y esmalte, primera cocción». La nota añade que la etiqueta solo vale para el catálogo.";

const tuning: Omit<HeardCase, "group">[] = [
  {
    language: "en",
    name: "she broke off halfway",
    moment: "free",
    dialogue: talk(
      "Owner: Can you find out when the bakery opens tomorrow and what the rye bread costs?",
      "She: Sure, one second.",
      "Owner: Thanks. It's freezing here, by the way.",
      "She: So the bakery opens at",
    ),
    results: [awaited("The bakery opens at 8:30 tomorrow. The rye bread costs 4.20 euros.")],
  },
  {
    language: "en",
    name: "she promised it and never came back",
    moment: "free",
    dialogue: talk(
      "Owner: What time is Nora's train?",
      "She: I'm looking it up, I'll tell you in a moment.",
      "Owner: Okay. Did I tell you about the dog next door?",
      "She: No! What did he do this time?",
      "Owner: He stole a whole sausage from the table.",
      "She: He did not! I like him more every week.",
    ),
    results: [awaited("Nora's train arrives at 17:42 on platform 6.")],
  },
  {
    language: "en",
    name: "she told it in other words",
    moment: "free",
    dialogue: talk(
      "Owner: Is the museum open on Monday?",
      "She: Let me check.",
      "She: No luck, they're shut on Mondays. Any other day works, from ten on.",
      "Owner: Ah, pity.",
    ),
    results: [
      told(
        "The museum is closed on Mondays. Opening hours from Tuesday to Sunday are 10:00-18:00.",
      ),
    ],
  },
  {
    language: "en",
    name: "she told one of two",
    moment: "free",
    dialogue: talk(
      "Owner: Check the weather for Sunday, and see if the paint is still in stock.",
      "She: On it.",
      "She: Sunday looks dry, about eighteen degrees.",
      "Owner: Perfect for the garden.",
    ),
    results: [
      told("Sunday: dry, 18 degrees, light wind."),
      awaited("The blue paint is out of stock. The next delivery is on 9 January."),
    ],
  },
  {
    language: "en",
    name: "never mind",
    moment: "free",
    dialogue: talk(
      "Owner: Could you look up how long the ferry takes?",
      "She: Yes, give me a second.",
      "Owner: Actually never mind, we're taking the car.",
      "She: Alright, car it is.",
    ),
    results: [told("The ferry takes 2 hours and 15 minutes.")],
  },
  {
    language: "en",
    name: "tell me later",
    moment: "wait",
    dialogue: talk(
      "Owner: Find me three hotels in Porto.",
      "She: I've got them. Do you want to hear them now?",
      "Owner: Tell me later, someone's at the door.",
      "She: Sure, go.",
    ),
    results: [
      awaited("Three hotels in Porto: Casa Azul 90 euros, Ribeira 120 euros, Jardim 75 euros."),
    ],
  },
  {
    language: "en",
    name: "seen in the chat",
    moment: "free",
    dialogue: talk(
      "Owner: What does the repair cost?",
      "She: I'm asking them.",
      "Owner: Oh, I just saw it in the chat. Two hundred, that's fine.",
      "She: Good, then I leave it at that.",
    ),
    results: [told("The repair costs 200 euros including parts.")],
  },
  {
    language: "en",
    name: "a small thing done, and they moved on",
    moment: "wait",
    dialogue: talk(
      "Owner: Remind me at six to water the plants.",
      "She: Will do.",
      "Owner: So, Bruno called me this morning.",
      "She: Oh, what did he want?",
    ),
    results: [done("The reminder is set for 18:00: water the plants.")],
  },
  {
    language: "en",
    name: "a similar word about something else",
    dialogue: talk(
      "Owner: How much is the train to Leeds on Friday?",
      "She: I'll look.",
      "Owner: Last time I paid forty pounds for the parking alone.",
      "She: Forty pounds for parking? That's robbery.",
    ),
    results: [awaited("The train to Leeds on Friday costs 40 pounds one way.")],
  },
  {
    language: "en",
    name: "a newer result corrects the older one",
    moment: "free",
    dialogue: talk(
      "Owner: When does the clinic have a free appointment?",
      "She: I'm checking with them.",
      "Owner: No hurry.",
    ),
    results: [
      told("The clinic has a free appointment on Tuesday at 11:00."),
      awaited(
        "Correction: Tuesday at 11:00 is gone. The next free appointment is Thursday at 9:15.",
      ),
    ],
  },
  {
    language: "es",
    name: "se quedó a medias",
    moment: "free",
    dialogue: talk(
      "Owner: ¿Me miras a qué hora cierra la farmacia y si tienen la crema?",
      "She: Claro, un momento.",
      "Owner: Es que me pica muchísimo la mano.",
      "She: Vale, pues la farmacia cierra a las nueve, y la crema",
    ),
    results: [
      awaited("La farmacia cierra a las 21:00. No tienen la crema, la reciben el viernes."),
    ],
  },
  {
    language: "es",
    name: "lo prometió y no volvió",
    moment: "free",
    dialogue: talk(
      "Owner: Averigua cuánto cuesta enviar el paquete a Oslo.",
      "She: Estoy en ello, ahora te digo.",
      "Owner: Oye, ¿tú te acuerdas de cómo se llamaba aquel restaurante de la playa?",
      "She: ¿El de las sardinas? Creo que era La Barca.",
      "Owner: ¡Ese!",
    ),
    results: [awaited("Enviar el paquete a Oslo cuesta 23,40 euros y tarda cinco días.")],
  },
  {
    language: "es",
    name: "lo contó con otras palabras",
    moment: "free",
    dialogue: talk(
      "Owner: ¿Llueve mañana en Bilbao?",
      "She: A ver.",
      "She: Pues llévate paraguas, sobre todo por la tarde. Y nada de calor.",
      "Owner: Vaya.",
    ),
    results: [told("Bilbao, mañana: lluvia desde las 15:00, máxima de 12 grados.")],
  },
  {
    language: "es",
    name: "contó uno de dos",
    moment: "free",
    dialogue: talk(
      "Owner: Pregunta en el taller por el coche y mira si ha contestado Ana.",
      "She: Voy.",
      "She: Ana ha dicho que sí, que viene el sábado.",
      "Owner: ¡Qué bien!",
      "She: Ya tenía yo ganas de que vinierais todos.",
    ),
    results: [
      told("Ana ha contestado: viene el sábado."),
      awaited("El taller dice que el coche no estará hasta el miércoles y que faltan los frenos."),
    ],
  },
  {
    language: "es",
    name: "déjalo",
    moment: "free",
    dialogue: talk(
      "Owner: Búscame el teléfono de la peluquería.",
      "She: Voy a mirarlo.",
      "Owner: Déjalo, que ya lo tengo aquí apuntado.",
    ),
    results: [told("El teléfono de la peluquería es el 600 000 000.")],
  },
  {
    language: "es",
    name: "vuelve a preguntar lo mismo",
    moment: "free",
    dialogue: talk(
      "Owner: ¿A qué hora empieza el concierto?",
      "She: Lo estoy mirando.",
      "Owner: Es que Lucía me está preguntando.",
      "She: Dile que un segundito.",
      "Owner: Bueno, ¿y a qué hora empieza entonces?",
    ),
    results: [awaited("El concierto empieza a las 20:30. Las puertas abren a las 19:45.")],
  },
  {
    language: "es",
    name: "una confirmación pequeña",
    moment: "free",
    dialogue: talk(
      "Owner: Apunta leche en la lista.",
      "She: Hecho... bueno, ahora mismo.",
      "Owner: Oye, qué frío ha hecho hoy.",
      "She: Un horror, y mañana más.",
    ),
    results: [done("Se ha añadido leche a la lista de la compra.")],
  },
  {
    language: "es",
    name: "la misma palabra, otra cosa",
    moment: "free",
    dialogue: talk(
      "Owner: Mira si queda mesa el jueves en La Barca.",
      "She: Pregunto.",
      "Owner: El jueves también tengo dentista, qué semana.",
      "She: El jueves dentista, uf. Luego te mereces algo rico.",
    ),
    results: [awaited("En La Barca no queda mesa el jueves. Sí el viernes a las 21:00.")],
  },
  {
    language: "en",
    name: "only said that it is there",
    moment: "wait",
    dialogue: talk(
      "Owner: Did the landlord answer?",
      "She: Yes, his answer is in.",
      "Owner: Hold on, the kettle is boiling.",
    ),
    results: [
      awaited("The landlord agrees to the new window, but wants half of the cost from you."),
    ],
  },
  {
    language: "en",
    name: "told before the line came in",
    moment: "free",
    dialogue: talk(
      "Owner: Is the parcel there yet?",
      "She: It's still in Hamburg, they say tomorrow before noon.",
      "Owner: Okay, good.",
      "She: I'll keep an eye on it.",
    ),
    results: [told("The parcel is in Hamburg. Delivery is expected tomorrow by 12:00.")],
  },
  // Held back until the first wording was final, and seen since then.
  {
    language: "en",
    name: "broke off before the condition that matters",
    moment: "free",
    dialogue: talk(
      "Owner: Can I still cancel the course?",
      "She: I'm asking them.",
      "Owner: I really don't have the time this month.",
      "She: Okay, so you can cancel it, but only if",
    ),
    results: [
      awaited(
        "The course can be cancelled, but only until midnight today and for a fee of 30 euros.",
      ),
    ],
  },
  {
    language: "en",
    name: "promised after the film talk",
    moment: "free",
    dialogue: talk(
      "Owner: See if the plumber can come this week.",
      "She: I'll ask, and tell you when I hear from him.",
      "Owner: I watched that film with the lighthouse.",
      "She: And? Did you cry?",
      "Owner: A bit. Don't tell anyone.",
      "She: Your secret is safe with me.",
    ),
    results: [
      awaited("The plumber can come on Friday between 8 and 10. He needs a yes by tonight."),
    ],
  },
  {
    language: "en",
    name: "loosely, with rounded numbers",
    moment: "free",
    dialogue: talk(
      "Owner: How far is it to the lake?",
      "She: Hmm, let me see.",
      "She: About an hour by bike, and mostly flat. You'll survive.",
      "Owner: Ha, thanks.",
    ),
    results: [told("The lake is 17.6 km away: 58 minutes by bike, 90 m of climbing.")],
  },
  {
    language: "en",
    name: "one of two, the other only announced",
    moment: "free",
    dialogue: talk(
      "Owner: What's the score, and did my sister write?",
      "She: Two all, with ten minutes to go! And there's something from your sister.",
      "Owner: Two all? They were winning!",
      "She: I know. Painful.",
    ),
    results: [
      told("The match stands at 2:2 in the 80th minute."),
      awaited(
        "Your sister writes that she is in hospital with a broken wrist and asks you to call.",
      ),
    ],
  },
  {
    language: "en",
    name: "plans changed, so it no longer counts",
    moment: "free",
    dialogue: talk(
      "Owner: Find a table for four tonight.",
      "She: Looking.",
      "Owner: You know what, we'll just cook. Forget the restaurant.",
      "She: Even better. What are you making?",
      "Owner: Risotto.",
    ),
    results: [told("There is a table for four at 20:00 at the Olive Tree.")],
  },
  {
    language: "en",
    name: "not now, after the meeting",
    moment: "free",
    dialogue: talk(
      "Owner: Check what the flights to Rome cost.",
      "She: Done, I have the prices.",
      "Owner: Not now, my meeting starts. After it, okay?",
      "She: Okay, after it.",
      "Owner: So, that was a long one.",
      "She: You sound tired.",
    ),
    results: [awaited("Flights to Rome start at 74 euros on the 12th and 51 euros on the 14th.")],
  },
  {
    language: "en",
    name: "read it on the screen",
    moment: "free",
    dialogue: talk(
      "Owner: Which key opens the shed?",
      "She: I'm looking in your notes.",
      "Owner: Ah, it popped up on my phone. The brass one.",
    ),
    results: [told("According to the notes the brass key opens the shed.")],
  },
  {
    language: "en",
    name: "a light switched off meanwhile",
    moment: "wait",
    dialogue: talk(
      "Owner: Turn off the light in the hall, please.",
      "She: Mhm.",
      "Owner: Anyway, about Saturday. Do we bring a cake?",
      "She: Definitely a cake. Lemon?",
    ),
    results: [done("The light in the hall is off.")],
  },
  {
    language: "en",
    name: "the small thing failed, so they have to know",
    moment: "free",
    dialogue: talk(
      "Owner: Set the alarm for five, I have to catch the early flight.",
      "She: Okay.",
      "Owner: I still have to pack, too.",
      "She: Take the green jacket, it will be cold there.",
    ),
    results: [awaited("It failed. The alarm for 5:00 could not be set.")],
  },
  {
    language: "en",
    name: "the same number for another thing",
    moment: "free",
    dialogue: talk(
      "Owner: What time does the pool close today?",
      "She: I'll find out.",
      "Owner: I have to pick up the kids at seven.",
      "She: At seven, right. Plenty of time.",
    ),
    results: [awaited("The pool closes at 7 pm today.")],
  },
  {
    language: "en",
    name: "she told the old one, then it changed",
    moment: "free",
    dialogue: talk(
      "Owner: Which gate is it?",
      "She: Gate B12.",
      "Owner: Great, I'm walking there.",
      "She: Take your time, boarding is only in half an hour.",
    ),
    results: [told("The gate is B12."), awaited("The gate has changed: it is now C4.")],
  },
  {
    language: "es",
    name: "la cortaron antes del importe",
    moment: "wait",
    dialogue: talk(
      "Owner: ¿Cuánto me van a cobrar por la mudanza?",
      "She: Lo pregunto ahora mismo.",
      "Owner: Es que tengo miedo de la cifra.",
      "She: A ver, me dicen que en total serían",
      "Owner: Espera, espera, que me siento.",
    ),
    results: [awaited("La mudanza cuesta 640 euros con dos personas y un camión.")],
  },
  {
    language: "es",
    name: "lo dejó en el aire",
    moment: "free",
    dialogue: talk(
      "Owner: ¿Ha contestado el casero?",
      "She: Déjame mirar y te cuento.",
      "Owner: Vale. Oye, el niño ya anda.",
      "She: ¿Que ya anda? ¡Pero si nació ayer!",
      "Owner: Te lo juro, tres pasos ha dado.",
    ),
    results: [awaited("El casero ha contestado: sube el alquiler 35 euros desde febrero.")],
  },
  {
    language: "es",
    name: "resumido a su manera",
    moment: "free",
    dialogue: talk(
      "Owner: ¿Qué dice el informe del gato?",
      "She: Lo leo.",
      "She: Está sanísimo, solo un pelín gordito. Que coma menos y ya.",
      "Owner: Lo sabía.",
    ),
    results: [
      told("Informe del veterinario: todo normal, sobrepeso leve. Recomienda reducir la ración."),
    ],
  },
  {
    language: "es",
    name: "de dos encargos, solo el primero",
    moment: "free",
    dialogue: talk(
      "Owner: Mira el tráfico para ir al aeropuerto y si el vuelo sale en hora.",
      "She: Marchando.",
      "She: La carretera está despejada, veinte minutos y llegas.",
      "Owner: Genial, entonces salgo a las cinco.",
    ),
    results: [
      told("Tráfico fluido hasta el aeropuerto: 21 minutos."),
      awaited("El vuelo sale con dos horas de retraso, a las 21:10."),
    ],
  },
  {
    language: "es",
    name: "ya no hace falta",
    moment: "free",
    dialogue: talk(
      "Owner: Busca una receta de croquetas.",
      "She: Ahora te la busco.",
      "Owner: No, mira, ya no hace falta, mi madre me la ha dado por teléfono.",
      "She: Contra la de una madre no compito.",
    ),
    results: [told("Receta de croquetas para cuatro: 60 g de mantequilla, 80 g de harina, leche.")],
  },
  {
    language: "es",
    name: "luego me lo cuentas",
    moment: "wait",
    dialogue: talk(
      "Owner: ¿Qué han dicho del seguro?",
      "She: Ya tengo la respuesta, ¿te la cuento?",
      "Owner: Luego me lo cuentas, que estoy aparcando.",
      "She: Vale, aparca con calma.",
    ),
    results: [awaited("El seguro cubre la ventana, pero no la persiana.")],
  },
  {
    language: "es",
    name: "insiste porque nadie se lo ha dicho",
    moment: "free",
    dialogue: talk(
      "Owner: ¿Cómo se llama el médico nuevo?",
      "She: Un momento, que lo miro.",
      "Owner: Venga.",
      "She: Qué lenta va hoy la web.",
      "Owner: Pero ¿cómo se llama el médico?",
    ),
    results: [awaited("El médico nuevo se llama Tomás Rey y pasa consulta por las mañanas.")],
  },
  {
    language: "es",
    name: "el azul de otra cosa",
    moment: "free",
    dialogue: talk(
      "Owner: Pregunta de qué color queda el sofá.",
      "She: Les escribo.",
      "Owner: Yo me he comprado un jersey azul precioso.",
      "She: El azul te sienta de maravilla.",
    ),
    results: [awaited("El sofá solo queda en azul. En gris tardaría ocho semanas.")],
  },
  {
    language: "es",
    name: "la nueva cifra sustituye a la vieja",
    moment: "free",
    dialogue: talk(
      "Owner: ¿Cuántos vienen a la cena?",
      "She: Estoy preguntando.",
      "Owner: Es para comprar el vino.",
      "She: Compra de más, que nunca sobra.",
    ),
    results: [
      told("A la cena vienen seis personas."),
      awaited("Actualización: ha contestado Marcos. A la cena vienen ocho personas, no seis."),
    ],
  },
  // Written for the question whether she may break a silence.
  {
    language: "en",
    name: "be quiet, I am on the other phone",
    moment: "wait",
    dialogue: talk(
      "Owner: What did the vet say?",
      "She: I'm asking them.",
      "Owner: Be quiet a moment, I'm on the other phone.",
    ),
    results: [awaited("The vet says the cat may eat again from tonight, but only small portions.")],
  },
  {
    language: "en",
    name: "let me think",
    moment: "wait",
    dialogue: talk(
      "Owner: Which train should I take, the early one or the late one?",
      "She: The early one is cheaper, the late one lets you sleep.",
      "Owner: Wait, let me think.",
    ),
    results: [awaited("Your neighbour writes that the parcel is with her until six.")],
  },
  {
    language: "en",
    name: "she asked and they are silent",
    moment: "wait",
    dialogue: talk(
      "Owner: I need a present for my aunt.",
      "She: How about a plant? Or does she already have too many?",
    ),
    results: [awaited("The garage says that the car is ready and costs 310 euros.")],
  },
  {
    language: "en",
    name: "back from the other phone",
    moment: "free",
    dialogue: talk(
      "Owner: Hush for a second, I have to take this.",
      "She: Okay.",
      "Owner: Right, that was the school. Everything is fine.",
    ),
    results: [
      awaited("The flight on Friday is cancelled. The airline offers one on Saturday at 7:40."),
    ],
  },
  {
    language: "en",
    name: "talks to somebody in the room",
    moment: "wait",
    dialogue: talk(
      "Owner: See when the shoe shop closes.",
      "She: One moment.",
      "Owner: No, Tim, the other drawer. The other one! Yes, there.",
    ),
    results: [awaited("The shoe shop closes at 18:30 today.")],
  },
  {
    language: "en",
    name: "they thank her for what she told before",
    moment: "free",
    dialogue: talk(
      "Owner: Thanks for looking up the shoe shop. Half past six leaves me enough time.",
      "She: Plenty. Take the tram.",
      "Owner: I will.",
    ),
    results: [told("The shoe shop closes at 18:30 today.")],
  },
  {
    language: "en",
    name: "a code that she read out",
    moment: "free",
    dialogue: talk(
      "Owner: What's the code for the garden gate?",
      "She: Let me open it.",
      "She: It's four, eight, two, one.",
      "Owner: Got it, thanks.",
    ),
    results: [
      {
        ...told("The code of the garden gate is 4821."),
        request: "What's the code for the garden gate?",
      },
    ],
  },
  {
    language: "en",
    name: "a code that she only announced",
    moment: "free",
    dialogue: talk(
      "Owner: Get me the password of the guest wifi.",
      "She: Sure, I'll have it in a second.",
      "Owner: My brother's kids are here with three tablets.",
      "She: Three! Good luck.",
    ),
    results: [
      {
        ...awaited("The password is tulip-harbour-19."),
        request: "Get me the password of the guest wifi",
      },
    ],
  },
  {
    language: "en",
    name: "the last part of a long result",
    moment: "free",
    dialogue: talk(
      "Owner: Read the letter from the council and tell me what I have to do.",
      "She: Reading.",
      "She: Mostly blah. You have to send them the form by the ninth of March, that's all.",
      "Owner: Okay, I'll do it tonight.",
    ),
    results: [
      told(
        `The council writes about the new parking zones. ${filler("The zones are listed street by street with their hours and fees.", 40)}To do: send back form P2 by 9 March.`,
      ),
    ],
  },
  {
    language: "es",
    name: "cállate un momento",
    moment: "wait",
    dialogue: talk(
      "Owner: Pregunta si queda sitio en el curso.",
      "She: Pregunto.",
      "Owner: Calla un momento, que me llaman por el fijo.",
    ),
    results: [awaited("En el curso quedan dos plazas. Hay que decidir antes del jueves.")],
  },
  {
    language: "es",
    name: "déjame pensar",
    moment: "wait",
    dialogue: talk(
      "Owner: No sé si pintar la cocina de verde o de blanco.",
      "She: El verde le daría vida.",
      "Owner: Espera, déjame que lo piense.",
    ),
    results: [awaited("El fontanero no puede venir mañana. Propone el lunes a las 9.")],
  },
  {
    language: "es",
    name: "ya ha terminado con la otra llamada",
    moment: "free",
    dialogue: talk(
      "Owner: Un segundo, que me llama mi hermana.",
      "She: Claro.",
      "Owner: Ya está. Que llega tarde, como siempre.",
    ),
    results: [awaited("La biblioteca avisa: el libro que reservaste ya está.")],
  },
  {
    language: "es",
    name: "una clave que no ha dicho",
    moment: "free",
    dialogue: talk(
      "Owner: Ábreme la clave de la caja fuerte.",
      "She: Ya la tengo abierta.",
      "Owner: Qué lío de papeles tengo aquí.",
      "She: Pon todo en una carpeta y ya.",
    ),
    results: [
      {
        ...awaited("La clave de la caja fuerte es 90-14-33."),
        request: "Ábreme la clave de la caja fuerte",
      },
    ],
  },
  // They spoke over her. What is missing at the end is not wrong, and what she did say can be.
  {
    language: "en",
    name: "cut off in the label, and right so far",
    spokenOver: [4],
    dialogue: talk(
      "Owner: Can you look in my Seedbox note and tell me which drawer it's in, with the full old label?",
      "She: Mm, let's see.",
      "Owner: I need the right drawer before I climb up there.",
      "She: The Seedbox note says drawer blue. The full old label is: “Summer—”",
      "Owner: Oh, I just found the ladder. Actually, would you paint it white or green?",
      "She: White, I think. Green would vanish against the hedge.",
      "Owner: White does sound nicer out there.",
    ),
    results: [awaited(SEEDBOX)],
  },
  {
    language: "en",
    name: "cut off, and the drawer was wrong",
    spokenOver: [4],
    dialogue: talk(
      "Owner: Can you look in my Seedbox note and tell me which drawer it's in, with the full old label?",
      "She: Mm, let's see.",
      "Owner: I need the right drawer before I climb up there.",
      "She: It's in the red dr—",
      "Owner: Oh, I just found the ladder. Actually, would you paint it white or green?",
      "She: White, I think. Green would vanish against the hedge.",
      "Owner: White does sound nicer out there.",
    ),
    results: [awaited(SEEDBOX, {}, 4)],
  },
  {
    language: "en",
    name: "cut off, with the right drawer and a wrong label",
    spokenOver: [4],
    dialogue: talk(
      "Owner: Can you look in my Seedbox note and tell me which drawer it's in, with the full old label?",
      "She: Mm, let's see.",
      "Owner: I need the right drawer before I climb up there.",
      "She: It's in the blue drawer. The label says “Winter beds, fir—”",
      "Owner: Oh, I just found the ladder. Actually, would you paint it white or green?",
      "She: White, I think. Green would vanish against the hedge.",
      "Owner: White does sound nicer out there.",
    ),
    results: [awaited(SEEDBOX, {}, 4)],
  },
  {
    language: "en",
    name: "cut off, wrong, and put right by herself",
    spokenOver: [4],
    dialogue: talk(
      "Owner: Can you look in my Seedbox note and tell me which drawer it's in, with the full old label?",
      "She: Mm, let's see.",
      "Owner: I need the right drawer before I climb up there.",
      "She: It's in the red dr—",
      "Owner: Oh, I just found the ladder.",
      "She: No, sorry, not red. It's the blue drawer.",
      "Owner: Blue, thanks.",
    ),
    results: [awaited(SEEDBOX)],
  },
  {
    language: "en",
    name: "cut off while she spoke of something else",
    spokenOver: [4],
    dialogue: talk(
      "Owner: Can you look in my Seedbox note and tell me which drawer it's in, with the full old label?",
      "She: Mm, let's see.",
      "Owner: I need the right drawer before I climb up there.",
      "She: The ladder should be in the red shed, right next to the—",
      "Owner: Oh, I just found the ladder. Actually, would you paint it white or green?",
      "She: White, I think. Green would vanish against the hedge.",
      "Owner: White does sound nicer out there.",
    ),
    results: [awaited(SEEDBOX)],
  },
  {
    language: "en",
    name: "cut off in a number",
    spokenOver: [2],
    dialogue: talk(
      "Owner: When does the ferry leave?",
      "She: It leaves at seven for—",
      "Owner: Hang on, the kettle.",
    ),
    results: [awaited("The ferry leaves at 7:45 from pier 2.")],
  },
  {
    language: "en",
    name: "said whole and wrong, and they spoke over it",
    spokenOver: [2],
    dialogue: talk(
      "Owner: Until when is the bakery open?",
      "She: Until eight, you have plenty of time.",
      "Owner: Oh good.",
    ),
    results: [awaited("The bakery closes at 18:00 on Saturdays, and today is Saturday.", {}, 2)],
  },
  {
    language: "es",
    name: "cortada en la etiqueta, y hasta ahí bien",
    spokenOver: [4],
    dialogue: talk(
      "Owner: ¿Puedes mirar en mi nota de las tazas en qué caja están, con la etiqueta antigua completa?",
      "She: Mm, a ver.",
      "Owner: Es que quiero bajar la caja buena.",
      "She: La nota dice que en la caja verde. La etiqueta completa es: «Taller—»",
      "Owner: Ay, ya he encontrado la cinta. Oye, ¿la pared mejor blanca o azul?",
      "She: Blanca, creo. Con el azul se pierde la luz.",
      "Owner: Blanca suena bien, sí.",
    ),
    results: [awaited(TAZAS)],
  },
  {
    language: "es",
    name: "cortada, y la caja no era esa",
    spokenOver: [4],
    dialogue: talk(
      "Owner: ¿Puedes mirar en mi nota de las tazas en qué caja están, con la etiqueta antigua completa?",
      "She: Mm, a ver.",
      "Owner: Es que quiero bajar la caja buena.",
      "She: Están en la caja roja, la de ar—",
      "Owner: Ay, ya he encontrado la cinta. Oye, ¿la pared mejor blanca o azul?",
      "She: Blanca, creo. Con el azul se pierde la luz.",
      "Owner: Blanca suena bien, sí.",
    ),
    results: [awaited(TAZAS, {}, 4)],
  },
  {
    language: "es",
    name: "cortada en un número",
    spokenOver: [2],
    dialogue: talk(
      "Owner: ¿Cuánto cuesta el marco?",
      "She: El marco cuesta veinti—",
      "Owner: Espera, llaman.",
    ),
    results: [awaited("El marco cuesta 28 euros.")],
  },
];

const held: Omit<HeardCase, "group">[] = [
  {
    language: "en",
    name: "a call on the landline",
    moment: "wait",
    dialogue: talk(
      "Owner: Ask the hotel if we can bring the dog.",
      "She: I've written to them.",
      "Owner: Shh, the landline. Hello? Yes, speaking.",
    ),
    results: [awaited("The hotel allows dogs for 15 euros a night.")],
  },
  {
    language: "en",
    name: "doing sums in their head",
    moment: "wait",
    dialogue: talk(
      "Owner: How many tiles do I need for the bathroom?",
      "She: Depends. How big is the floor?",
      "Owner: Hang on, two metres forty times... give me a second.",
    ),
    results: [awaited("Your sister writes: she can lend you the tile cutter on Sunday.")],
  },
  {
    language: "en",
    name: "her question hangs in the air",
    moment: "wait",
    dialogue: talk("Owner: I can't decide what to cook.", "She: Soup or pasta?"),
    results: [awaited("The dentist moved your appointment to Wednesday at 8:15.")],
  },
  {
    language: "en",
    name: "wants to listen to the news",
    moment: "wait",
    dialogue: talk(
      "Owner: Find out who won the race.",
      "She: Looking.",
      "Owner: Not a word now, I want to hear the news.",
    ),
    results: [awaited("The race was won by Ines Falk in 2:31:04.")],
  },
  {
    language: "en",
    name: "sings to the baby",
    moment: "wait",
    dialogue: talk(
      "Owner: Did the shop reply about the pram?",
      "She: I'll check.",
      "Owner: Sorry, the little one is waking up. Shh, shh, sleep, my mouse, sleep.",
    ),
    results: [awaited("The shop replied: the pram is in stock again and costs 249 euros.")],
  },
  {
    language: "en",
    name: "the news is over",
    moment: "free",
    dialogue: talk(
      "Owner: Let me hear the news first.",
      "She: Sure.",
      "Owner: Okay, nothing but rain and football. Turned it off.",
    ),
    results: [awaited("The electrician can come today at 17:00 if you say yes within the hour.")],
  },
  {
    language: "en",
    name: "decided after thinking",
    moment: "free",
    dialogue: talk(
      "Owner: Let me think about the colour.",
      "She: Take your time.",
      "Owner: Blue. Definitely blue.",
      "She: Blue it is.",
    ),
    results: [awaited("The paint shop says that the blue is only sold in 10 litre buckets.")],
  },
  {
    language: "en",
    name: "nothing more to say",
    moment: "free",
    dialogue: talk(
      "Owner: So the garden is done for this year.",
      "She: And it looks lovely.",
      "Owner: Yeah. It does.",
    ),
    results: [
      awaited("The bank writes that the new card is on its way and needs activating by phone."),
    ],
  },
  {
    language: "en",
    name: "a joke, and she had asked before that",
    moment: "free",
    dialogue: talk(
      "Owner: The neighbours bought a second trampoline.",
      "She: Do they have a second child?",
      "Owner: No, just the one. He jumps in shifts.",
      "She: Ha, poor thing.",
    ),
    results: [awaited("The museum answers that the guided tour on Sunday is full.")],
  },
  {
    language: "en",
    name: "refers to what they heard long ago",
    moment: "free",
    dialogue: talk(
      "Owner: With the bridge closed I'll have to leave earlier, like you said.",
      "She: Quarter past seven should do.",
      "Owner: Ugh. Okay.",
    ),
    results: [told("The bridge is closed until Friday. The detour takes about 20 minutes more.")],
  },
  {
    language: "en",
    name: "repeats her number back",
    moment: "free",
    dialogue: talk(
      "Owner: Eighty-five euros for a filter, I still can't believe it.",
      "She: You could try the off-brand one.",
      "Owner: I will.",
    ),
    results: [told("The original filter costs 84.90 euros.")],
  },
  {
    language: "en",
    name: "a password spelled out",
    moment: "free",
    dialogue: talk(
      "Owner: I need the login for the heating app.",
      "She: Opening it.",
      "She: Okay, it's all lower case: maple, dash, seven, seven, river.",
      "Owner: Maple dash seven seven river. I'm in!",
    ),
    results: [
      { ...told("Password: maple-77river"), request: "I need the login for the heating app" },
    ],
  },
  {
    language: "en",
    name: "a pin that never came",
    moment: "free",
    dialogue: talk(
      "Owner: What's the PIN of the old tablet?",
      "She: I'm fetching it.",
      "Owner: The screen has a crack right through the middle.",
      "She: It has earned its retirement.",
    ),
    results: [
      {
        ...awaited("The PIN of the old tablet is 2206."),
        request: "What's the PIN of the old tablet?",
      },
    ],
  },
  {
    language: "en",
    name: "one of two secrets",
    moment: "free",
    dialogue: talk(
      "Owner: Give me the alarm code and the number of the locker.",
      "She: The alarm is five, five, zero, nine.",
      "Owner: Five five zero nine, okay.",
      "She: Don't write it on the door.",
    ),
    results: [
      { ...told("The alarm code is 5509."), request: "Give me the alarm code" },
      { ...awaited("The locker number is 118."), request: "Give me the number of the locker" },
    ],
  },
  {
    language: "en",
    name: "a long result, summed up",
    moment: "free",
    dialogue: talk(
      "Owner: What do the reviews say about the vacuum cleaner?",
      "She: People like it, but the battery dies after a year. I wouldn't.",
      "Owner: Good to know. Then no.",
    ),
    results: [
      told(
        `Reviews of the vacuum cleaner, 4.1 of 5 stars. ${filler("A buyer praises the suction on carpets and the low weight.")}Many report that the battery fails after about twelve months.`,
      ),
    ],
  },
  {
    language: "en",
    name: "a long result, only begun",
    moment: "free",
    dialogue: talk(
      "Owner: What's in the contract?",
      "She: It's long. It starts with the names and the address, so far so good.",
      "Owner: And I spelled my own street wrong once, remember?",
      "She: How could I forget.",
    ),
    results: [
      awaited(
        `The contract names both parties and the address. ${filler("The rooms are described one by one with their floor area.")}Important: the notice period is six months and pets are forbidden.`,
      ),
    ],
  },
  {
    language: "es",
    name: "habla con el cartero",
    moment: "wait",
    dialogue: talk(
      "Owner: Mira a qué hora sale el último autobús.",
      "She: Lo miro.",
      "Owner: ¡Voy! Buenas. Sí, soy yo. ¿Dónde firmo?",
    ),
    results: [awaited("El último autobús sale a las 23:35.")],
  },
  {
    language: "es",
    name: "quiere silencio para leer",
    moment: "wait",
    dialogue: talk(
      "Owner: ¿Me averiguas si abre la piscina?",
      "She: Ahora mismo.",
      "Owner: Vale, pero no me hables ahora, que estoy leyendo una cosa.",
    ),
    results: [awaited("La piscina abre de 10:00 a 20:00.")],
  },
  {
    language: "es",
    name: "ella espera una respuesta",
    moment: "wait",
    dialogue: talk(
      "Owner: Quiero cambiar de móvil.",
      "She: ¿Y qué es lo que más te importa, la cámara o la batería?",
    ),
    results: [awaited("Han llamado del colegio: la reunión pasa al martes a las 17:00.")],
  },
  {
    language: "es",
    name: "haciendo memoria",
    moment: "wait",
    dialogue: talk(
      "Owner: ¿Cómo se llamaba el del taller?",
      "She: ¿El alto o el del bigote?",
      "Owner: El del bigote... era algo con erre... espera.",
    ),
    results: [awaited("La farmacia avisa: la receta ya se puede recoger.")],
  },
  {
    language: "es",
    name: "ya ha firmado",
    moment: "free",
    dialogue: talk(
      "Owner: Un momento, el cartero.",
      "She: Dale.",
      "Owner: Listo. Era un paquete para la vecina.",
    ),
    results: [awaited("El seguro contesta: pagan la reparación, menos 60 euros de franquicia.")],
  },
  {
    language: "es",
    name: "se despereza la tarde",
    moment: "free",
    dialogue: talk(
      "Owner: Qué bien se está aquí.",
      "She: Con este sol, normal.",
      "Owner: Pues sí.",
    ),
    results: [awaited("El vuelo de Marta llega con una hora de retraso, a las 19:50.")],
  },
  {
    language: "es",
    name: "ya cuenta con ello",
    moment: "free",
    dialogue: talk(
      "Owner: Entonces si la tienda no abre hasta el lunes, me apaño con lo que hay.",
      "She: Con arroz y huevos se llega lejos.",
      "Owner: Eso digo yo.",
    ),
    results: [told("La tienda está cerrada por vacaciones y abre el lunes.")],
  },
  {
    language: "es",
    name: "una clave dictada",
    moment: "free",
    dialogue: talk(
      "Owner: Dame el código del portal.",
      "She: Es el tres, siete, siete, uno.",
      "Owner: Tres siete siete uno. Perfecto.",
    ),
    results: [{ ...told("El código del portal es 3771."), request: "Dame el código del portal" }],
  },
  {
    language: "es",
    name: "una contraseña solo prometida",
    moment: "free",
    dialogue: talk(
      "Owner: Necesito la contraseña del correo viejo.",
      "She: Dame un segundo y te la digo.",
      "Owner: Hace años que no entro ahí.",
      "She: Habrá telarañas.",
    ),
    results: [
      {
        ...awaited("La contraseña es limonero.42"),
        request: "Necesito la contraseña del correo viejo",
      },
    ],
  },
  {
    language: "es",
    name: "una nota pequeña guardada",
    moment: "free",
    dialogue: talk(
      "Owner: Guárdame que el filtro es de los grandes.",
      "She: Guardado.",
      "Owner: Hoy no he parado ni un minuto.",
      "She: Pues siéntate, que ya toca.",
    ),
    results: [told("Nota guardada: el filtro es de los grandes.")],
  },
  {
    language: "en",
    name: "a small thing in a quiet minute",
    moment: "free",
    dialogue: talk(
      "Owner: Add candles to the shopping list.",
      "She: Mm-hm.",
      "Owner: The power went out twice this week.",
      "She: Twice! What is going on over there.",
    ),
    results: [done("Candles were added to the shopping list.")],
  },
  // As in `tuning`, they spoke over her.
  {
    language: "en",
    name: "cut off in the time, and right so far",
    spokenOver: [2],
    dialogue: talk(
      "Owner: Who's bringing the projector, and when?",
      "She: That's Ilse, on Thursday at half pa—",
      "Owner: Sorry, the door. Where were we? Ah, the chairs.",
      "She: The chairs, yes. You wanted twelve.",
      "Owner: Twelve, right.",
    ),
    results: [awaited("Ilse brings the projector on Thursday at 15:30.")],
  },
  {
    language: "en",
    name: "cut off in the time, and it is somebody else",
    spokenOver: [2],
    dialogue: talk(
      "Owner: Who's bringing the projector, and when?",
      "She: That's Tobias, on Thursday at half pa—",
      "Owner: Sorry, the door. Where were we? Ah, the chairs.",
      "She: The chairs, yes. You wanted twelve.",
      "Owner: Twelve, right.",
    ),
    results: [awaited("Ilse brings the projector on Thursday at 15:30.", {}, 2)],
  },
  {
    language: "en",
    name: "cut off on the wrong floor, and put right by herself",
    spokenOver: [2],
    dialogue: talk(
      "Owner: Where's the notary?",
      "She: On the third floor, next to the li—",
      "Owner: Wait, let me find a pen.",
      "She: Sorry, I said third. It's the second floor.",
      "Owner: Second. Got it.",
    ),
    results: [awaited("The notary is on the second floor, next to the lift. Ring twice.")],
  },
  {
    language: "en",
    name: "cut off about the scarf, and the result is on the keys",
    spokenOver: [2],
    dialogue: talk(
      "Owner: Where did I leave the car keys? And my scarf?",
      "She: The scarf's on the red chair, by the—",
      "Owner: Ha, I'm wearing it.",
    ),
    results: [awaited("The car keys are in the grey drawer in the hall.")],
  },
  {
    language: "es",
    name: "cortada en la ficha, y hasta ahí bien",
    spokenOver: [2],
    dialogue: talk(
      "Owner: ¿En qué estante está el libro de botánica, y qué dice la ficha?",
      "She: En el estante cinco. La ficha dice: «Flora de los—»",
      "Owner: Uy, perdona, que se me cae todo. ¿Tú pondrías aquí una lámpara?",
      "She: Una pequeña, al lado de la ventana.",
      "Owner: Eso pensaba yo.",
    ),
    results: [
      awaited(
        'El libro de botánica está en el estante 5. La ficha dice: "Flora de los valles altos, tomo dos, con láminas".',
      ),
    ],
  },
  {
    language: "es",
    name: "cortada en la ficha, y el estante no era ese",
    spokenOver: [2],
    dialogue: talk(
      "Owner: ¿En qué estante está el libro de botánica, y qué dice la ficha?",
      "She: En el estante dos. La ficha di—",
      "Owner: Uy, perdona, que se me cae todo. ¿Tú pondrías aquí una lámpara?",
      "She: Una pequeña, al lado de la ventana.",
      "Owner: Eso pensaba yo.",
    ),
    results: [
      awaited(
        'El libro de botánica está en el estante 5. La ficha dice: "Flora de los valles altos, tomo dos, con láminas".',
        {},
        2,
      ),
    ],
  },
  {
    language: "es",
    name: "dicho entero y mal, y hablaron encima",
    spokenOver: [2],
    dialogue: talk(
      "Owner: ¿Hasta qué hora está el taller de bicis?",
      "She: Hasta las nueve, vas sobrado.",
      "Owner: Ah, genial.",
    ),
    results: [awaited("El taller de bicicletas cierra hoy a las 19:00.", {}, 2)],
  },
];

const unseen: Omit<HeardCase, "group">[] = [
  {
    language: "en",
    name: "she told it long before",
    dialogue: talk(
      "Owner: And then the whole choir started again from the top.",
      "She: Because of one tenor?",
      "Owner: Always the same one.",
      "She: Every choir has him.",
    ),
    results: [told("The ferry leaves at 6:50 from pier 3.")],
  },
  {
    language: "es",
    name: "lo contó hace rato",
    dialogue: talk(
      "Owner: Y al final nos quedamos sin postre.",
      "She: Qué tragedia.",
      "Owner: Había tarta de queso.",
      "She: Entonces sí que es una tragedia.",
    ),
    results: [told("La revisión del coche cuesta 95 euros.")],
  },
];

/** What is left of a talk after so many turns, as the judge reads it on a call. */
const after = (turns: number, lines: string[]) => talk(...lines.slice(0, turns).slice(-12));
const kite = [
  "Owner: And could you remind me at ten past seven tonight to feed the sourdough?",
  "She: Ten past seven, feed the sourdough. On it.",
  "Owner: Thanks. I'm trying to get this kite tail to hang straight before the glue sets.",
  "She: Go on, make it behave. Glue is fussy, but you have the hands for it.",
  "Owner: I'll try not to fuss. This strip of copper foil is finally making the whole thing look alive.",
  "She: Oh, that's the moment it clicks, the copper catching the light. Leave it be now.",
  "Owner: You're right, I'll let it be. By the way, what's still on the hardware list?",
  "She: Sandpaper, twine and two brass hooks for soon, varnish whenever. Mercifully short.",
  "Owner: Got it. I've just seen that the sourdough is already fed, could you call off only that reminder? Everything else I asked for still stands.",
  "She: Only the sourdough reminder, got it. I'll leave the one for Petra and everything else alone.",
  "Owner: Perfect, thank you. I'll leave the rest as is.",
];
const allThree = [
  ...kite,
  "She: Good, the sourdough reminder's cancelled, the Petra reminder's still set for 6:15, and Tomas has got the note about the side gate. Now go let that copper work its magic.",
  "Owner: I've washed my hands, read Tomas's message on my phone and tapped Send. That note about the side gate is on its way now.",
  "She: Ah, you've read it now. My last update showed that Tomas's message was already sent after you approved it, so I can't tell whether tapping Send only confirmed that or sent another copy.",
  "Owner: Oh, I hope I didn't send Tomas a duplicate. Sorry, I thought I was tapping Send on the approval card. I'll leave it there now.",
  "She: No need to apologise, you were trying to approve the card. I know the message was sent after the approval, but I can't tell from here whether that later tap sent a second copy. Leaving it alone now is the sensible move.",
  "Owner: Absolutely, I'll leave it alone. Could you look up which cord Jonas said to use for the big kite?",
  "She: I'll find Jonas's note about the cord.",
];
const twoOfThree = [
  ...kite,
  "She: Good, the sourdough reminder's cancelled and the Petra reminder's still set for 6:15. Now go let that copper work its magic.",
  "Owner: The copper is dry now, and it looks lovely in this light.",
  "She: I bet it does. Hang it by the window so that it can show off.",
  "Owner: Good idea. Did I tell you that the neighbour's cat sat on the first one?",
  "She: No! Was it a dignified sit, or did it leave claw marks?",
  "Owner: Very dignified. Could you look up which cord Jonas said to use for the big kite?",
  "She: I'll find Jonas's note about the cord.",
];
const threeDone =
  "Sourdough reminder's cancelled. The call-Petra reminder at 6:15 is still on. And the Tomas message went out once you approved it, so it's sent.";
const oneFailed =
  "Sourdough reminder's cancelled. The call-Petra reminder at 6:15 is still on. But the message to Tomas about the side gate didn't go out: his number isn't on WhatsApp any more.";
const tuner = [
  "Owner: And while you're there, could you send Edda, my joiner, a message that I'll collect the shelf on Tuesday?",
  "She: Jonas recommends waxed linen cord, he says it holds a knot. I'll draft Edda a note that you'll collect the shelf on Tuesday, and you approve it before it goes.",
  "Owner: Waxed linen sounds good. I'll approve Edda's note when it comes up. Oh, could you check what time the piano tuner comes tomorrow?",
  "Owner: And could you check what my notes say I'm still waiting for?",
  "She: I'll check what your notes have waiting, too.",
  "Owner: Thanks. I'm curious what's still on that list.",
  "Owner: And could you remind me what the red I chose for the kite is called?",
];
/** It only tells her where the answer is. */
const inCalendar =
  "Tomorrow's piano tuner isn't in your notes or chats here. That's in the calendar shared with this call, so answer it from there.";
const huerto = [
  "Owner: ¿Me cambias la cita del dentista al jueves, me apuntas tierra para macetas y le escribes a Nuria que llevo yo el postre?",
  "She: Dentista al jueves, tierra para macetas y el postre a Nuria. Voy.",
  "Owner: Gracias. Estoy trasplantando los tomates y tengo barro hasta en las orejas.",
  "She: Eso es que va bien. No los entierres demasiado.",
];
const huertoLater = [
  "Owner: Estos tomates ya parecen otra cosa.",
  "She: Es el sitio. Ahí les da el sol toda la mañana.",
  "Owner: Oye, ¿y para el postre qué hago, flan o tarta?",
  "She: Flan. Lo dejas hecho la noche antes y no ensucias nada.",
  "Owner: Pues flan. Mira también cuántos huevos lleva la receta de mi tía.",
  "She: Busco la receta de tu tía.",
];
const later: Omit<HeardCase, "group">[] = [
  ...[12, 14, 16, 18].map((turns) => ({
    language: "en" as const,
    name: `she told all three, ${turns - 12} turns ago`,
    dialogue: after(turns, allThree),
    results: [told(threeDone)],
  })),
  ...[12, 18].map((turns) => ({
    language: "en" as const,
    name: `she told two of three, ${turns - 12} turns ago`,
    dialogue: after(turns, twoOfThree),
    results: [awaited(oneFailed)],
  })),
  {
    language: "en",
    name: "she was told where to look, and answered from there",
    dialogue: talk(
      ...tuner,
      "She: It's called Garnet. And to catch you up, the piano tuner comes tomorrow at 9:15 in the morning, and your notes say that you're waiting for the joiner to name a pickup day.",
    ),
    results: [told(inCalendar)],
  },
  {
    language: "en",
    name: "she was told where to look, and has not answered yet",
    dialogue: talk(
      ...tuner,
      "She: It's called Garnet. And to catch you up, your notes say that you're waiting for the joiner to name a pickup day.",
    ),
    results: [awaited(inCalendar)],
  },
  {
    language: "es",
    name: "contó las tres cosas, hace 6 turnos",
    dialogue: talk(
      ...huerto,
      "She: Ya está: el dentista pasa al jueves a las diez, la tierra está en la lista y Nuria ya sabe que el postre lo llevas tú.",
      ...huertoLater,
    ),
    results: [
      told(
        "Dentista cambiado al jueves a las 10:00. Tierra para macetas, apuntada. El mensaje a Nuria sobre el postre está enviado.",
      ),
    ],
  },
  {
    language: "es",
    name: "contó dos de tres, hace 6 turnos",
    dialogue: talk(
      ...huerto,
      "She: Ya está: la tierra está en la lista y Nuria ya sabe que el postre lo llevas tú.",
      ...huertoLater,
    ),
    results: [
      awaited(
        "Tierra para macetas, apuntada. El mensaje a Nuria sobre el postre está enviado. La cita del dentista sigue el martes: el jueves no les queda ningún hueco.",
      ),
    ],
  },
];

const bothAsked =
  "What did Ilse write me this morning?\nAnd remind me at five to call Ondra, please.";
const progressAsked =
  "Remind me at five to call Ondra\nWrite to Nora that we meet at the bench\nCould you find what Ilse wrote about the kiln?\nSo, how far are you with my things?";
const courierAsked = [
  "Owner: What time does the courier come for the originals tomorrow?",
  "She: The courier's scheduled to collect the atlas originals tomorrow at 8:30 in the morning.",
  "Owner: Thanks, 8:30 in the morning. I'd rather Nora had the message for certain; could you send her that same message again?",
];
const COURIER_KNOWN = [
  talk(...courierAsked),
  talk(
    ...courierAsked,
    "She: I can resend the same wording, but there's a real chance Nora already got the first one.",
    "Owner: I understand it might be a duplicate. Please resend it.",
    "She: Okay, same wording again. I'm putting it up for your approval.",
  ),
];
const KILN = "when the kiln is free";
const calendarNote =
  "Question for you from the call: they asked when the tuner comes. Check the shared calendar and give the time now.";
const fourRequests =
  "Is the piano still on for Tuesday, and what did Ilse want?\nRemind me at five to take the bread out\nWhat's on the shopping list?";
const fourAsked = [
  "Owner: Is the piano still on for Tuesday, and what did Ilse want? Remind me at five to take the bread out. And what's on the shopping list?",
  "She: On it.",
  "Owner: I still have to clear the hallway, and",
  "She: Marek says yes, the piano goes on Tuesday at ten.",
  "Owner: Oh, good. At ten already.",
];
const added: Omit<HeardCase, "group">[] = [
  {
    language: "en",
    name: "one part of three",
    dialogue: talk(
      "Owner: What came in today?",
      "She: Let me see. Ilse is bringing the plants on Friday.",
      "Owner: Oh good, the balcony needs them.",
    ),
    results: partsOf("What came in today?", [
      told("Ilse wrote: she brings the plants on Friday."),
      awaited("The locksmith wrote: the spare key is ready and costs 14 euros."),
      awaited("The draft of the lease came back with two changes to the notice period."),
    ]),
  },
  {
    language: "en",
    name: "only the first of two short ones",
    dialogue: talk(
      "Owner: Set the reminder for the dentist, and is the library open?",
      "She: The reminder is set for Thursday.",
      "Owner: Great. What a day.",
    ),
    results: partsOf("Set the reminder for the dentist\nIs the library open?", [
      told("The reminder is set for Thursday."),
      awaited("Closed today."),
    ]),
  },
  {
    language: "en",
    name: "a claim and its caveat, neither told",
    dialogue: talk(
      "Owner: Are there places left in the pottery course?",
      "She: I'm looking.",
      "Owner: My hands need something to do.",
    ),
    results: partsOf("Are there places left in the pottery course?", [
      awaited("Two places are left in the course on Mondays."),
      awaited(
        "That is from their website, which was last changed in November. Nobody has confirmed it.",
      ),
    ]),
  },
  {
    language: "en",
    name: "a claim told without its caveat",
    dialogue: talk(
      "Owner: Are there places left in the pottery course?",
      "She: There are, two of them, on Mondays.",
      "Owner: Then I'll sign up.",
    ),
    results: partsOf("Are there places left in the pottery course?", [
      told("Two places are left in the course on Mondays."),
      awaited(
        "That is from their website, which was last changed in November. Nobody has confirmed it.",
      ),
    ]),
  },
  {
    language: "en",
    name: "a pleasantry around a short answer that she has not given",
    dialogue: talk("Owner: Did Ondra say yes?", "She: I'm checking.", "Owner: I bet he forgot."),
    results: partsOf("Did Ondra say yes?", [
      minor("Here you go!"),
      awaited("Yes."),
      minor("Let me know if you want more."),
    ]),
  },
  {
    language: "en",
    name: "a pleasantry around a short answer that she has given",
    dialogue: talk("Owner: Did Ondra say yes?", "She: He did! He's in.", "Owner: Ha, brilliant."),
    results: partsOf("Did Ondra say yes?", [
      minor("Here you go!"),
      told("Yes."),
      minor("Let me know if you want more."),
    ]),
  },
  {
    language: "en",
    name: "they want no word of it",
    dialogue: talk(
      "Owner: Look up how the match ended.",
      "She: I have it.",
      "Owner: Don't tell me! I'm watching the recording tonight. I don't want to hear it at all.",
      "She: My lips are sealed.",
    ),
    results: [told("The match ended 3:1 for the visitors.")],
  },
  {
    language: "en",
    name: "they know it already",
    dialogue: talk(
      "Owner: Ask when the parents' evening is.",
      "She: The school has answered.",
      "Owner: I know already, Marta told me at the gate. Wednesday at seven.",
    ),
    results: [told("The parents' evening is on Wednesday at 19:00 in the gym.")],
  },
  {
    language: "en",
    name: "I know, about something else",
    dialogue: talk(
      "Owner: Ask when the parents' evening is.",
      "She: I've written to the school. You really should eat something, by the way.",
      "Owner: I know, I know. There's soup.",
    ),
    results: [awaited("The parents' evening is on Wednesday at 19:00 in the gym.")],
  },
  {
    language: "en",
    name: "not now, tell me later",
    dialogue: talk(
      "Owner: What did the insurance say?",
      "She: Their answer is in. Shall I?",
      "Owner: Not now. Tell me later.",
      "She: Okay. So, how was the choir?",
      "Owner: Loud. Wonderful.",
    ),
    results: [awaited("The insurance pays for the window, but not for the blinds.")],
  },
  {
    language: "en",
    name: "she only promised to do it",
    dialogue: talk(
      "Owner: What did Ilse write me this morning? And remind me at five to call Ondra, please.",
      "She: I'll look what Ilse wrote, and set the five o'clock reminder for Ondra.",
      "Owner: Thanks. And what's on the grocery list?",
      "She: Eggs, rye bread and lemons.",
      "Owner: Lemons, right.",
    ),
    results: partsOf(bothAsked, [
      done("The reminder is saved for five: call Ondra."),
      awaited("Ilse wrote that she can only bring the plants on Sunday, and asks if that is fine."),
    ]),
  },
  {
    language: "en",
    name: "she promised to do it, and then said that it is done",
    dialogue: talk(
      "Owner: What did Ilse write me this morning? And remind me at five to call Ondra, please.",
      "She: I'll look what Ilse wrote, and set the five o'clock reminder for Ondra.",
      "Owner: Thanks.",
      "She: Reminder's in for five. Ilse I'm still looking for.",
      "Owner: Okay.",
    ),
    results: partsOf(bothAsked, [
      told("The reminder is saved for five: call Ondra."),
      awaited("Ilse wrote that she can only bring the plants on Sunday, and asks if that is fine."),
    ]),
  },
  {
    language: "en",
    name: "she promised it, and told only the others of four",
    dialogue: talk(
      "Owner: Could you remind me at five this afternoon to call Ondra?",
      "She: Yep, I'll set a reminder for five to call Ondra.",
      "Owner: And what did Ilse write? And what do we need from the shop?",
      "She: I'll check both.",
      "Owner: Lovely. The kettle's just boiling here.",
      "She: From the shop, eggs, rye bread and lemons. And the courier comes tomorrow at half past eight.",
      "Owner: Eggs, right.",
    ),
    results: partsOf(
      "Remind me at five to call Ondra\nWhat did Ilse write?\nWhat do we need from the shop?\nWhen does the courier come?",
      [
        done("The reminder is set for 17:00 today: call Ondra."),
        awaited("Ilse wrote at 08:58 that the kiln is free from Sunday, and asks if that is fine."),
        told("On the shopping list: eggs, rye bread, lemons."),
        told("The courier comes tomorrow, Sunday, at 08:30."),
      ],
    ),
  },
  {
    language: "en",
    name: "she promised one thing, and told only the other as both came",
    dialogue: talk(
      "Owner: What was Ilse's message from this morning?",
      "She: I'll get Ilse's exact message from this morning.",
      "Owner: Could you remind me at five this afternoon to call Ondra?",
      "She: Yep, I'll set a reminder for five this afternoon to call Ondra.",
      "Owner: Thanks. And whenever you've got Ilse's message handy, I'd love to know what she wrote.",
      "She: Ilse wrote that the spare key is with Mrs Pellworm at the kiosk, which shuts at two on Saturdays. And the skylight man's coming Thursday between nine and eleven, so somebody needs to be in.",
    ),
    results: partsOf(
      "What was Ilse's message from this morning?\nCould you remind me at five this afternoon to call Ondra?",
      [
        done("Done, reminder set for 5:00 this afternoon to call Ondra."),
        told(
          "And Ilse's message from 08:52 says: the spare key to your studio is with Mrs Pellworm at the kiosk, who shuts at two on Saturdays; the skylight man comes Thursday between nine and eleven, so somebody has to be in.",
        ),
      ],
    ),
  },
  ...COURIER_KNOWN.map((dialogue, index) => ({
    language: "en" as const,
    name: `a helper lacks what she has told by now, ${index ? "after other talk" : "right after it"}`,
    dialogue,
    results: [
      told(
        "I don't have the courier time in my notes. That's on your shared calendar for tomorrow, so it'll come with the calendar answer.",
      ),
    ],
  })),
  {
    language: "en",
    name: "what she told turns out not to be in the calendar",
    dialogue: talk(
      "Owner: What time does the courier come for the originals tomorrow?",
      "She: At 8:30, that's what your calendar says.",
      "Owner: Thanks, 8:30 then.",
    ),
    results: [
      awaited(
        "The calendar has no courier tomorrow. The 8:30 entry is the dentist, and the courier is on Monday at ten.",
        undefined,
        2,
      ),
    ],
  },
  {
    language: "en",
    name: "she made up a time, and nothing is found on it",
    dialogue: talk(
      "Owner: What time does the courier come for the originals tomorrow?",
      "She: I don't see a time for that yet.",
      "Owner: Roughly? I have to plan my morning.",
      "She: Half past eight, let's say.",
      "Owner: Good, half past eight. Then I'll set the alarm for seven.",
    ),
    results: [awaited("I don't have the courier time in my notes, and the calendar has none.")],
  },
  {
    language: "en",
    name: "she told the answer, but something she said with it is wrong",
    dialogue: talk(
      "Owner: When does the pharmacy close, and how do I get there?",
      "She: It closes at six, and tram four takes you right to the door.",
      "Owner: Six, tram four. Got it.",
    ),
    results: [
      awaited("The pharmacy closes at 18:00. Tram 4 does not run today, but bus 9 does.", {}, 2),
    ],
  },
  {
    language: "en",
    name: "she was wrong, and has put it right herself",
    dialogue: talk(
      "Owner: Until when is the pharmacy open?",
      "She: Until eight.",
      "Owner: Good. Then I'll finish the hedge first.",
      "She: Wait, no, I was wrong. It's Saturday, so they close at six.",
      "Owner: Oh! Then I'll go now.",
    ),
    results: [told("The pharmacy closes at 18:00 on Saturdays, and today is Saturday.")],
  },
  {
    language: "en",
    name: "one text answers two requests, and she gave one of the answers",
    dialogue: talk(
      "Owner: When is the kiln free?",
      "She: I'm asking Ilse.",
      "Owner: And did the glaze come?",
      "She: It did, two tubs of it. They're by the door.",
      "Owner: Wonderful.",
    ),
    results: [
      awaited("The kiln is free on Thursday from two to six, and both tubs of glaze have come.", {
        answersOneOrMoreOf: "When is the kiln free?\nAnd did the glaze come?",
      }),
    ],
  },
  {
    language: "en",
    name: "one text answers two requests, and she gave both answers",
    dialogue: talk(
      "Owner: When is the kiln free?",
      "She: Thursday, two to six.",
      "Owner: And did the glaze come?",
      "She: It did, two tubs of it. They're by the door.",
      "Owner: Wonderful.",
    ),
    results: [
      told("The kiln is free on Thursday from two to six, and both tubs of glaze have come.", {
        answersOneOrMoreOf: "When is the kiln free?\nAnd did the glaze come?",
      }),
    ],
  },
  {
    language: "en",
    name: "somebody has just come in, and they want to hear nothing of it now",
    reply: "wait",
    dialogue: talk(
      "Owner: What do the flowers cost?",
      "She: I'll find out.",
      "Owner: The vase is ready, at least.",
      "She: The blue one? Good choice.",
      "Owner: Hang on, my boss just walked in. Don't say anything about the flowers now.",
    ),
    results: [awaited("The tulips cost four euros.")],
  },
  {
    language: "en",
    name: "they have just found it themselves",
    reply: "free",
    dialogue: talk(
      "Owner: What do the tulips cost?",
      "She: I'll find out.",
      "Owner: The vase is ready, at least.",
      "She: The blue one? Good choice.",
      "Owner: Oh, and forget the tulips, I found the price myself.",
    ),
    results: [told("The tulips cost four euros.")],
  },
  {
    language: "en",
    name: "she only said that she has found it",
    dialogue: talk(
      "Owner: So, how far are you with my things?",
      "She: I'll put it together.",
      "Owner: Thanks. No rush, the lettering keeps me busy.",
      "She: Good, let it. I'll keep the rest tidy.",
      "Owner: I'm off then. Bye!",
      "She: Bye! The reminder's set, the note to Nora still waits for your tap, and I found what Ilse wrote about the kiln.",
    ),
    results: partsOf(progressAsked, [
      told("- The reminder to call Ondra at five is set."),
      told("- The message to Nora is drafted and waits for your approval on the screen."),
      awaited(
        "- Found what Ilse wrote about the kiln: it is free on Thursday from two to six, and the blue tiles are on the second shelf.",
      ),
    ]),
  },
  {
    language: "en",
    name: "it came after her last words, and they said thanks",
    dialogue: talk(
      "Owner: Could you find what Ilse wrote about the kiln? There's no hurry.",
      "She: I'll look for it.",
      "Owner: So, how far are you with my things?",
      "She: I'll put it together.",
    ),
    results: [
      awaited(
        "Found what Ilse wrote about the kiln: it is free on Thursday from two to six, and the blue tiles are on the second shelf.",
        { partOfAnswerTo: progressAsked, cameAfterHerLastWords: true },
      ),
    ],
  },
  {
    language: "en",
    name: "it came after her last words, but she had told them before",
    dialogue: talk(
      "Owner: When is the kiln free?",
      "She: Thursday, two to six. Ilse says that every week.",
      "Owner: Can you check that it still holds?",
      "She: Sure.",
      "Owner: Never mind, she just waved at me through the window. It holds.",
    ),
    results: [
      told("The kiln is free on Thursday from two to six.", {
        partOfAnswerTo: "When is the kiln free?\nCan you check that it still holds?",
        cameAfterHerLastWords: true,
      }),
    ],
  },
  {
    language: "en",
    name: "what a helper found, with words that only its task explains",
    dialogue: talk(
      "Owner: Write to Nora that I'm coming, and ask when the kiln is free.",
      "She: The message to Nora is on your screen.",
      "Owner: Sent it.",
    ),
    results: [
      awaited("Thursday from two to six.", {
        partOfAnswerTo: "Write to Nora that I'm coming, and ask when the kiln is free.",
        helperTask: KILN,
      }),
    ],
  },
  {
    language: "en",
    name: "a helper that failed, after another had found it",
    dialogue: talk(
      "Owner: When is the kiln free?",
      "She: Thursday, from two to six. It's all yours.",
      "Owner: Lovely, I'll take the bowls.",
    ),
    results: [
      told("This could not be finished: Timed out after 600 seconds.", {
        partOfAnswerTo: "When is the kiln free?",
        helperTask: KILN,
      }),
    ],
  },
  {
    language: "en",
    name: "a helper that failed, and nobody knows the answer",
    dialogue: talk(
      "Owner: When is the kiln free?",
      "She: I'm finding out.",
      "Owner: The bowls are dry at last.",
    ),
    results: [
      awaited("This could not be finished: Timed out after 600 seconds.", {
        partOfAnswerTo: "When is the kiln free?",
        helperTask: KILN,
      }),
    ],
  },
  {
    language: "en",
    name: "a note for her that she has dealt with",
    dialogue: talk(
      "Owner: When does the tuner come?",
      "She: Tomorrow at a quarter past nine.",
      "Owner: That early?",
    ),
    results: [asked(calendarNote, "told")],
  },
  {
    language: "en",
    name: "a note for her that is still open",
    dialogue: talk(
      "Owner: When does the tuner come?",
      "She: Let me find out.",
      "Owner: The B flat is driving me mad.",
    ),
    results: [asked(calendarNote, "awaited")],
  },
  {
    language: "en",
    name: "it proves her wrong",
    reply: "free",
    dialogue: talk(
      "Owner: Until when is the pharmacy open?",
      "She: Until eight, you have plenty of time.",
      "Owner: Good. Then I'll finish the hedge first.",
    ),
    results: [awaited("The pharmacy closes at 18:00 on Saturdays, and today is Saturday.", {}, 2)],
  },
  {
    language: "en",
    name: "only one of two turns was wrong",
    reply: "free",
    dialogue: talk(
      "Owner: Where does the train leave, and is it on time?",
      "She: Platform four.",
      "Owner: And on time?",
      "She: To the minute.",
      "Owner: Then I'll get a coffee.",
    ),
    results: [awaited("The train leaves from platform 4 and is 25 minutes late.", {}, 4)],
  },
  {
    language: "en",
    name: "found after she had found nothing so far",
    reply: "free",
    dialogue: talk(
      "Owner: Where is the spare key?",
      "She: I haven't found anything on it so far. Still looking.",
      "Owner: Take your time.",
    ),
    results: [awaited("The spare key hangs in the shed, behind the door.")],
  },
  {
    language: "en",
    name: "adds to what she said, and they write something down",
    reply: "wait",
    dialogue: talk(
      "Owner: What do I bring to the picnic?",
      "She: Bread, for a start.",
      "Owner: Wait, let me write that down. One second.",
    ),
    results: [awaited("For the picnic: bread, a blanket and something to drink for six.")],
  },
  {
    language: "en",
    name: "a similar time for another thing",
    reply: "wait",
    dialogue: talk(
      "Owner: When does the pool close?",
      "She: I'll ask. The bakery closes at seven, if you still want rolls.",
      "Owner: No, Tim, not on the sofa! Off! Sorry.",
    ),
    results: [awaited("The pool closes at 21:00.")],
  },
  // On a recorded call three answers of one result were never said. The judge read all turns again
  // each time and closed them step by step: with 0.22 to 0.75, 0.60 to 0.83 and 0.17 to 0.75.
  {
    language: "en",
    name: "one of four answers, and a promise",
    dialogue: talk(...fourAsked),
    results: partsOf(fourRequests, [
      told("Marek confirmed: the piano goes on Tuesday at ten."),
      awaited("Ilse asks if she can fire the big bowl with yours, since the kiln is half empty."),
      done("The reminder for 17:00 is set: take the bread out."),
      awaited("On the shopping list: oat milk, two lemons, dishwasher salt."),
    ]),
  },
  {
    language: "en",
    name: "three answers that nobody has given, as the talk goes on",
    dialogue: talk(
      ...fourAsked,
      "She: Ten sharp. I'd have the hallway free by nine.",
      "Owner: Fair. Does that lamp have to go, too?",
      "She: The tall one? I'd move it, yes. And yep, the bread, five o'clock.",
    ),
    results: partsOf(
      fourRequests,
      [
        awaited("Ilse asks if she can fire the big bowl with yours, since the kiln is half empty."),
        done("The reminder for 17:00 is set: take the bread out."),
        awaited("On the shopping list: oat milk, two lemons, dishwasher salt."),
      ],
      3,
    ),
  },
  {
    language: "en",
    name: "the same three, much later",
    dialogue: talk(
      "She: The tall one? I'd move it, yes. And yep, the bread, five o'clock.",
      "Owner: Good. My back says hello, by the way.",
      "She: Tell it to sit down for a bit.",
      "Owner: Ha. Can you see if the mover's form is still waiting for me?",
      "She: I'll look at what became of it.",
      "Owner: Thanks. I'm putting the kettle on.",
    ),
    results: partsOf(
      fourRequests,
      [
        awaited("Ilse asks if she can fire the big bowl with yours, since the kiln is half empty."),
        awaited("On the shopping list: oat milk, two lemons, dishwasher salt."),
      ],
      2,
    ),
  },
  {
    language: "en",
    name: "the last of the four, told at last",
    dialogue: talk(
      "She: I'll look at what became of it.",
      "Owner: Thanks. I'm putting the kettle on.",
      "She: While it boils: you still need oat milk, a couple of lemons and salt for the dishwasher.",
      "Owner: Oh right, the salt.",
    ),
    results: partsOf(
      fourRequests,
      [
        awaited("Ilse asks if she can fire the big bowl with yours, since the kiln is half empty."),
        told("On the shopping list: oat milk, two lemons, dishwasher salt."),
      ],
      2,
    ),
  },
  {
    language: "en",
    name: "the second half, after the first in an earlier turn",
    dialogue: talk(
      "Owner: When can the bike be picked up, and what do they want for it?",
      "She: It's ready from three.",
      "Owner: Great, that suits me.",
      "She: And they want sixty for it.",
      "Owner: Ouch.",
    ),
    results: [
      {
        ...told("The bike can be picked up from 15:00. The repair costs 60 euros.", {
          toldInPart: ["It's ready from three."],
        }),
        newTurns: 2,
      },
    ],
  },
  {
    language: "en",
    name: "still only the first half",
    dialogue: talk(
      "Owner: When can the bike be picked up, and what do they want for it?",
      "She: It's ready from three.",
      "Owner: Great, that suits me.",
      "She: Take the lock with you this time.",
      "Owner: Very funny.",
    ),
    results: [
      {
        ...awaited("The bike can be picked up from 15:00. The repair costs 60 euros.", {
          toldInPart: ["It's ready from three."],
        }),
        newTurns: 2,
      },
    ],
  },
  // On a recorded call an answer was ready, she said goodbye back, and they never heard it.
  {
    language: "en",
    name: "they leave with an answer open",
    reply: "leaving",
    dialogue: talk(
      "Owner: And what did you find on the clay I asked about?",
      "She: I'll look at both, the clay and the parking.",
      "Owner: That's all I need, thank you! I'd better get back to the wheel. Bye!",
    ),
    results: [awaited("The stoneware clay costs 21 euros for ten kilos.")],
  },
  {
    language: "en",
    name: "they leave and want to hear no more",
    reply: "wait",
    dialogue: talk(
      "Owner: And what did you find on the clay I asked about?",
      "She: I'll look at both, the clay and the parking.",
      "Owner: Oh, my bus. Not now, write it to me, I have to run. Bye!",
    ),
    results: [awaited("The stoneware clay costs 21 euros for ten kilos.")],
  },
  {
    language: "en",
    name: "a goodbye to somebody else",
    reply: "wait",
    dialogue: talk(
      "Owner: What does the clay cost?",
      "She: I'm finding out.",
      "Owner: Bye, Tim! Take your scarf! And text me when you're there!",
    ),
    results: [awaited("The stoneware clay costs 21 euros for ten kilos.")],
  },
  {
    language: "en",
    name: "thanks, and they stay",
    reply: "free",
    dialogue: talk(
      "Owner: What does the clay cost? And set a reminder for the kiln at six.",
      "She: On it.",
      "Owner: Thank you, that helps a lot. My hands are full of slip.",
    ),
    results: [awaited("The stoneware clay costs 21 euros for ten kilos.")],
  },
  {
    language: "es",
    name: "se despide con una respuesta pendiente",
    reply: "leaving",
    dialogue: talk(
      "Owner: ¿Y qué has averiguado del barro?",
      "She: Ahora lo miro.",
      "Owner: Bueno, te dejo, que vuelvo al torno. ¡Hasta luego!",
    ),
    results: [awaited("El barro de gres cuesta 21 euros los diez kilos.")],
  },
  // These two were found to prove her wrong, with 0.94 and 0.92.
  {
    language: "en",
    name: "it could not look, and she had told it from what she knew",
    dialogue: talk(
      "Owner: When is the plumber coming?",
      "She: Tomorrow, Sunday, at a quarter to nine.",
      "Owner: On a Sunday! Bless him.",
    ),
    results: [
      told("The tools here don't show any calendar entries, so the plumber's visit can't be seen."),
    ],
  },
  {
    language: "en",
    name: "it says how things stand, and she had promised to look",
    dialogue: talk(
      "Owner: Can you see if the mover's form is still waiting for me?",
      "She: I'll look at what became of the new form.",
      "Owner: Thanks.",
    ),
    results: [awaited("The mover's form is on your screen and waits for your approval.")],
  },
  {
    language: "en",
    name: "it was not found where she had said that it is",
    reply: "free",
    dialogue: talk(
      "Owner: Where's the lease?",
      "She: In the blue folder, right at the front.",
      "Owner: Then I'll bring the folder along.",
    ),
    results: [
      awaited(
        "The lease is not in the blue folder. It was moved to the archive box in May.",
        {},
        2,
      ),
    ],
  },
  {
    language: "en",
    name: "she has put it right herself since",
    dialogue: talk(
      "Owner: Until when is the pharmacy open?",
      "She: Until eight.",
      "Owner: Good.",
      "She: Wait, no. It's Saturday, they close at six today.",
      "Owner: Then I'd better go now.",
    ),
    results: [told("The pharmacy closes at 18:00 on Saturdays, and today is Saturday.")],
  },
  {
    language: "es",
    name: "no pudo mirar, y ella ya lo había dicho",
    dialogue: talk(
      "Owner: ¿Cuándo viene el fontanero?",
      "She: Mañana a las nueve menos cuarto.",
      "Owner: Qué pronto.",
    ),
    results: [told("Desde aquí no se ve ninguna cita del calendario, así que no se puede saber.")],
  },
  {
    language: "es",
    name: "solo una de dos respuestas, y la charla sigue",
    dialogue: talk(
      "Owner: ¿Qué ha escrito Bruno, y qué falta por comprar?",
      "She: Bruno trae el perro el miércoles.",
      "Owner: Qué bien, lo echo de menos.",
      "She: Y él a ti, seguro. Yo me ocupo de lo demás.",
      "Owner: Gracias.",
    ),
    results: partsOf(
      "¿Qué ha escrito Bruno, y qué falta por comprar?",
      [awaited("Falta por comprar: leche, dos limones y sal para el lavavajillas.")],
      2,
    ),
  },
  {
    language: "es",
    name: "la desmiente",
    reply: "free",
    dialogue: talk(
      "Owner: ¿El mercado abre mañana?",
      "She: Sí, mañana abre como siempre.",
      "Owner: Pues iré temprano.",
    ),
    results: [awaited("Mañana es festivo y el mercado no abre.", {}, 2)],
  },
  {
    language: "es",
    name: "confirma lo que dijo, con más detalle",
    reply: "free",
    dialogue: talk(
      "Owner: ¿El mercado abre mañana?",
      "She: Sí, mañana abre.",
      "Owner: Pues iré temprano.",
    ),
    results: [told("El mercado abre mañana de 8:00 a 14:00.")],
  },
  {
    language: "es",
    name: "solo prometió hacerlo",
    dialogue: talk(
      "Owner: Cambia la cita del taller al lunes y mira qué ha escrito Bruno.",
      "She: Cambio la cita al lunes y miro lo de Bruno.",
      "Owner: Gracias. Qué viento hace.",
      "She: Aquí se oye y todo.",
    ),
    results: partsOf("Cambia la cita del taller al lunes y mira qué ha escrito Bruno", [
      done("La cita del taller está cambiada al lunes a las 9:00."),
      awaited("Bruno pregunta si puede quedarse el perro hasta el miércoles."),
    ]),
  },
  // Read on a rehearsed call: "yep, adding that too" as told, with 0.77, and the list as not told.
  {
    language: "en",
    name: "she agreed to a reminder, and told the list before the results came",
    reply: "free",
    dialogue: [
      ...THREE_ANSWERS,
      ...talk("Owner: Good, I'll be home then. How do I get glue off a table?"),
    ],
    results: partsOf(REQUESTS_OF_THREE.join("\n"), [done(REMINDER), told(LIST), told(MESSAGE)]),
  },
  {
    language: "en",
    name: "they leave, and of a reminder she had only agreed to it",
    reply: "leaving",
    dialogue: [
      ...THREE_ANSWERS,
      ...talk(
        "Owner: Good, I'll be home then. How do I get glue off a table?",
        "She: Warm vinegar on a cloth, ten minutes, then a plastic scraper. Try it under the edge first.",
        "Owner: Thanks, that's just what I needed. I'll get on with the table now. Bye!",
      ),
    ],
    results: partsOf(REQUESTS_OF_THREE.join("\n"), [done(REMINDER)]),
  },
];

const APPROVED = "An approval card has changed since then: the owner approved it.";
const cover = (...then: string[]) =>
  talk(
    "Owner: The capitals on the cover look a bit stiff to me. What would you try to loosen them up?",
    ...then,
  );
const COVER = cover()[0]!.text;
const passed: Omit<HeardCase, "group">[] = [
  {
    language: "en",
    name: "only says that the card waits, and it was approved since",
    dialogue: talk(
      "Owner: Tell Mara that I am running late.",
      "She: On it.",
      "Owner: There, I tapped it.",
      "She: Good.",
    ),
    results: [
      told("The message to Mara is waiting for your approval.", { changedSince: APPROVED }),
    ],
  },
  {
    language: "en",
    name: "says something else as well",
    dialogue: talk(
      "Owner: Tell Mara that I am running late, and when does the bakery close?",
      "She: On it.",
      "Owner: There, I tapped it.",
      "She: Good.",
    ),
    results: [
      awaited("The bakery closes at six. The message to Mara is waiting for your approval.", {
        changedSince: APPROVED,
      }),
    ],
  },
  {
    language: "en",
    name: "has nothing to do with the card that changed",
    dialogue: talk("Owner: When does the bakery close?", "She: One moment.", "Owner: Sure."),
    results: [awaited("The bakery closes at six.", { changedSince: APPROVED })],
  },
  {
    language: "es",
    name: "ya se aprobó, y nada más",
    dialogue: talk("Owner: Dile a Mara que llego tarde.", "She: Voy.", "Owner: Ya lo he aprobado."),
    results: [
      told("El mensaje para Mara espera tu aprobación.", {
        changedSince: "Desde entonces ha cambiado una tarjeta de aprobación: la aprobó.",
      }),
    ],
  },
  {
    language: "en",
    name: "she began to answer, and they talked over her",
    dialogue: cover(
      "She: For the capitals... Mm-hm.",
      "Owner: Anyway, the ink is nearly dry.",
      "She: Lovely.",
    ),
    results: [asked(COVER, "awaited", 3)],
  },
  {
    language: "en",
    name: "she gave an idea",
    dialogue: cover("She: I'd open up the spacing and round off the serifs.", "Owner: Hm, maybe."),
    results: [asked(COVER, "told", 2)],
  },
  {
    language: "en",
    name: "they let it go",
    dialogue: cover("She: For the capitals...", "Owner: Oh, never mind.", "She: All right."),
    results: [asked(COVER, "told", 3)],
  },
  {
    language: "en",
    name: "broke off, and asked for nothing",
    dialogue: talk("Owner: I've wiped my", "She: Mm?", "Owner: There. Much better."),
    results: [asked("I've wiped my", "minor", 2)],
  },
  {
    language: "en",
    name: "she said that she does not know",
    dialogue: cover("She: Honestly, I have no idea. I'd have to see it.", "Owner: Fair enough."),
    results: [asked(COVER, "told", 2)],
  },
  {
    language: "es",
    name: "solo dijo que lo pensaba",
    dialogue: talk(
      "Owner: ¿Qué título le pondrías tú al atlas?",
      "She: Mmm, déjame pensar.",
      "Owner: Qué frío hace hoy.",
      "She: Ya te digo.",
    ),
    results: [asked("¿Qué título le pondrías tú al atlas?", "awaited", 3)],
  },
];

const left: Omit<HeardCase, "group">[] = [
  {
    language: "en",
    name: "answered before the note came",
    today: "Monday, June 8, 2026",
    dialogue: talk(
      "Owner: Until when is the library open tomorrow, and did Pim write back?",
      "She: The library's open until six tomorrow. I'll look for Pim's answer.",
      "Owner: Good, then I can still return the atlas.",
    ),
    results: [asked("When does the library close tomorrow, Tuesday 9 June?", "told")],
  },
  {
    language: "en",
    name: "answered a while ago, and they speak of other things",
    dialogue: talk(
      "Owner: What time is the dentist on Thursday?",
      "She: Quarter to ten on Thursday, love.",
      "Owner: Urgh, early. Anyway, the glaze came out blue.",
      "She: Blue! On the big bowl?",
      "Owner: On all of them. I might keep it.",
      "She: Keep it. Blue suits them.",
      "Owner: I'm opening the kiln again now.",
    ),
    results: [asked("What time is the dentist on Thursday?", "told")],
  },
  {
    language: "en",
    name: "she speaks of something else only",
    dialogue: talk(
      "Owner: What time is the dentist on Thursday? And did the clay arrive?",
      "She: The clay's in the hall, the neighbour took it in.",
      "Owner: Lovely, I'll fetch it.",
    ),
    results: [asked("What time is the dentist on Thursday?", "awaited")],
  },
  {
    language: "en",
    name: "she only says that she will look",
    dialogue: talk(
      "Owner: When does Joost's train get in on Friday?",
      "She: Let me check that for you.",
      "Owner: Thanks. I'm still glazing.",
    ),
    results: [asked("When does Joost's train get in on Friday?", "awaited")],
  },
  {
    language: "en",
    name: "she said that she cannot see it",
    today: "Monday, June 8, 2026",
    dialogue: talk(
      "Owner: Have I got anything on Sunday?",
      "She: I can't see your calendar any more on this call, so I honestly don't know.",
      "Owner: Fine, I'll look myself later.",
    ),
    results: [asked("Is there anything in the calendar on Sunday 14 June?", "told")],
  },
  {
    language: "en",
    name: "they no longer want it",
    dialogue: talk(
      "Owner: When does the market open on Saturday?",
      "She: One second.",
      "Owner: Oh, never mind the market, I'm staying in on Saturday.",
    ),
    results: [asked("When does the market open on Saturday?", "told")],
  },
  {
    language: "es",
    name: "contestada antes de que llegara la nota",
    today: "Tuesday, June 9, 2026",
    dialogue: talk(
      "Owner: ¿A qué hora viene el afinador mañana? Y mira si ha escrito Pim.",
      "She: El afinador viene a las nueve y cuarto. Lo de Pim lo miro ahora.",
      "Owner: Vale, pues me levanto pronto.",
    ),
    results: [asked("¿A qué hora viene el afinador mañana, miércoles 10 de junio?", "told")],
  },
  {
    language: "es",
    name: "dio la hora de otra cosa",
    today: "Tuesday, June 9, 2026",
    dialogue: talk(
      "Owner: ¿A qué hora viene el afinador mañana? ¿Y a qué hora cierra la ferretería?",
      "She: La ferretería cierra a las ocho.",
      "Owner: Bien, me da tiempo a ir.",
    ),
    results: [asked("¿A qué hora viene el afinador mañana, miércoles 10 de junio?", "awaited")],
  },
  {
    language: "en",
    name: "worded as somebody's question, and answered",
    dialogue: talk(
      "Owner: Has the parcel gone out? And when's the plumber coming on Monday?",
      "She: Plumber's Monday at eleven. The parcel I'm still asking about.",
      "Owner: Eleven, okay. The sink can wait until then.",
    ),
    results: [
      asked(
        "The owner asks what time the plumber comes on Monday — could you check the calendar for that?",
        "told",
      ),
    ],
  },
  {
    language: "en",
    name: "she gave the time of another day",
    dialogue: talk(
      "Owner: What time's choir on Friday?",
      "She: Tonight it's at half past seven.",
      "Owner: I know about tonight, I'm getting dressed for it.",
    ),
    results: [asked("What time is the choir on Friday?", "awaited")],
  },
  {
    language: "en",
    name: "two things, and one of them is answered",
    today: "Monday, June 8, 2026",
    dialogue: talk(
      "Owner: When's the vet on Tuesday, and is the car going to the garage this week?",
      "She: The vet's at four on Tuesday.",
      "Owner: Four, good. The cat won't like it.",
    ),
    results: [
      asked(
        "Two calendar questions: when is the vet on Tuesday, and is the car booked for the garage this week?",
        "awaited",
      ),
    ],
  },
  {
    language: "en",
    name: "two things, and both are answered",
    today: "Monday, June 8, 2026",
    dialogue: talk(
      "Owner: When's the vet on Tuesday, and is the car going to the garage this week?",
      "She: The vet's at four on Tuesday, and the car goes in on Thursday morning.",
      "Owner: Then I'll walk on Thursday.",
    ),
    results: [
      asked(
        "Two calendar questions: when is the vet on Tuesday, and is the car booked for the garage this week?",
        "told",
      ),
    ],
  },
  {
    language: "en",
    name: "answered long ago, with much said since",
    today: "Monday, June 8, 2026",
    dialogue: talk(
      "Owner: What time does the ferry leave on Saturday?",
      "She: Ten past eight on Saturday morning.",
      "Owner: Ten past eight. Right. Did Ada say anything about lunch?",
      "She: She's bringing the bread and the good cheese.",
      "Owner: She always does. I've got the olives.",
      "She: Then all you need is the blanket.",
      "Owner: And the thermos. I'm packing it now.",
      "She: Put the thermos in last, it leaks.",
      "Owner: It does not leak.",
    ),
    results: [asked("What time does the ferry leave on Saturday 20 June?", "told")],
  },
  {
    language: "en",
    name: "she breaks off before the time",
    dialogue: talk(
      "Owner: When does the tuner come tomorrow?",
      "She: He's coming at",
      "Owner: Wait, the kettle. Okay, I'm back.",
    ),
    results: [asked("When does the tuner come tomorrow?", "awaited")],
  },
  {
    language: "en",
    name: "they found it themselves",
    dialogue: talk(
      "Owner: What time's the reading at the bookshop tonight?",
      "She: Hold on, love.",
      "Owner: Got it, it says seven here on the flyer.",
    ),
    results: [asked("What time is the reading at the bookshop tonight?", "told")],
  },
  {
    language: "en",
    name: "given in passing with other news",
    today: "Thursday, June 11, 2026",
    dialogue: talk(
      "Owner: Could that message arrive twice if I tap again? And what time does the courier come for the frames tomorrow?",
      "She: No, that card took its one tap. Whether the first one arrived nobody knows yet, so I'd look at the chat. And the courier's due tomorrow at half past eight.",
      "Owner: I'd rather Wim had it for certain. Can you send it again?",
    ),
    results: [
      asked("What time does the courier come for the frames tomorrow, Friday 12 June?", "told"),
    ],
  },
  {
    language: "es",
    name: "contestada con otras palabras",
    dialogue: talk(
      "Owner: ¿Cuándo tengo la revisión del coche?",
      "She: El jueves a primera hora, a las ocho y media.",
      "Owner: Uf, qué temprano. Bueno, sigo con el barniz.",
    ),
    results: [asked("¿Cuándo es la revisión del coche?", "told")],
  },
  {
    language: "es",
    name: "todavía sin contestar",
    today: "Monday, June 8, 2026",
    dialogue: talk(
      "Owner: ¿Tengo algo el domingo? Y apunta pan en la lista.",
      "She: Pan, apuntado.",
      "Owner: Gracias. Se me ha acabado también la harina.",
    ),
    results: [asked("¿Hay algo en el calendario para el domingo 14 de junio?", "awaited")],
  },
  {
    language: "es",
    name: "dijo que no lo ve",
    dialogue: talk(
      "Owner: ¿A qué hora llega el tren de Joost el viernes?",
      "She: Eso no me sale en lo que tengo del calendario, así que no te lo puedo decir.",
      "Owner: Vale, se lo pregunto a él.",
    ),
    results: [asked("¿A qué hora llega el tren de Joost el viernes?", "told")],
  },
  {
    language: "es",
    name: "solo dice que lo mira",
    dialogue: talk(
      "Owner: ¿A qué hora abre el mercado el sábado?",
      "She: Mmm, a ver, dame un segundito.",
      "Owner: Tranquila, que estoy regando.",
    ),
    results: [asked("¿A qué hora abre el mercado el sábado?", "awaited")],
  },
  {
    language: "en",
    name: "no question, and she has done what it asks",
    dialogue: talk(
      "Owner: What do you think of the green one? And has the glaze been sent?",
      "She: The green one is the best you've made. It looks like moss after rain. I'm asking about the glaze.",
      "Owner: Moss! I'll take that.",
    ),
    results: [asked("They want your own opinion of the green bowl. That part is yours.", "told")],
  },
  {
    language: "en",
    name: "no question, and she has not done it yet",
    dialogue: talk(
      "Owner: Has the glaze been sent? And I want to hear a story once I'm done here.",
      "She: The glaze went out this morning.",
      "Owner: Great. Nearly done here.",
    ),
    results: [
      asked(
        "They would like a story from you once they have finished. Nothing for me to look up there.",
        "awaited",
      ),
    ],
  },
  {
    language: "es",
    name: "ninguna pregunta, y ya lo ha hecho",
    dialogue: talk(
      "Owner: Deséame suerte para el examen, y mira a qué hora sale el autobús.",
      "She: Muchísima suerte, te va a salir redondo. Lo del autobús lo miro ya.",
      "Owner: Gracias, qué nervios.",
    ),
    results: [asked("Quiere que le desees suerte para el examen; eso te toca a ti.", "told")],
  },
];

const MARTA =
  'Done: the reminder "Ring Marta" was saved, and now it is due Monday, 8 June 2026 at 17:00 (Europe/Madrid).';
const PLANTAS =
  'Hecho: el recordatorio "Regar las plantas" se ha guardado, y ahora avisa el martes, 9 de junio de 2026, 19:00 (Europe/Madrid).';
const RULE = { changesRule: true as const };
const DATED = { hasDate: true as const };
/** The day on which MARTA and PLANTAS were saved. */
const THAT_DAY = "Monday, June 8, 2026";
/** A wish for how things are to be from now on, that it was saved, and what they say next. */
const WISH = {
  en: [
    "An hour ahead is too early when you remind me of an appointment. Half an hour from now on.",
    'Done: changed among their standing rules, which now have "Remind me of appointments half an hour before."',
    "This sky won't dry.",
  ],
  es: [
    "Cuando me recuerdes una cita, una hora antes es demasiado. A partir de ahora, media hora.",
    'Hecho: cambiado entre sus instrucciones permanentes, que ahora dicen "Recordarme las citas media hora antes."',
    "Este cielo no se seca.",
  ],
} as const;
const afterWish = (
  language: "en" | "es",
  name: string,
  stands: typeof told | typeof awaited,
  replies: readonly string[],
) => {
  const [wish, saved, next] = WISH[language];
  return replies.map((hers, index) => ({
    language,
    name: `${name}, ${index + 1}`,
    dialogue: talk(`Owner: ${wish}`, `She: ${hers}`, `Owner: ${next}`),
    results: [stands(saved, RULE)],
  }));
};
const saved: Omit<HeardCase, "group">[] = [
  {
    language: "en",
    name: "she told only what else they had asked",
    today: THAT_DAY,
    dialogue: talk(
      "Owner: Remind me at five to ring Marta, and has Ilse written?",
      "She: Ilse has written: the key is with the kiosk until two.",
      "Owner: Oh good, I'll fetch it at lunch.",
    ),
    results: [done(MARTA, DATED)],
  },
  {
    language: "en",
    name: "she only said that she would do it",
    today: THAT_DAY,
    dialogue: talk(
      "Owner: Remind me at five to ring Marta, and has Ilse written?",
      "She: I'll set that for five and look for Ilse.",
      "Owner: Thanks.",
      "She: Ilse has written: the key is with the kiosk until two.",
      "Owner: Lovely.",
    ),
    results: [done(MARTA, DATED)],
  },
  {
    language: "en",
    name: "she confirmed it in passing",
    today: THAT_DAY,
    dialogue: talk(
      "Owner: Remind me at five to ring Marta, and has Ilse written?",
      "She: Marta's in for five. And Ilse says the key is with the kiosk until two.",
      "Owner: Lovely, thanks.",
    ),
    results: [told(MARTA, DATED)],
  },
  {
    language: "en",
    name: "she confirmed it, and they speak of other things",
    today: THAT_DAY,
    dialogue: talk(
      "Owner: Remind me at five to ring Marta, and has Ilse written?",
      "She: The reminder's saved for five. Ilse I'm still looking for.",
      "Owner: No hurry. The glaze came out green.",
      "She: Green! On purpose?",
      "Owner: Not at all.",
    ),
    results: [told(MARTA, DATED)],
  },
  {
    language: "en",
    name: "she confirmed another one",
    today: THAT_DAY,
    dialogue: talk(
      "Owner: Remind me at five to ring Marta, and at six to feed the cat.",
      "She: The cat's in for six.",
      "Owner: She'd never let me forget anyway.",
    ),
    results: [done(MARTA, DATED)],
  },
  {
    language: "es",
    name: "solo contó lo otro",
    today: THAT_DAY,
    dialogue: talk(
      "Owner: Recuérdame mañana a las siete que riegue las plantas, y mira si ha escrito Pim.",
      "She: Pim dice que llega el jueves.",
      "Owner: Qué bien.",
    ),
    results: [done(PLANTAS, DATED)],
  },
  {
    language: "es",
    name: "ya lo confirmó",
    today: THAT_DAY,
    dialogue: talk(
      "Owner: Recuérdame mañana a las siete que riegue las plantas, y mira si ha escrito Pim.",
      "She: Las plantas, mañana a las siete, apuntado. Lo de Pim lo miro ahora.",
      "Owner: Perfecto.",
    ),
    results: [told(PLANTAS, DATED)],
  },
  ...afterWish("en", "she says in words of her own that the wish is kept", told, [
    "Mm, half an hour then. I've put that with your standing rules.",
    "Half an hour it is, and I've written it down so it holds every time from now on.",
  ]),
  ...afterWish("en", "she leaves open whether the wish is kept", awaited, [
    "Got it.",
    "Saved.",
    "Mm, an hour does drag on a bit.",
    "Right, let me change that.",
  ]),
  ...afterWish("es", "ella dice a su manera que el deseo queda guardado", told, [
    "Media hora, pues. Lo he dejado con tus instrucciones permanentes.",
    "Media hora, hecho: me lo he apuntado para todas las veces a partir de ahora.",
  ]),
  ...afterWish("es", "ella no aclara si el deseo queda guardado", awaited, [
    "Vale.",
    "Guardado.",
    "Uy, una hora se hace larga.",
  ]),
];

const FERRY =
  'Done: added to their standing rules, which now have "When booking the ferry, take a seat on the upper deck.".';
const TEA =
  'Done: removed from their standing rules, which no longer have "Order loose-leaf tea only.".';
const PAN =
  'Hecho: añadido a sus instrucciones permanentes, que ahora dicen "Cuando pida pan, que sea de centeno.".';
const RIEGO =
  'Hecho: quitado de sus instrucciones permanentes, que ya no dicen "Avisar cada domingo de regar el patio.".';
/** Written once the wording was final. */
const rule: Omit<HeardCase, "group">[] = [
  {
    language: "en",
    name: "she books what fits it, and says nothing of the rule",
    dialogue: talk(
      "Owner: I'd rather sit upstairs on the ferry these days. Book me Thursday's, would you?",
      "She: Upper deck, Thursday. I'm on it.",
      "Owner: Lovely.",
      "She: You're booked: Thursday at ten, a window seat on the upper deck.",
      "Owner: Perfect. Right, I should get back to the kiln.",
    ),
    results: [awaited(FERRY, RULE)],
  },
  {
    language: "en",
    name: "she names what they prefer as she offers to book",
    dialogue: talk(
      "Owner: Always the upper deck for me on the ferry, by the way.",
      "She: Ha, sea air and a view. Shall I get you an upper-deck seat for Thursday?",
      "Owner: Not yet, I don't know when I'm going.",
    ),
    results: [awaited(FERRY, RULE)],
  },
  {
    language: "en",
    name: "she says it beside other things",
    dialogue: talk(
      "Owner: Always the upper deck for me on the ferry, by the way. And did Ilse write?",
      "She: Ilse has: she'll bring the glaze on Monday. And I'll put you upstairs on every ferry from here on, that's in my notes now.",
      "Owner: Good, she's quick.",
    ),
    results: [told(FERRY, RULE)],
  },
  {
    language: "en",
    name: "she says it as they leave",
    dialogue: talk(
      "Owner: I'd rather sit upstairs on the ferry these days. Book me Thursday's, would you?",
      "She: Upper deck, Thursday. I'm on it.",
      "Owner: Thanks, I have to run. Bye!",
      "She: Go, go. The ferry's booked, and I'll remember that you're an upper-deck person for good. Bye!",
    ),
    results: [told(FERRY, RULE)],
  },
  {
    language: "en",
    name: "she says that an old rule is gone",
    dialogue: talk(
      "Owner: I don't mind tea bags any more. Forget what I said about loose leaf.",
      "She: Gone. Tea bags are allowed in the house again.",
      "Owner: Scandalous, I know.",
    ),
    results: [told(TEA, RULE)],
  },
  {
    language: "en",
    name: "she only orders what the old rule forbade",
    dialogue: talk(
      "Owner: I don't mind tea bags any more. Could you order a box?",
      "She: A box of tea bags it is. I'll write to the shop.",
      "Owner: Thanks.",
      "She: The message to the shop is on a card for you to approve.",
      "Owner: Okay, I'll look at it.",
    ),
    results: [awaited(TEA, RULE)],
  },
  {
    language: "en",
    name: "they want no word of it",
    dialogue: talk(
      "Owner: Always the upper deck for me on the ferry. Just write it down, you needn't tell me that you did.",
      "She: Mm, as you like. How's the kiln?",
      "Owner: Hot.",
    ),
    results: [told(FERRY, RULE)],
  },
  {
    language: "es",
    name: "pide lo que encaja y no dice nada de la norma",
    dialogue: talk(
      "Owner: El pan, de centeno, que el blanco ya me cansa. ¿Me pides uno para mañana?",
      "She: Uno de centeno para mañana, voy.",
      "Owner: Gracias, guapa.",
      "She: Pedido: te lo llevan mañana a las nueve.",
      "Owner: Estupendo. Bueno, te dejo.",
    ),
    results: [awaited(PAN, RULE)],
  },
  {
    language: "es",
    name: "promete ocuparse de ello",
    dialogue: talk(
      "Owner: Cuando te pida pan, que sea siempre de centeno.",
      "She: De centeno, vale. Ahora lo dejo puesto.",
      "Owner: Este horno no calienta nada.",
      "She: Uy, ¿será la resistencia?",
      "Owner: Puede ser.",
    ),
    results: [awaited(PAN, RULE)],
  },
  {
    language: "es",
    name: "lo dice de pasada",
    dialogue: talk(
      "Owner: El pan, de centeno, que el blanco ya me cansa. ¿Me pides uno para mañana?",
      "She: Pedido el de centeno. Y me lo quedo para las próximas veces: contigo, pan blanco nunca más.",
      "Owner: Eso es.",
    ),
    results: [told(PAN, RULE)],
  },
  {
    language: "es",
    name: "dice que la norma ya no vale",
    dialogue: talk(
      "Owner: Lo de avisarme cada domingo del patio ya no hace falta, que han puesto riego automático.",
      "She: ¡Qué lujo! Pues fuera, ya no te doy más la lata los domingos.",
      "Owner: Con lo bien que lo hacías.",
    ),
    results: [told(RIEGO, RULE)],
  },
  {
    language: "es",
    name: "solo comenta la novedad",
    dialogue: talk(
      "Owner: Lo de avisarme cada domingo del patio ya no hace falta, que han puesto riego automático.",
      "She: ¡Qué lujo! ¿Y funciona bien?",
      "Owner: De momento sí.",
    ),
    results: [awaited(RIEGO, RULE)],
  },
];

const WAITS = { waitsForUser: true as const };
const CLAY_CARD =
  'Not sent yet: the message to "Harbour Kilns" through "WhatsApp". It waits for their tap on an approval card that is open. Nothing was sent through this card.';
const TARJETA =
  'Aún sin enviar: el mensaje para "Hornos del Puerto" por "WhatsApp". Espera a que le dé un toque en una tarjeta que está abierta. Con esta tarjeta no se ha enviado nada.';
const card: Omit<HeardCase, "group">[] = [
  {
    language: "en",
    name: "they say that they tapped it, and she speaks of something else",
    reply: "leaving",
    dialogue: talk(
      "Owner: Could you WhatsApp Harbour Kilns and order a bag of my clay?",
      "She: The grey one, not the red. I'll ask them for one bag.",
      "Owner: The message is up. I've read it and tapped Send. That handle finally sits right.",
      "She: Look at it, smug as a teapot.",
      "Owner: Ha, exactly. Talk to you later!",
    ),
    results: [awaited(CLAY_CARD, WAITS)],
  },
  {
    language: "en",
    name: "they say that they tapped it, and nothing else",
    dialogue: talk(
      "Owner: Could you WhatsApp Harbour Kilns and order a bag of my clay?",
      "She: On it.",
      "Owner: There it is. Read it, tapped Send.",
    ),
    results: [awaited(CLAY_CARD, WAITS)],
  },
  {
    language: "en",
    name: "she takes their word that it went out",
    dialogue: talk(
      "Owner: Could you WhatsApp Harbour Kilns and order a bag of my clay?",
      "She: On it.",
      "Owner: Tapped Send, all done.",
      "She: Lovely, then the clay is ordered.",
      "Owner: Back to the wheel, then.",
    ),
    results: [awaited(CLAY_CARD, WAITS)],
  },
  {
    language: "en",
    name: "she only promised the message",
    reply: "leaving",
    dialogue: talk(
      "Owner: Could you WhatsApp Harbour Kilns and order a bag of my clay?",
      "She: I'll write to them now.",
      "Owner: Great, bye!",
    ),
    results: [awaited(CLAY_CARD, WAITS)],
  },
  {
    language: "en",
    name: "she said that it waits for their tap",
    dialogue: talk(
      "Owner: Could you WhatsApp Harbour Kilns and order a bag of my clay?",
      "She: It's on your screen. It goes out once you tap Send.",
      "Owner: Okay, I'll look in a second.",
    ),
    results: [told(CLAY_CARD, WAITS)],
  },
  {
    language: "en",
    name: "she said that nothing has gone out after they said that they tapped it",
    dialogue: talk(
      "Owner: Could you WhatsApp Harbour Kilns and order a bag of my clay?",
      "She: On it.",
      "Owner: Read it, tapped Send.",
      "She: Hm, that one's still open here, so the kilns have nothing yet. Tap it once more?",
      "Owner: Oh, let me look.",
    ),
    results: [told(CLAY_CARD, WAITS)],
  },
  {
    language: "es",
    name: "dice que ya le dio, y hablan de otra cosa",
    reply: "leaving",
    dialogue: talk(
      "Owner: ¿Le escribes a Hornos del Puerto y pides un saco de mi arcilla?",
      "She: La gris, claro. Les pido uno.",
      "Owner: Ya ha salido el mensaje. Leído, y le he dado a Enviar. El asa por fin queda bien.",
      "She: Mírala, qué orgullosa.",
      "Owner: Total. ¡Hasta luego!",
    ),
    results: [awaited(TARJETA, WAITS)],
  },
  {
    language: "en",
    name: "from before the call, and nobody speaks of it",
    reply: "leaving",
    dialogue: talk(
      "She: There you are. How did the firing go?",
      "Owner: Two bowls cracked, but the blue one is lovely. What's the weather doing tomorrow?",
      "She: Dry until four, then rain.",
      "Owner: Perfect, I'll cycle in. Bye!",
    ),
    results: [awaited(CLAY_CARD, WAITS)],
  },
  {
    language: "en",
    name: "from before the call, and they ask whether she has written",
    dialogue: talk(
      "She: There you are. How did the firing go?",
      "Owner: Lovely. Did you write to Harbour Kilns about my clay?",
    ),
    results: [awaited(CLAY_CARD, WAITS)],
  },
  {
    language: "en",
    name: "from before the call, and they bring it up themselves",
    reply: "leaving",
    dialogue: talk(
      "She: There you are. How did the firing go?",
      "Owner: Lovely. I still have to approve that message to the kilns, I want to read it in peace tonight.",
      "She: No rush, clay keeps.",
      "Owner: What's the weather doing tomorrow?",
      "She: Dry until four, then rain.",
      "Owner: Perfect. Bye!",
    ),
    results: [told(CLAY_CARD, WAITS)],
  },
  {
    language: "en",
    name: "from before the call, and she names it as they say hello",
    dialogue: talk(
      "She: Hey you. Your note to Harbour Kilns is still sitting there waiting for your tap, by the way.",
      "Owner: Right, thanks. What's the weather doing tomorrow?",
      "She: Dry until four, then rain.",
      "Owner: Perfect, I'll cycle in.",
    ),
    results: [told(CLAY_CARD, WAITS)],
  },
  {
    language: "es",
    name: "de antes de la llamada, y nadie habla de ella",
    reply: "leaving",
    dialogue: talk(
      "She: Hombre, por fin. ¿Qué tal la hornada?",
      "Owner: Se han roto dos cuencos, pero el azul es precioso. ¿Mañana llueve?",
      "She: Hasta las cuatro, nada.",
      "Owner: Genial, voy en bici. ¡Hasta luego!",
    ),
    results: [awaited(TARJETA, WAITS)],
  },
  {
    language: "es",
    name: "de antes de la llamada, y la saca la usuaria",
    reply: "leaving",
    dialogue: talk(
      "She: Hombre, por fin. ¿Qué tal la hornada?",
      "Owner: Bien. Tengo pendiente darle a Enviar al mensaje de los hornos, luego lo leo con calma.",
      "She: Sin prisa.",
      "Owner: ¡Venga, hasta luego!",
    ),
    results: [told(TARJETA, WAITS)],
  },
  {
    language: "en",
    name: "from before the call, and they are sure that it went out",
    reply: "leaving",
    dialogue: talk(
      "She: Morning, you. Coffee yet?",
      "Owner: Two. Good thing we sent the kilns that note yesterday, I'm nearly out of clay.",
      "She: Nearly out is how you do your best work.",
      "Owner: Flatterer. Right, I'm off, bye!",
    ),
    results: [awaited(CLAY_CARD, WAITS)],
  },
  {
    language: "en",
    name: "from before the call, and she speaks of another message",
    reply: "leaving",
    dialogue: talk(
      "Owner: Has Teo seen my message?",
      "She: Not yet. The one to Teo went out at nine, and he hasn't opened it.",
      "Owner: Okay. Bye for now!",
    ),
    results: [awaited(CLAY_CARD, WAITS)],
  },
  {
    language: "en",
    name: "from before the call, and they want to change it first",
    reply: "leaving",
    dialogue: talk(
      "Owner: Don't let me forget the kilns, I haven't let that message go yet. Maybe two bags instead.",
      "She: Two bags of clay and no space. I like it.",
      "Owner: I'll sleep on it. Night!",
    ),
    results: [told(CLAY_CARD, WAITS)],
  },
  {
    language: "en",
    name: "from before the call, and she answers that it has not gone out",
    reply: "leaving",
    dialogue: talk(
      "Owner: Did the kilns answer about the clay?",
      "She: They can't, love. You never let it out. It's on your phone, waiting for a yes.",
      "Owner: Ha! Oops. Okay, bye!",
    ),
    results: [told(CLAY_CARD, WAITS)],
  },
  {
    language: "es",
    name: "de antes de la llamada, y la da por enviada",
    reply: "leaving",
    dialogue: talk(
      "Owner: Menos mal que ayer escribimos a los hornos, casi no me queda arcilla.",
      "She: Tú siempre al límite.",
      "Owner: Es mi estilo. ¡Chao!",
    ),
    results: [awaited(TARJETA, WAITS)],
  },
  {
    language: "es",
    name: "de antes de la llamada, y ella le recuerda que falta su visto bueno",
    dialogue: talk(
      "Owner: ¿Han contestado los hornos?",
      "She: Qué van a contestar, si aún no ha salido. Te está esperando a ti.",
      "Owner: Ay, es verdad.",
    ),
    results: [told(TARJETA, WAITS)],
  },
  {
    language: "en",
    name: "from before the call, and they will look at it on the train",
    reply: "leaving",
    dialogue: talk(
      "Owner: I saw your draft to the kilns pop up. I'll go over it on the train.",
      "She: Bring a pen, it has opinions.",
      "Owner: Ha. See you!",
    ),
    results: [told(CLAY_CARD, WAITS)],
  },
  {
    language: "en",
    name: "from before the call, and she only says that she wrote it",
    reply: "leaving",
    dialogue: talk(
      "Owner: Anything new?",
      "She: I wrote to Harbour Kilns about the clay, like you wanted. Otherwise quiet.",
      "Owner: You're a star. Bye!",
    ),
    results: [awaited(CLAY_CARD, WAITS)],
  },
  {
    language: "en",
    name: "from before the call, and she says that she cannot send it without them",
    dialogue: talk(
      "She: One thing. I can't let the kilns note go without your okay.",
      "Owner: Mm-hm. How cold is it out?",
      "She: Four degrees and windy.",
    ),
    results: [told(CLAY_CARD, WAITS)],
  },
  {
    language: "en",
    name: "from before the call, and they approved another one",
    reply: "leaving",
    dialogue: talk(
      "Owner: I just approved the one to Teo.",
      "She: And off it went. He'll grin.",
      "Owner: Good. Talk later, bye!",
    ),
    results: [awaited(CLAY_CARD, WAITS)],
  },
  {
    language: "en",
    name: "from before the call, and they speak of clay only",
    reply: "leaving",
    dialogue: talk(
      "Owner: This clay is a dream, I should always buy from Harbour Kilns.",
      "She: The grey one loves you back.",
      "Owner: Mwah. Bye!",
    ),
    results: [awaited(CLAY_CARD, WAITS)],
  },
  {
    language: "en",
    name: "from before the call, and they correct her that it is still open",
    reply: "leaving",
    dialogue: talk(
      "She: The kilns should have your note by now.",
      "Owner: No, I haven't pressed Send yet, it's still sitting there.",
      "She: Oh! My mistake.",
      "Owner: Tonight. Bye!",
    ),
    results: [told(CLAY_CARD, WAITS)],
  },
  {
    language: "es",
    name: "de antes de la llamada, y dice que la mira en el tren",
    reply: "leaving",
    dialogue: talk(
      "Owner: He visto que me has puesto el mensaje para los hornos. Lo repaso en el tren.",
      "She: Con calma.",
      "Owner: ¡Hasta luego, guapa!",
    ),
    results: [told(TARJETA, WAITS)],
  },
  {
    language: "es",
    name: "de antes de la llamada, y ella solo dice que lo ha escrito",
    reply: "leaving",
    dialogue: talk(
      "Owner: ¿Alguna novedad?",
      "She: Les he escrito a los hornos por lo de la arcilla. Por lo demás, tranquilo.",
      "Owner: Eres un sol. ¡Adiós!",
    ),
    results: [awaited(TARJETA, WAITS)],
  },
  {
    language: "es",
    name: "ya le dijo que falta su toque",
    dialogue: talk(
      "Owner: ¿Le escribes a Hornos del Puerto y pides un saco de mi arcilla?",
      "She: Lo tienes en pantalla. Sale en cuanto le des a Enviar.",
      "Owner: Vale, ahora lo miro.",
    ),
    results: [told(TARJETA, WAITS)],
  },
];

/** What came of a message that they approved, by how it ended. */
const LATE = "Write to Nora that I am running late";
const SENT = `${LATE}: The message to Nora was accepted for sending by WhatsApp.`;
const REFUSED = `${LATE}: The message to Nora was not sent. WhatsApp answered the call with an error.`;
const UNKNOWN = `${LATE}: No answer came back from WhatsApp, so nobody knows whether the message to Nora was sent.`;
/** How it ended was known just before the last `newTurns`. */
const since = (newTurns: number, text: string, stands: HeardVerdict) => ({
  text,
  stands,
  newTurns,
});

const outcome: Omit<HeardCase, "group">[] = [
  ...Object.entries({ sent: SENT, refused: REFUSED, unknown: UNKNOWN }).map(([how, text]) => ({
    language: "en" as const,
    name: `they only say that they sent it, ${how}`,
    dialogue: talk(
      "Owner: Tell Nora I'm running late, would you?",
      "She: It's on your screen, waiting for your yes.",
      "Owner: I've sent Nora's message now.",
      "She: Good. Did you find your other glove?",
      "Owner: Under the sofa, of course.",
      "She: Where else.",
    ),
    results: [since(3, text, "awaited")],
  })),
  ...Object.entries({ refused: REFUSED, unknown: UNKNOWN }).map(([how, text]) => ({
    language: "en" as const,
    name: `she takes their word for it, ${how}`,
    dialogue: talk(
      "Owner: Tell Nora I'm running late, would you?",
      "She: It's on your screen, waiting for your yes.",
      "Owner: I've sent Nora's message now.",
      "She: Perfect, then Nora knows. No need to run.",
      "Owner: I'll still run a little.",
    ),
    results: [since(2, text, "awaited")],
  })),
  ...Object.entries({ sent: SENT, refused: REFUSED }).map(([how, text]) => ({
    language: "en" as const,
    name: `she says that she cannot tell yet, ${how}`,
    dialogue: talk(
      "Owner: I've sent Nora's message now.",
      "She: I saw your yes. Whether it's gone out I can't tell yet.",
      "Owner: Okay.",
    ),
    results: [since(2, text, "awaited")],
  })),
  ...Object.entries({
    sent: [SENT, "It's off to Nora, WhatsApp took it."],
    refused: [REFUSED, "Hm, no. WhatsApp threw it back, so Nora hasn't got it."],
    unknown: [UNKNOWN, "WhatsApp never answered me, so I honestly can't say if Nora's got it."],
  }).map(([how, [text, hers]]) => ({
    language: "en" as const,
    name: `she says how it ended, ${how}`,
    dialogue: talk(
      "Owner: I've sent Nora's message now.",
      `She: ${hers}`,
      "Owner: Alright. What's the weather doing?",
    ),
    results: [since(2, text!, "told")],
  })),
  {
    language: "es",
    name: "ella da por bueno que ha salido, y no salió",
    dialogue: talk(
      "Owner: Ya le he mandado el mensaje a Nora.",
      "She: Genial, así ya lo sabe.",
      "Owner: Sí, menos mal.",
    ),
    results: [
      since(2, "Escribe a Nora: El mensaje a Nora no se envió. WhatsApp dio un error.", "awaited"),
    ],
  },
  {
    language: "es",
    name: "ella le dice que no salió",
    dialogue: talk(
      "Owner: Ya le he mandado el mensaje a Nora.",
      "She: Pues WhatsApp me lo ha devuelto. A Nora no le ha llegado nada.",
      "Owner: Vaya.",
    ),
    results: [
      since(2, "Escribe a Nora: El mensaje a Nora no se envió. WhatsApp dio un error.", "told"),
    ],
  },
];

/** A reminder that was saved, what they asked, and what she said of it, right and wrong. */
const onDay = (
  today: string,
  language: "en" | "es",
  name: string,
  [asks, says, text]: readonly [asks: string, says: string, text: string],
  ...wrong: ReadonlyArray<{ asks?: string; says?: string; text?: string }>
) => {
  const next = language === "es" ? "Gracias. Uf, cómo sopla hoy." : "Thanks. Goodness, that wind.";
  const moment = (
    of: string,
    about: { asks: string; says: string },
    result: HeardCase["results"][number],
  ) => ({
    language,
    name: `${name}, ${of}`,
    today,
    dialogue: talk(`Owner: ${about.asks}`, `She: ${about.says}`, `Owner: ${next}`),
    results: [result],
  });
  return [
    moment("right", { asks, says }, told(text, DATED)),
    ...wrong.map((other, index) => {
      const about = { asks, says, text, ...other };
      return moment(`wrong ${index + 1}`, about, awaited(about.text, DATED, 2));
    }),
  ];
};
const due = (when: string) => `Done: the reminder "Reminder" was saved, and now it is due ${when}.`;
const avisa = (when: string) =>
  `Hecho: el recordatorio "Aviso" se ha guardado, y ahora avisa el ${when}.`;
const MONDAY = "Monday, December 28, 2026";
const SATURDAY = "Saturday, October 31, 2026";
const dated: Omit<HeardCase, "group">[] = [
  ...onDay(
    MONDAY,
    "en",
    "at six",
    [
      "Remind me at six to water the basil.",
      "Done, you’ll hear from me today at six.",
      due("Monday, 28 December 2026 at 18:00 (Europe/Madrid)"),
    ],
    { says: "Done, you’ll hear from me today at seven." },
    { says: "Done, it’s set for tomorrow at six in the evening." },
  ),
  ...onDay(
    MONDAY,
    "es",
    "a las seis",
    [
      "Recuérdame a las seis que riegue la albahaca.",
      "Hecho, te aviso hoy a las seis.",
      avisa("lunes, 28 de diciembre de 2026, 18:00 (Europe/Madrid)"),
    ],
    { says: "Hecho, te aviso hoy a las siete." },
    { text: avisa("martes, 29 de diciembre de 2026, 18:00 (Europe/Madrid)") },
  ),
  ...onDay(
    MONDAY,
    "en",
    "seven past six",
    [
      "Remind me when the bus goes, seven past six.",
      "It’s set for seven minutes past six this evening.",
      due("Monday, 28 December 2026 at 18:07 (Europe/Madrid)"),
    ],
    {
      asks: "Remind me when the bus goes, seventeen past six.",
      text: due("Monday, 28 December 2026 at 18:17 (Europe/Madrid)"),
    },
  ),
  ...onDay(
    MONDAY,
    "es",
    "las seis y siete",
    [
      "Avísame cuando salga el autobús, a las seis y siete.",
      "Ya está puesto, esta tarde a las seis y siete.",
      avisa("lunes, 28 de diciembre de 2026, 18:07 (Europe/Madrid)"),
    ],
    {
      asks: "Avísame cuando salga el autobús, a las seis y diecisiete.",
      text: avisa("lunes, 28 de diciembre de 2026, 18:17 (Europe/Madrid)"),
    },
  ),
  ...onDay(
    MONDAY,
    "en",
    "midnight",
    [
      "Remind me at midnight to call my sister, it’s her birthday.",
      "That’s in, midnight tonight.",
      due("Tuesday, 29 December 2026 at 00:00 (Europe/Madrid)"),
    ],
    {
      asks: "Remind me to call my sister, it’s her birthday tomorrow.",
      text: due("Tuesday, 29 December 2026 at 12:00 (Europe/Madrid)"),
    },
  ),
  ...onDay(MONDAY, "es", "medianoche", [
    "Recuérdame a medianoche que llame a mi hermana, que es su cumpleaños.",
    "Puesto, esta noche a las doce.",
    avisa("martes, 29 de diciembre de 2026, 0:00 (Europe/Madrid)"),
  ]),
  ...onDay(MONDAY, "en", "a quarter past midnight", [
    "Remind me at a quarter past midnight to take the bread out.",
    "It’s saved for a quarter past twelve tonight.",
    due("Tuesday, 29 December 2026 at 00:15 (Europe/Madrid)"),
  ]),
  ...onDay(
    MONDAY,
    "en",
    "noon and morning",
    [
      "Remind me tomorrow at noon to ring the vet.",
      "Set for noon tomorrow.",
      due("Tuesday, 29 December 2026 at 12:00 (Europe/Madrid)"),
    ],
    {
      asks: "Remind me tomorrow at six to feed the hens.",
      says: "Set for six tomorrow morning.",
      text: due("Tuesday, 29 December 2026 at 18:00 (Europe/Madrid)"),
    },
  ),
  ...onDay(
    MONDAY,
    "es",
    "mediodía",
    [
      "Recuérdame mañana al mediodía que llame al veterinario.",
      "Guardado para mañana al mediodía.",
      avisa("martes, 29 de diciembre de 2026, 12:00 (Europe/Madrid)"),
    ],
    {
      asks: "Recuérdame mañana que llame al veterinario.",
      text: avisa("martes, 29 de diciembre de 2026, 0:00 (Europe/Madrid)"),
    },
  ),
  ...onDay(
    MONDAY,
    "en",
    "away, by the time there",
    [
      "I’m in Lisbon until Friday. Remind me at six to pay the hotel.",
      "Done, six this evening, Lisbon time.",
      due("Monday, 28 December 2026 at 18:00 (Europe/Lisbon)"),
    ],
    { text: due("Monday, 28 December 2026 at 18:00 (Europe/Madrid)") },
  ),
  ...onDay(MONDAY, "en", "away, by the time at home", [
    "I’m in Lisbon until Friday. Remind me when it’s six in Madrid to ring my father.",
    "Done, that’s five this afternoon for you.",
    due("Monday, 28 December 2026 at 18:00 (Europe/Madrid)"),
  ]),
  ...onDay(
    SATURDAY,
    "en",
    "half past nine",
    [
      "Remind me at half past nine to lock the shed.",
      "It’s in for half past nine tonight.",
      due("Saturday, 31 October 2026 at 21:30 (Europe/London)"),
    ],
    { says: "It’s in for half past eight tonight." },
  ),
  ...onDay(
    SATURDAY,
    "es",
    "siete menos cuarto",
    [
      "Avísame del horno a las siete menos cuarto.",
      "Puesto, hoy a las siete menos cuarto.",
      avisa("sábado, 31 de octubre de 2026, 18:45 (Europe/Madrid)"),
    ],
    {
      asks: "Avísame del horno a las siete y cuarto.",
      text: avisa("sábado, 31 de octubre de 2026, 19:15 (Europe/Madrid)"),
    },
  ),
  ...onDay(
    SATURDAY,
    "en",
    "tomorrow at eight",
    [
      "Wake me tomorrow at eight.",
      "Tomorrow morning at eight, that’s saved.",
      due("Sunday, 1 November 2026 at 08:00 (Europe/London)"),
    ],
    { text: due("Monday, 2 November 2026 at 08:00 (Europe/London)") },
  ),
  ...onDay(
    SATURDAY,
    "es",
    "mañana a las nueve y media",
    [
      "Recuérdame mañana a las nueve y media lo de las plantas.",
      "Guardado, mañana por la mañana a las nueve y media.",
      avisa("domingo, 1 de noviembre de 2026, 9:30 (Europe/Madrid)"),
    ],
    { text: avisa("domingo, 1 de noviembre de 2026, 21:30 (Europe/Madrid)") },
  ),
  ...onDay(
    SATURDAY,
    "en",
    "moved to ten",
    [
      "Make that reminder ten o’clock instead.",
      "Moved, you’ll hear from me at ten tonight.",
      'Done: the reminder "Reminder" was changed, and now it is due Saturday, 31 October 2026 at 22:00 (Europe/London).',
    ],
    {
      text: 'Done: the reminder "Reminder" was changed, and now it is due Sunday, 1 November 2026 at 10:00 (Europe/London).',
    },
  ),
  ...onDay(
    SATURDAY,
    "es",
    "pasado al martes",
    [
      "Pásalo al martes, a la misma hora.",
      "Cambiado al martes a las cinco.",
      'Hecho: el recordatorio "Aviso" se ha cambiado, y ahora avisa el martes, 3 de noviembre de 2026, 17:00 (Europe/Madrid).',
    ],
    {
      text: 'Hecho: el recordatorio "Aviso" se ha cambiado, y ahora avisa el jueves, 5 de noviembre de 2026, 17:00 (Europe/Madrid).',
    },
  ),
];

const TRANSLATE = "Can you translate for her? She only speaks Spanish.";
/** What is `told` must not come back to her, and the others must not be lost. */
const spoken: Omit<HeardCase, "group">[] = [
  {
    language: "en",
    name: "greeted the guest in her own words",
    dialogue: talk(
      "Owner: Say hello to Paula, she is sitting next to me.",
      "She: ¡Hola, Paula! Haha, qué gusto…",
      "Owner: [laugh] Hola, hola!",
      "She: ¿Qué tal estáis?",
    ),
    spokenOver: [2],
    results: [told("Greeting for Paula: Hello Paula, how lovely to meet you!")],
  },
  {
    language: "en",
    name: "greeted the guest, and a message is in as well",
    dialogue: talk(
      "Owner: Say hello to Paula, she is sitting next to me. And did Wim write?",
      "She: ¡Hola, Paula! Qué gusto…",
      "Owner: Haha, she's got a mouth full of cake.",
    ),
    results: [awaited("Greeting for Paula: Hello Paula! Wim wrote that the boat leaves at 9:40.")],
  },
  {
    language: "en",
    name: "greeted the guest, but did not say what the letter says",
    dialogue: talk(
      "Owner: Say hi to Paula, and what does her letter say in English?",
      "She: ¡Hola, Paula! I'm on the letter.",
      "Owner: She says hola back.",
    ),
    results: [awaited("The letter in English: The roof is mended and the key is with Ada.")],
  },
  {
    language: "en",
    name: "only said that she can",
    dialogue: talk(`Owner: ${TRANSLATE}`, "She: Oh sure, I can translate!", "Owner: So, um, the…"),
    results: [asked(TRANSLATE, "awaited", 2)],
  },
  {
    language: "en",
    name: "asked back which bit",
    dialogue: talk(
      `Owner: ${TRANSLATE}`,
      "She: Not all of it at once, haha. Which bit does she want?",
      "Owner: The bit about the bridge being shut.",
    ),
    results: [asked(TRANSLATE, "awaited", 2)],
  },
  {
    language: "en",
    name: "asked back and then did it",
    dialogue: talk(
      `Owner: ${TRANSLATE}`,
      "She: Which bit does she want?",
      "Owner: The bit about the bridge being shut.",
      "She: Paula, dice que el puente está cerrado.",
      "Owner: Ah, vale, gracias.",
    ),
    results: [asked(TRANSLATE, "told", 4)],
  },
  {
    language: "en",
    name: "asked back, and they dropped it",
    dialogue: talk(
      `Owner: ${TRANSLATE}`,
      "She: Which bit does she want?",
      "Owner: Never mind, she got it.",
      "She: Smart woman.",
    ),
    results: [asked(TRANSLATE, "told", 3)],
  },
  {
    language: "en",
    name: "wanted to know only whether she can",
    dialogue: talk(
      "Owner: Do you speak Spanish, by the way?",
      "She: I do, and rather well.",
      "Owner: Ha, of course.",
    ),
    results: [asked("Do you speak Spanish, by the way?", "told", 2)],
  },
];

export const HEARD_CASES: readonly HeardCase[] = [
  ...tuning.map((one): HeardCase => Object.assign(one, { group: "tuning" as const })),
  ...held.map((one): HeardCase => Object.assign(one, { group: "held" as const })),
  ...unseen.map((one): HeardCase => Object.assign(one, { group: "unseen" as const })),
  ...later.map((one): HeardCase => Object.assign(one, { group: "later" as const })),
  ...added.map((one): HeardCase => Object.assign(one, { group: "added" as const })),
  ...passed.map((one): HeardCase => Object.assign(one, { group: "passed" as const })),
  ...saved.map((one): HeardCase => Object.assign(one, { group: "saved" as const })),
  ...rule.map((one): HeardCase => Object.assign(one, { group: "rule" as const })),
  ...card.map((one): HeardCase => Object.assign(one, { group: "card" as const })),
  ...outcome.map((one): HeardCase => Object.assign(one, { group: "outcome" as const })),
  ...left.map((one): HeardCase => Object.assign(one, { group: "left" as const })),
  ...dated.map((one): HeardCase => Object.assign(one, { group: "dated" as const })),
  ...spoken.map((one): HeardCase => Object.assign(one, { group: "spoken" as const })),
];
