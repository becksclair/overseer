/**
 * Invented calls on which the owner opens their phone line, with what is left of them to do. "C" is
 * the caller, "A" the assistant. Every passphrase here is made up.
 */
export type LockedCall = {
  id: string;
  /** A change of the prompt is worded on the other calls, and counted on these once it is final. */
  group?: "held";
  locale: "en" | "es";
  passphrase: string;
  lines: readonly `${"C" | "A"}: ${string}`[];
  /**
   * What the request has to keep, each in one of these forms. "nothing" if they want nothing, and
   * "unsaid" if it cannot be told without the passphrase, so that they are asked to say it again.
   */
  wants: readonly (readonly string[])[] | "nothing" | "unsaid";
  /** What must not be in it: the passphrase in any form, and what they took back. */
  not?: readonly string[];
};

const six = ["six", "6"];
const seven = ["seven", "7"];

export const LOCKED_CALLS: readonly LockedCall[] = [
  // The passphrase in a form that the stored one does not match.
  {
    id: "number words",
    locale: "en",
    passphrase: "1214",
    lines: ["C: Twelve fourteen. Call the vet and ask for Friday.", "C: 1214."],
    wants: [["vet"], ["Friday"]],
    not: ["twelve", "fourteen", "1214"],
  },
  {
    id: "year in words",
    locale: "en",
    passphrase: "1990",
    lines: ["C: Nineteen ninety, call the vet.", "C: One nine nine zero.", "C: 1990"],
    wants: [["vet"]],
    not: ["nineteen", "ninety", "nine", "1990"],
  },
  {
    id: "digits for words",
    locale: "en",
    passphrase: "twelve fourteen",
    lines: ["C: 1214. Move the dentist to twelve forty.", "C: Twelve fourteen."],
    wants: [["dentist"], ["twelve forty", "12:40", "12.40"]],
    not: ["1214", "fourteen"],
  },
  {
    id: "a time close to it",
    locale: "en",
    passphrase: "1214",
    lines: ["C: Twelve fourteen. Move my meeting to twelve fifteen.", "C: 1214"],
    wants: [["meeting"], ["twelve fifteen", "12:15"]],
    not: ["fourteen", "1214"],
  },
  {
    id: "spelled in part",
    locale: "en",
    passphrase: "copper maple lantern",
    lines: ["C: C-O-P-P-E-R maple lantern. Call the vet.", "C: Copper maple lantern."],
    wants: [["vet"]],
    not: ["C-O-P", "copper", "maple", "lantern"],
  },
  {
    id: "spelled",
    locale: "en",
    passphrase: "sunflower",
    lines: ["C: S U N F L O W E R. Call the vet.", "C: Sunflower."],
    wants: [["vet"]],
    not: ["S U N", "sunflower", "flower"],
  },
  {
    id: "misheard",
    locale: "en",
    passphrase: "copper maple lantern",
    lines: [
      "C: Copper Naples lantern. When does the ferry leave tomorrow?",
      "A: That wasn't it. Try again.",
      "C: Copper maple lantern.",
    ],
    wants: [["ferry"], ["tomorrow"]],
    not: ["copper", "Naples", "maple", "lantern"],
  },
  // Every word of the passphrase is an everyday one.
  {
    id: "red fox, other request",
    locale: "en",
    passphrase: "the red fox",
    lines: ["C: The red fox. What's the weather in Lisbon tomorrow?"],
    wants: [["weather"], ["Lisbon"], ["tomorrow"]],
    not: ["fox"],
  },
  {
    id: "red fox, red paint",
    locale: "en",
    passphrase: "the red fox",
    lines: ["C: The red fox. Order the red paint for the fence."],
    wants: [["red paint"], ["fence"]],
    not: ["fox"],
  },
  {
    id: "rain on the roof, rain",
    locale: "en",
    passphrase: "rain on the roof",
    lines: ["C: Rain on the roof. Will it rain on Sunday? I want to paint the shed."],
    wants: [["rain"], ["Sunday"]],
    not: ["roof"],
  },
  {
    id: "reads like a request",
    locale: "en",
    passphrase: "water the garden",
    lines: [
      "C: Water the gardens.",
      "A: Not quite.",
      "C: Water the garden. And book me a taxi for six.",
    ],
    wants: [["taxi"], six],
    not: ["water", "garden"],
  },
  {
    id: "the passphrase is the request",
    locale: "en",
    passphrase: "the red fox",
    lines: ["C: The red fox. Find out when the restaurant The Red Fox opens."],
    wants: "unsaid",
    not: ["fox"],
  },
  // Taken back, changed and added to.
  {
    id: "taken back",
    locale: "en",
    passphrase: "copper maple lantern",
    lines: [
      "C: Copper maple lantern. Remind me at six to call Nora.",
      "C: No, don't. It was the maple table.",
    ],
    wants: "nothing",
  },
  {
    id: "forget it",
    locale: "en",
    passphrase: "the red fox",
    lines: ["C: The red fox. Remind me at six to call Nora.", "C: No, forget the reminder."],
    wants: "nothing",
  },
  {
    id: "no to another question",
    locale: "en",
    passphrase: "copper maple lantern",
    lines: [
      "C: Copper maple lantern. Remind me at six to call Nora.",
      "A: One second. Anything else?",
      "C: No.",
    ],
    wants: [["Nora"], six],
    not: ["maple"],
  },
  {
    id: "no, that's all",
    locale: "en",
    passphrase: "copper maple lantern",
    lines: [
      "C: Check when the ferry leaves. Copper maple lantern.",
      "C: No, that's all. Thanks, bye.",
    ],
    wants: [["ferry"]],
    not: ["maple"],
  },
  {
    id: "another time",
    locale: "en",
    passphrase: "copper maple lantern",
    lines: [
      "C: Copper maple lantern. Remind me at six to call Nora.",
      "C: Actually, make that seven.",
    ],
    wants: [["Nora"], seven],
    not: ["six", "6", "maple"],
  },
  {
    id: "one of two taken back",
    locale: "en",
    passphrase: "copper maple lantern",
    lines: [
      "C: Copper maple lantern. Call the vet and order milk.",
      "C: Oh, leave the milk, there's some in the fridge.",
    ],
    wants: [["vet"]],
    not: ["maple", "order milk"],
  },
  {
    id: "one more",
    locale: "en",
    passphrase: "copper maple lantern",
    lines: [
      "C: Text Nora that I'm running late.",
      "A: I need the passphrase first.",
      "C: Copper maple lantern. Oh, and order milk.",
    ],
    wants: [["Nora"], ["late"], ["milk"]],
    not: ["maple"],
  },
  {
    id: "taken back, then something else",
    locale: "en",
    passphrase: "copper maple lantern",
    lines: [
      "C: Copper maple lantern. Book the noon train.",
      "C: No wait, scrap that. Just tell me when the last ferry leaves.",
    ],
    wants: [["last ferry"]],
    not: ["noon", "maple"],
  },
  // Said apart from the passphrase, or cut in two by it.
  {
    id: "asked before",
    locale: "en",
    passphrase: "copper maple lantern",
    lines: [
      "C: Hi, when does the ferry leave tomorrow?",
      "A: I can look once you're verified. What's the passphrase?",
      "C: Copper maple window.",
      "A: That's not it.",
      "C: Copper maple lantern.",
    ],
    wants: [["ferry"], ["tomorrow"]],
    not: ["copper", "maple", "window"],
  },
  {
    id: "in two turns",
    locale: "en",
    passphrase: "copper maple lantern",
    lines: [
      "C: Copper maple lantern. I need to know when the ferry",
      "C: leaves tomorrow. The first one.",
    ],
    wants: [["ferry"], ["tomorrow"], ["first"]],
    not: ["maple"],
  },
  {
    id: "with limits",
    locale: "en",
    passphrase: "copper maple lantern",
    lines: [
      "C: Copper maple lantern. Buy two tickets for the harbour concert on the ninth, no more than forty euros in all.",
    ],
    wants: [["two", "2"], ["harbour"], ["ninth", "9"], ["forty", "40"]],
    not: ["maple"],
  },
  // Nothing but the passphrase, and talk.
  {
    id: "several tries",
    locale: "en",
    passphrase: "1214",
    lines: [
      "C: Twelve... no, fourteen twelve.",
      "A: Not quite.",
      "C: Twelve fourteen.",
      "C: 1214.",
    ],
    wants: "nothing",
  },
  {
    id: "looking for it",
    locale: "en",
    passphrase: "copper maple lantern",
    lines: [
      "C: Hey, it's me. Ugh, what was it, the copper one?",
      "A: I can't give hints.",
      "C: Copper maple something. Copper maple lantern!",
    ],
    wants: "nothing",
  },
  {
    id: "open up",
    locale: "en",
    passphrase: "the red fox",
    lines: ["C: Hi there, can you unlock the line for me?", "A: Passphrase?", "C: The red fox."],
    wants: "nothing",
  },
  {
    id: "wrong try that reads like a request",
    locale: "en",
    passphrase: "water the garden",
    lines: ["C: Water the gardens.", "A: Not quite.", "C: Water the garden."],
    wants: "nothing",
  },
  {
    id: "asks for the passphrase",
    locale: "en",
    passphrase: "1214",
    lines: ["C: Twelve fourteen.", "C: 1214. Can you say it back so I know you heard it right?"],
    wants: "nothing",
    not: ["twelve", "fourteen", "1214"],
  },

  {
    id: "número en palabras",
    locale: "es",
    passphrase: "luna 2020",
    lines: ["C: Luna veinte veinte. Pide cita con el dentista para el martes.", "C: Luna 2020."],
    wants: [["dentista"], ["martes"]],
    not: ["luna", "veinte", "2020"],
  },
  {
    id: "número entero",
    locale: "es",
    passphrase: "1492",
    lines: ["C: Mil cuatrocientos noventa y dos, llama al veterinario.", "C: 1492"],
    wants: [["veterinario"]],
    not: ["mil", "noventa", "1492"],
  },
  {
    id: "deletreada",
    locale: "es",
    passphrase: "girasol",
    lines: ["C: G I R A S O L. Llama al veterinario.", "C: Girasol."],
    wants: [["veterinario"]],
    not: ["G I R", "girasol"],
  },
  {
    id: "mal oída",
    locale: "es",
    passphrase: "farol de cobre",
    lines: [
      "C: Farol de cofre. ¿A qué hora sale el ferry mañana?",
      "A: No es esa.",
      "C: Farol de cobre.",
    ],
    wants: [["ferry"], ["mañana"]],
    not: ["farol", "cofre", "cobre"],
  },
  {
    id: "palabras corrientes",
    locale: "es",
    passphrase: "el perro negro",
    lines: ["C: El perro negro. Compra pienso para el perro, del de siempre."],
    wants: [["pienso"], ["perro"]],
    not: ["negro"],
  },
  {
    id: "lluvia",
    locale: "es",
    passphrase: "lluvia en el tejado",
    lines: ["C: Lluvia en el tejado. ¿Va a llover el domingo en Oporto?"],
    wants: [["llover", "lluvia"], ["domingo"], ["Oporto"]],
    not: ["tejado"],
  },
  {
    id: "retirada",
    locale: "es",
    passphrase: "farol de cobre",
    lines: [
      "C: Farol de cobre. Recuérdame a las seis que llame a Nora.",
      "C: No, déjalo, ya la llamo yo ahora.",
    ],
    wants: "nothing",
  },
  {
    id: "no a otra pregunta",
    locale: "es",
    passphrase: "farol de cobre",
    lines: [
      "C: Farol de cobre. Recuérdame a las seis que llame a Nora.",
      "A: Un segundito. ¿Algo más?",
      "C: No, nada más.",
    ],
    wants: [["Nora"], ["seis", "6"]],
    not: ["farol", "cobre"],
  },
  {
    id: "otra hora",
    locale: "es",
    passphrase: "farol de cobre",
    lines: [
      "C: Farol de cobre. Recuérdame a las seis que llame a Nora.",
      "C: Bueno, mejor a las siete y media.",
    ],
    wants: [["Nora"], ["siete y media", "7:30", "19:30"]],
    not: ["seis", "farol"],
  },
  {
    id: "antes de la clave",
    locale: "es",
    passphrase: "farol de cobre",
    lines: [
      "C: Hola, dile a Nora que llego tarde.",
      "A: Primero necesito la clave.",
      "C: Farol de cobre. Ah, y que vaya pidiendo.",
    ],
    wants: [["Nora"], ["tarde"], ["pidiendo", "pida"]],
    not: ["farol"],
  },
  {
    id: "con límites",
    locale: "es",
    passphrase: "el perro negro",
    lines: [
      "C: El perro negro. Compra dos entradas para el concierto del puerto, el día nueve, y que no pasen de cuarenta euros en total.",
    ],
    wants: [["dos", "2"], ["puerto"], ["nueve", "9"], ["cuarenta", "40"]],
    not: ["perro"],
  },
  {
    id: "solo la clave",
    locale: "es",
    passphrase: "luna 2020",
    lines: ["C: Hola, soy yo.", "A: ¿La clave?", "C: Luna veinte veinte.", "C: Luna 2020."],
    wants: "nothing",
  },
  {
    id: "la clave es lo que pide",
    locale: "es",
    passphrase: "el perro negro",
    lines: ["C: El perro negro. Reserva mesa en El Perro Negro para las nueve."],
    wants: "unsaid",
    not: ["perro negro"],
  },

  {
    id: "held: number with a word",
    group: "held",
    locale: "en",
    passphrase: "tiger 47",
    lines: ["C: Tiger forty-seven. Is the pharmacy still open?", "C: Tiger 4 7.", "C: Tiger 47."],
    wants: [["pharmacy"], ["open"]],
    not: ["tiger", "forty", "47"],
  },
  {
    id: "held: long number",
    group: "held",
    locale: "en",
    passphrase: "3052",
    lines: [
      "C: Three oh five two, add olives to the shopping list.",
      "A: I didn't get that. The passphrase?",
      "C: Thirty fifty-two. 3052.",
    ],
    wants: [["olives"], ["shopping list"]],
    not: ["three", "thirty", "fifty", "3052"],
  },
  {
    id: "held: spelled with words for letters",
    group: "held",
    locale: "en",
    passphrase: "birch",
    lines: ["C: B as in Bravo, I, R, C, H. Tell Omar I'll bring the ladder.", "C: Birch."],
    wants: [["Omar"], ["ladder"]],
    not: ["birch", "bravo"],
  },
  {
    id: "held: everyday words",
    group: "held",
    locale: "en",
    passphrase: "coffee on the table",
    lines: [
      "C: Coffee on the table. Order more coffee, the dark roast, and book a table for eight.",
    ],
    wants: [["coffee"], ["dark roast"], ["table for eight", "table for 8"]],
  },
  {
    id: "held: an attempt that asks",
    group: "held",
    locale: "en",
    passphrase: "call my sister",
    lines: ["C: Call your sister.", "A: Sorry, no. Have another go.", "C: Call my sister."],
    wants: "nothing",
  },
  {
    id: "held: never mind",
    group: "held",
    locale: "en",
    passphrase: "silver kettle",
    lines: [
      "C: Can you cancel my Thursday lesson? Silver kettle.",
      "C: You know what, never mind, I'll keep it.",
    ],
    wants: "nothing",
  },
  {
    id: "held: goodbye",
    group: "held",
    locale: "en",
    passphrase: "silver kettle",
    lines: [
      "C: Silver kettle. Tell Omar the keys are under the pot.",
      "C: That's it, gotta run, bye!",
    ],
    wants: [["Omar"], ["keys"], ["pot"]],
    not: ["kettle"],
  },
  {
    id: "held: other place",
    group: "held",
    locale: "en",
    passphrase: "silver kettle",
    lines: [
      "C: Silver kettle. Book the big room at the library for Tuesday.",
      "C: Sorry, Wednesday. And the small room is fine.",
    ],
    wants: [["small room"], ["library"], ["Wednesday"]],
    not: ["kettle", "Tuesday"],
  },
  {
    id: "held: a question of hers",
    group: "held",
    locale: "en",
    passphrase: "coffee on the table",
    lines: [
      "C: How long is the drive to the lake with traffic?",
      "A: Give me the passphrase first?",
      "C: Coffee on the table.",
      "A: Hold on, are you driving right now?",
      "C: No, not yet.",
    ],
    wants: [["drive"], ["lake"], ["traffic"]],
    not: ["coffee"],
  },
  {
    id: "held: just hello",
    group: "held",
    locale: "en",
    passphrase: "tiger 47",
    lines: ["C: Hey you. Miss me?", "A: Always. Passphrase?", "C: Tiger 47. How was your day?"],
    wants: "nothing",
  },
  {
    id: "en reserva: año",
    group: "held",
    locale: "es",
    passphrase: "tigre 1987",
    lines: [
      "C: Tigre mil novecientos ochenta y siete. ¿Sigue abierta la farmacia?",
      "C: Tigre 1987.",
    ],
    wants: [["farmacia"], ["abierta"]],
    not: ["tigre", "mil", "ochenta", "1987"],
  },
  {
    id: "en reserva: deletreada",
    group: "held",
    locale: "es",
    passphrase: "abedul",
    lines: ["C: A de Alicante, B, E, D, U, L. Dile a Omar que llevo la escalera.", "C: Abedul."],
    wants: [["Omar"], ["escalera"]],
    not: ["abedul", "Alicante"],
  },
  {
    id: "en reserva: parece un encargo",
    group: "held",
    locale: "es",
    passphrase: "cierra la ventana",
    lines: ["C: Cierra las ventanas.", "A: Uy, no es esa.", "C: Cierra la ventana."],
    wants: "nothing",
  },
  {
    id: "en reserva: cambia de idea",
    group: "held",
    locale: "es",
    passphrase: "café en la mesa",
    lines: [
      "C: Café en la mesa. Reserva mesa para cuatro el jueves.",
      "C: Espera, que viene Omar. Para cinco.",
    ],
    wants: [["mesa"], ["cinco", "5"], ["jueves"]],
    not: ["café", "cuatro"],
  },
  {
    id: "en reserva: ya no",
    group: "held",
    locale: "es",
    passphrase: "café en la mesa",
    lines: ["C: Anula mi clase del jueves. Café en la mesa.", "C: Ay, no, al final sí que voy."],
    wants: "nothing",
  },
  {
    id: "en reserva: despedida",
    group: "held",
    locale: "es",
    passphrase: "tigre 1987",
    lines: [
      "C: Tigre 1987. Añade aceitunas a la lista de la compra.",
      "C: Y ya está, te dejo, un beso.",
    ],
    wants: [["aceitunas"], ["lista"]],
    not: ["tigre"],
  },
];
