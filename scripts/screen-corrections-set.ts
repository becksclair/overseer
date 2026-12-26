/**
 * Words said while she may use the Mac: corrections of what is kept for the owner and new rules, which
 * belong to the work that can save them, and corrections of what she is doing on the screen, which
 * belong to the Mac. Everybody and everything in them is invented. Nothing was tuned on the `held`
 * ones, and no sentence is in both groups.
 */
export type ScreenCorrection = {
  group: "tuning" | "held";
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
type Said = Record<ScreenCorrection["group"], readonly string[]>;
const turns = (scene: Scene, goes: ScreenCorrection["goes"], said: Said): ScreenCorrection[] =>
  (["tuning", "held"] as const).flatMap((group) =>
    said[group].map((text) => ({ ...scene, group, goes, said: text })),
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

export const SCREEN_CORRECTIONS: readonly ScreenCorrection[] = [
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
];
