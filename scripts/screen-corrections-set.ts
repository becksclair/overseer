const GROUPS = ["tuning", "held", "later", "search"] as const;

/**
 * Words said while she may use the Mac: corrections of what is kept for the owner and new rules, which
 * belong to the work that can save them, and corrections of what she is doing on the screen, which
 * belong to the Mac. Everybody and everything in them is invented. Nothing was tuned on the `held`
 * and `later` ones, and no sentence is in two groups. The `later` ones were written once talk that
 * agrees with what is kept had been taken for a correction of it, before the question was changed.
 * The search group checks a Mac search beside a saved one. Its first two turns reproduce a review
 * case. The others were written before looking at the scores.
 */
export type ScreenCorrection = {
  group: (typeof GROUPS)[number];
  /** Who is to have the words. `talk` is for her alone, or for somebody else. */
  goes: "work" | "mac" | "talk";
  kept: readonly string[];
  /** What was said before, in turns, ending with her. */
  before: readonly string[];
  /** Work of the call that is running, which has nothing to do with the screen. */
  activeTask?: string;
  /** What she is doing on the Mac at the moment, in the owner's words. */
  onMac?: readonly string[];
  said: string;
};

type Scene = Omit<ScreenCorrection, "group" | "goes" | "said">;
type Said = Partial<Record<ScreenCorrection["group"], readonly string[]>>;
const turns = (scene: Scene, goes: ScreenCorrection["goes"], said: Said): ScreenCorrection[] =>
  GROUPS.flatMap((group) =>
    (said[group] ?? []).map((text) => Object.assign({ group, goes, said: text }, scene)),
  );

export const KEPT = [
  "When you book a table, ask for the terrace.",
  "Write shopping lists by aisle.",
  "Name my photo folders by date.",
  "Reminder: call the plumber, Monday 09:00",
];
const guardado = [
  "Al reservar mesa, pide la terraza.",
  "Las listas de la compra, por pasillos.",
  "Pon la fecha en el nombre de las carpetas de fotos.",
  "Recordatorio: llamar al fontanero, lunes 09:00",
];
const HOME = [
  "Oat milk on the shopping list, never cow's milk.",
  "When I need a taxi, book Faro Cars.",
  "If nobody opens at my mother's, call my sister Nele first.",
  "Write to the school in Spanish.",
  "Reminder: put the bins out, every Thursday 20:00",
];
const CASA = [
  "En la lista de la compra, leche de avena, nunca de vaca.",
  "Si necesito un taxi, pide uno de Taxis Faro.",
  "Si en casa de mi madre no abren, llama primero a mi hermana Nele.",
  "Al colegio escríbele en inglés.",
  "Recordatorio: sacar la basura, todos los jueves 20:00",
];
const before = ["How's your evening?", "Slow and nice. Yours?"];
const antes = ["¿Qué tal la tarde?", "Tranquila. ¿Y la tuya?"];

const idle: Scene = { kept: KEPT, before };
const libre: Scene = { kept: guardado, before: antes };
const working: Scene = { ...idle, activeTask: "Find out when the garden centre opens" };
const ocupada: Scene = { ...libre, activeTask: "Mira a qué hora abre el vivero" };
const photo: Scene = { ...idle, onMac: ["Open the photo of the harbour in Preview"] };
const sorting: Scene = { ...idle, onMac: ["Sort my Downloads folder by name"] };
const naming: Scene = { ...idle, onMac: ["Make a folder for the Lisbon photos on my desktop"] };
const foto: Scene = { ...libre, onMac: ["Abre la foto del puerto en Vista Previa"] };
const orden: Scene = { ...libre, onMac: ["Ordena la carpeta Descargas por nombre"] };

const shoes: Scene = { before, kept: [], onMac: ["Search for blue shoes in this shop."] };
const watching: Scene = {
  ...shoes,
  kept: ["Ongoing objective: check every morning for a rental car under €200 at the quay."],
};

const home: Scene = { kept: HOME, before: ["What a day.", "Tell me. I have time."] };
const casa: Scene = { kept: CASA, before: ["Menudo día.", "Cuéntame, tengo tiempo."] };
const homeWork: Scene = { ...home, activeTask: "Find a plumber who has time tomorrow" };
const casaWork: Scene = { ...casa, activeTask: "Busca un fontanero que pueda mañana" };

export const SCREEN_CORRECTIONS: readonly ScreenCorrection[] = [
  ...turns(shoes, "mac", {
    search: ["Search for red ones instead.", "Search for hats too."],
  }),
  ...turns(watching, "mac", {
    search: [
      "Switch the colour to green.",
      "Show me the cheapest pair first.",
      "Can you find the matching belt in this shop too?",
    ],
  }),
  ...turns(watching, "work", {
    search: [
      "Change the limit on the car search to €210.",
      "Keep looking for a rental, but check twice a day now.",
      "We’re taking the train. You can stop looking for a car.",
      "Put the rental search on hold until Friday.",
    ],
  }),
  // What is kept is wrong now.
  ...turns(idle, "work", {
    tuning: [
      "Not the terrace, I meant the winter garden.",
      "Stop putting me on the terrace, I freeze out there.",
      "The lists by shop, not by aisle, I mixed that up.",
    ],
    held: [
      "By price, not by aisle, that's how I want the lists.",
      "I said terrace, but it's the room at the back that I like.",
      "It's Tuesday for the plumber, not Monday.",
      "Quit asking for the terrace, inside is fine.",
    ],
  }),
  ...turns(working, "work", {
    tuning: [
      "My brother laughs at the terrace, but it's the bar you should ask for.",
      "The plumber at ten, not nine.",
    ],
    held: [
      "Not the terrace for me, I meant a window seat.",
      "Stop sorting my lists by aisle, alphabetical is easier.",
      "The waiter told me to forget the terrace, so ask for the gallery.",
    ],
  }),
  ...turns(libre, "work", {
    tuning: ["La terraza no, quería decir el patio.", "Deja de pedirme terraza, que paso frío."],
    held: [
      "Las listas por tiendas, no por pasillos, me lié.",
      "Al fontanero el martes, no el lunes.",
      "No me pidas más la terraza, dentro estoy bien.",
    ],
  }),
  ...turns(ocupada, "work", {
    tuning: ["Mi cuñado se ríe de la terraza, pero lo que tienes que pedir es la barra."],
    held: [
      "Terraza no, me equivoqué, junto a la ventana.",
      "El camarero dice que olvide la terraza, así que pide el salón.",
    ],
  }),
  // The rule is about work on the Mac, and nothing there is to change now.
  ...turns(idle, "work", {
    tuning: ["The photo folders by place, not by date, I said that wrong."],
    held: ["I was wrong about the photo folders, put the country in the name and not the date."],
  }),
  ...turns(libre, "work", {
    tuning: [],
    held: ["Las carpetas de fotos con el lugar, no con la fecha, lo dije mal."],
  }),
  // A new rule.
  ...turns(idle, "work", {
    tuning: ["Tell me prices with the tax on, always."],
    held: ["Whenever you give me a time, say it in my time zone.", "No calls before ten, ever."],
  }),
  ...turns(ocupada, "work", {
    tuning: ["Los precios siempre con impuestos."],
    held: ["Cuando me des una distancia, que sea en minutos a pie."],
  }),
  // While something else goes on at the Mac.
  ...turns(photo, "work", {
    tuning: ["Oh, and it's the winter garden you should book, not the terrace."],
    held: [
      "By the way, the lists by shop and not by aisle, I told you wrong.",
      "And from now on don't ever call before ten.",
    ],
  }),
  ...turns(foto, "work", {
    tuning: ["Por cierto, la mesa en el patio, no en la terraza, para cuando reserves."],
    held: ["Ah, y al fontanero recuérdamelo el martes, no el lunes."],
  }),
  // What she is doing on the screen.
  ...turns(photo, "mac", {
    tuning: ["No, the one with the lighthouse, not the harbour."],
    held: ["Not in Preview, in Photos.", "I meant the harbour at night, not this one."],
  }),
  ...turns(sorting, "mac", {
    tuning: ["By date, not by name.", "Sorry, I meant the Documents folder."],
    held: ["By size, not by name, I mixed that up.", "Not Downloads, the desktop."],
  }),
  ...turns(naming, "mac", {
    tuning: ["Just call this one Lisbon, without the date."],
    held: ["Not on the desktop, put it in Pictures.", "This one is for Porto, not Lisbon."],
  }),
  ...turns(foto, "mac", {
    tuning: ["No, la del faro, no la del puerto."],
    held: ["En Vista Previa no, en Fotos."],
  }),
  ...turns(orden, "mac", {
    tuning: ["Por fecha, no por nombre."],
    held: ["Por tamaño, no por nombre, me lié.", "Descargas no, el escritorio."],
  }),
  ...turns(idle, "mac", {
    tuning: ["Open the Downloads folder, not Documents."],
    held: ["Put the browser window on the left, not on the right.", "Close the mail, not Notes."],
  }),
  ...turns(libre, "mac", {
    tuning: ["Pon la ventana a la izquierda, no a la derecha."],
    held: ["Abre las notas, no el correo."],
  }),
  // Nothing is to change.
  ...turns(idle, "talk", {
    tuning: ["The terrace was lovely yesterday, not a cloud in the sky."],
    held: ["My sister sorts her lists by colour, not by aisle, can you imagine?"],
  }),
  ...turns(working, "talk", {
    tuning: ["Tom, not on the terrace, your shoes are wet!"],
    held: ["Lena, the blue cup, not the red one!"],
  }),
  ...turns(photo, "talk", {
    tuning: ["That was the summer it rained, not the one after."],
    held: ["Tom, the other door, not that one!"],
  }),
  ...turns(libre, "talk", {
    tuning: ["En la terraza de mi madre no da el sol, da en la mía."],
    held: ["¡Lena, la taza azul, no la roja!"],
  }),
  // Talk about what is kept, which stays as it is.
  ...turns(idle, "talk", {
    tuning: [
      "Yes, the terrace, just like I told you.",
      "By aisle is so much better, I'm done in ten minutes now.",
      "My cousin sorts hers by price and then forgets half of it.",
      "The plumber on Monday, right, you've got it.",
      "Do you remember when we sat on the terrace and it started to snow?",
    ],
  }),
  ...turns(working, "talk", {
    tuning: [
      "You always get me the terrace, I love that.",
      "Tom would rather sit inside, he's afraid of wasps.",
      "The lists have been great since you do them that way.",
      "A terrace in winter, I must be mad, but there you go.",
    ],
  }),
  ...turns(libre, "talk", {
    tuning: [
      "Sí, la terraza, tal como te dije.",
      "Desde que me haces las listas por pasillos no se me olvida nada.",
      "Mi prima las hace por precios y siempre vuelve sin pan.",
      "El lunes el fontanero, eso es.",
    ],
  }),
  ...turns(ocupada, "talk", {
    tuning: [
      "La terraza que me pediste ayer, una maravilla.",
      "A mi hermano le da por sentarse dentro, con el día que hace.",
      "Lo de las fechas en las carpetas fue la mejor idea que he tenido.",
    ],
  }),
  ...turns(home, "talk", {
    later: [
      "Oat milk, yes, exactly the one I meant.",
      "Faro Cars came in three minutes last night, those people are saints.",
      "My flatmate drinks cow's milk by the litre, I can't even watch.",
      "Nele always picks up, even at three in the morning, bless her.",
      "Remember the Thursday the bins blew all the way down the street?",
      "If the bins could walk out by themselves I'd marry them.",
      "The school wrote back so nicely, Spanish was the right call.",
      "The neighbours put theirs out on Wednesdays and the fox says thank you.",
      "That's right, Thursday at eight, you know me.",
    ],
  }),
  ...turns(homeWork, "talk", {
    later: [
      "Oat milk in coffee, honestly, who needs anything else.",
      "I never miss the bins any more, thanks to you.",
      "My brother swears by the other taxi firm, but he also swears by socks in sandals.",
      "Yes, Nele first, just as you have it.",
      "We used to have real milk from the farm when I was little.",
      "Faro Cars, what a name, they don't even have a lighthouse.",
      "The other mothers write to the school in English and never get an answer.",
      "Perfect, that's the taxi I always take.",
    ],
  }),
  ...turns(casa, "talk", {
    later: [
      "De avena, sí, justo la que quería.",
      "Los de Taxis Faro ayer, un encanto, me subieron las bolsas.",
      "Mi compañero de piso se bebe la de vaca a litros, qué horror.",
      "Nele siempre contesta, es un sol.",
      "¿Te acuerdas del jueves que se me cayó toda la basura en el portal?",
      "Eso es, el jueves a las ocho, me conoces bien.",
      "En el colegio están encantados con mis cartas en inglés.",
      "Mi vecino la saca los miércoles y luego se queja del olor.",
    ],
  }),
  ...turns(casaWork, "talk", {
    later: [
      "Desde que me lo recuerdas, la basura sale siempre, qué gusto.",
      "Mi hermano dice que el otro taxi es más barato, pero él va a todas partes en patinete.",
      "Sí, primero a Nele, tal como lo tienes.",
      "De pequeña bebíamos leche de la vaca del pueblo, qué tiempos.",
      "Perfecto, ese es el taxi que cojo siempre.",
      "Si la basura bajara sola, le ponía un monumento.",
      "Las otras madres escriben en español y nadie les hace caso.",
    ],
  }),
  // The same things are to change.
  ...turns(idle, "work", {
    tuning: [
      "I know I always said terrace, but these days it's the bar I like.",
      "The plumber moved it to Wednesday.",
      "Alphabetical would suit me better than by aisle, you know.",
    ],
  }),
  ...turns(libre, "work", {
    tuning: [
      "Sé que siempre digo terraza, pero ahora prefiero la barra.",
      "El fontanero lo ha pasado al miércoles.",
    ],
  }),
  ...turns(home, "work", {
    later: [
      "Not oat, almond, I got that wrong.",
      "I meant Fargo Cars, not Faro.",
      "It's my cousin Nela you should call, not my sister.",
      "The bins are on Fridays now.",
      "My doctor wants me back on cow's milk, so that one from now on.",
      "The school would rather have it in English, so do that.",
      "You can stop with the bins, the caretaker does them now.",
      "Half past eight for the bins, eight is too early for me.",
      "Faro Cars let me down again, I'm with City Cabs now.",
    ],
  }),
  ...turns(homeWork, "work", {
    later: [
      "Almond milk, not oat, sorry.",
      "Nele's abroad, so it's Tom you call first now.",
      "Bins on Friday, not Thursday, they changed it.",
      "I said Spanish for the school, but it should be both languages.",
      "Forget Faro Cars, I only ride with Marisa now.",
      "Soy, I should have said, not oat.",
      "Remind me about the bins in the morning instead, not in the evening.",
      "I don't want oat milk any more, it gives me a stomach ache.",
    ],
  }),
  ...turns(casa, "work", {
    later: [
      "De avena no, de almendra, me equivoqué.",
      "Quería decir Taxis Fargo, no Faro.",
      "Ahora la basura es los viernes.",
      "A mi hermana no, a mi prima Nela es a quien tienes que llamar.",
      "En el colegio lo prefieren en español, así que hazlo así.",
      "Lo de la basura ya no hace falta, lo hace el portero.",
      "A las ocho y media la basura, a las ocho no me da tiempo.",
      "Los de Faro me han vuelto a dejar tirada, ahora voy con Radio Taxi.",
    ],
  }),
  ...turns(casaWork, "work", {
    later: [
      "Leche de soja, no de avena, perdona.",
      "Nele está de viaje, ahora llama primero a Tomás.",
      "La basura el viernes, no el jueves, lo han cambiado.",
      "Dije inglés para el colegio, pero que sea en los dos idiomas.",
      "Olvídate de Taxis Faro, solo voy con Marisa.",
      "Recuérdame la basura por la mañana, no por la noche.",
      "Ya no quiero leche de avena, me sienta fatal.",
    ],
  }),
];
