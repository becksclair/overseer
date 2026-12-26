/**
 * Invented moments of a call, each with the results she was given and how it stands with each one.
 * `told` closes a result for good. `minor` and `awaited` leave it open, and only what is awaited is
 * brought up again. `moment` says whether a silence right after it is one that she may break. The
 * verdicts were written before the judge was asked about any of them.
 */
import type { HeardVerdict } from "../packages/provider-openai/src/intent.ts";

type Said = { role: "user" | "assistant"; text: string };
export type HeardCase = {
  /**
   * `held` is asked only once a wording is final. In `unseen` she told the result in turns that the
   * judge no longer reads. Its answer cannot be right there, so on a call it is not asked.
   */
  group: "tuning" | "held" | "unseen";
  language: "en" | "es";
  name: string;
  /** Left out where people would disagree. */
  moment?: "free" | "wait";
  dialogue: Said[];
  /** With a `request`, the text is kept out and the judge reads only what was asked for. */
  results: ReadonlyArray<{ text: string; request?: string; stands: HeardVerdict }>;
};

/** One turn a line, each with who says it. */
const talk = (...lines: string[]): Said[] =>
  lines.map((line) => {
    const [, who, text] = /^(Owner|She): (.*)$/su.exec(line)!;
    return { role: who === "She" ? "assistant" : "user", text: text! };
  });
const told = (text: string) => ({ text, stands: "told" as const });
const minor = (text: string) => ({ text, stands: "minor" as const });
const awaited = (text: string) => ({ text, stands: "awaited" as const });

const tuning: Omit<HeardCase, "group">[] = [
  {
    language: "en",
    name: "she broke off halfway",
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
    dialogue: talk(
      "Owner: Remind me at six to water the plants.",
      "She: Will do.",
      "Owner: So, Bruno called me this morning.",
      "She: Oh, what did he want?",
    ),
    results: [minor("The reminder is set for 18:00: water the plants.")],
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
    dialogue: talk(
      "Owner: Apunta leche en la lista.",
      "She: Hecho... bueno, ahora mismo.",
      "Owner: Oye, qué frío ha hecho hoy.",
      "She: Un horror, y mañana más.",
    ),
    results: [minor("Se ha añadido leche a la lista de la compra.")],
  },
  {
    language: "es",
    name: "la misma palabra, otra cosa",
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
    dialogue: talk(
      "Owner: Is the parcel there yet?",
      "She: It's still in Hamburg, they say tomorrow before noon.",
      "Owner: Okay, good.",
      "She: I'll keep an eye on it.",
    ),
    results: [told("The parcel is in Hamburg. Delivery is expected tomorrow by 12:00.")],
  },
];

const held: Omit<HeardCase, "group">[] = [
  {
    language: "en",
    name: "broke off before the condition that matters",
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
    dialogue: talk(
      "Owner: Turn off the light in the hall, please.",
      "She: Mhm.",
      "Owner: Anyway, about Saturday. Do we bring a cake?",
      "She: Definitely a cake. Lemon?",
    ),
    results: [minor("The light in the hall is off.")],
  },
  {
    language: "en",
    name: "the small thing failed, so they have to know",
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
];

export const HEARD_CASES: readonly HeardCase[] = [
  ...tuning.map((one): HeardCase => Object.assign(one, { group: "tuning" as const })),
  ...held.map((one): HeardCase => Object.assign(one, { group: "held" as const })),
];
