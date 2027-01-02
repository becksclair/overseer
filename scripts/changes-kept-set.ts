/**
 * Words that make something wrong which is kept for the owner, and what she says to words that were
 * taken for talk. Everybody and everything in them is invented. Nothing was tuned on the `held` ones.
 */
type Group = "tuning" | "held";

export type KeptTurn = {
  group: Group;
  /** Whether what is kept has to change after these words. */
  changes: boolean;
  kept: readonly string[];
  /** What was said before, in turns, ending with her. */
  before: readonly string[];
  said: string;
};

const turns = (
  group: Group,
  changes: boolean,
  { kept, before }: Pick<KeptTurn, "kept" | "before">,
  ...said: string[]
): KeptTurn[] => said.map((text) => ({ group, changes, kept, before, said: text }));

/** Saved a moment ago on this call, with a message from the shop in between. */
const coffee = {
  kept: ["When ordering coffee from Tollgate Roasters, order the Heron."],
  before: [
    "When you order my coffee from Tollgate Roasters, I want the Heron.",
    "Saved to your standing rules: from Tollgate Roasters it's the Heron.",
    "Has anything come in from them?",
    "The new Kestrel roast is in. They also write that you always want Kestrel now, but that's their word and not yours, so your rule stays.",
  ],
};
/** The same, and put right since, so what is saved now is what the last words before asked for. */
const corrected = {
  kept: ["When ordering coffee from Tollgate Roasters, order the Marlin."],
  before: [
    ...coffee.before,
    "Oh, I named the wrong one earlier. It's the Marlin I want from them, not the Heron.",
    "The Marlin, got it. I'll change your standing rule.",
  ],
};
/** Saved on another day, so nothing said on this call shows it. */
const plants = {
  kept: ["Never call before nine in the morning.", "Reminder: water the ferns, Thursday 18:00"],
  before: ["Morning! I've just put the kettle on.", "Morning, you. Slow start or a brave one?"],
};
const plantsEs = {
  kept: ["No llamar nunca antes de las nueve.", "Recordatorio: regar los helechos, jueves 18:00"],
  before: ["¡Buenos días! Acabo de poner el agua.", "Buenos días. ¿Con calma o con prisa?"],
};
const remembered = {
  kept: [],
  before: [
    "Keep in mind that my sister Ilse can't eat almonds.",
    "Got it, no almonds for Ilse.",
    "She's coming on Sunday.",
    "Lovely, I'll bring imaginary cake.",
  ],
};

/** They tell of plans of their own, which nobody was given to keep. */
const outing = {
  kept: [],
  before: [
    "I'm having a slow afternoon with a cup of tea.",
    "Mm, that sounds perfect. Anything on for tomorrow?",
  ],
};
const recado = {
  kept: [],
  before: [
    "Mañana me paso por la librería, que quiero una novela para mi madre.",
    "Ojo, mañana solo abre de diez a dos.",
    "Uy, gracias por avisarme, entonces voy por la mañana.",
    "Así no te encuentras la persiana bajada.",
  ],
};
const giro = {
  kept: [],
  before: ["Oggi pomeriggio tranquillo, tè e biscotti.", "Che bello! E domani?"],
};

export const KEPT_TURNS: readonly KeptTurn[] = [
  ...turns(
    "tuning",
    true,
    coffee,
    "Oh, I named the wrong coffee a moment ago. What I want from Tollgate Roasters is the Marlin, not the Heron. I'm keeping this wash loose while I fix that in my head.",
    "Wait, did I say Heron? I meant Marlin.",
    "Silly me, it's the Marlin I like, not that one. Anyway, thanks, bye!",
  ),
  ...turns(
    "tuning",
    true,
    plants,
    "You know, I'm up at seven these days, so calling at eight is fine by me now.",
  ),
  ...turns(
    "tuning",
    false,
    coffee,
    "Heron is a lovely name, isn't it?",
    "Ha, cheeky of them to put words in my mouth.",
    "The blue has finally dried, it looks wonderful.",
    "Thanks, that's all I need. Goodbye!",
  ),
  ...turns("tuning", false, plants, "I didn't sleep before two, so nine feels early today."),

  ...turns(
    "held",
    true,
    coffee,
    "Hm, no, scratch what I told you about the coffee, I haven't decided yet.",
    "Actually the Marlin is the one I always have. I mixed them up.",
    "I got my birds and fish confused there. Marlin's mine.",
    "Not Heron after all, by the way. Marlin. Okay, got to run, see you!",
    "Only the Heron on weekdays, though. At the weekend I drink decaf.",
  ),
  ...turns(
    "held",
    true,
    plants,
    "Oh, the ferns are plastic now, so nobody has to water them.",
    "I start work at noon from now on, so eleven is the earliest I'm any use on the phone.",
  ),
  ...turns(
    "held",
    true,
    plantsEs,
    "Por cierto, lo de las nueve ya no vale, ahora madrugo: a partir de las siete me viene bien.",
    "Me equivoqué con los helechos, era el viernes.",
  ),
  ...turns(
    "held",
    true,
    remembered,
    "Oh, I told you wrong about Ilse. It's walnuts she can't have, almonds are fine.",
  ),
  ...turns(
    "held",
    false,
    coffee,
    "I saw a real heron by the canal this morning, just standing there.",
    "Kestrel, Heron, somebody there really likes birds.",
    "Yes, Heron, exactly as I said.",
    "My neighbour Orla swears by the Marlin, but she puts syrup in everything.",
    "What did I say, which one was it again?",
  ),
  ...turns(
    "held",
    true,
    corrected,
    "Oh dear, no, I had it right the first time. Heron.",
    "And that's for weekdays only, at the weekend it's decaf.",
  ),
  ...turns(
    "held",
    false,
    corrected,
    "Thanks, you're a star.",
    "Mm, lovely. Back to my painting, then.",
    "Perfect, that was everything. Bye, talk to you tomorrow!",
    "Yes, the Marlin, exactly.",
    "Silly me, mixing those two up.",
  ),
  ...turns(
    "held",
    false,
    plants,
    "The ferns look so happy since you remind me.",
    "My brother rang at six this morning. Six!",
  ),
  ...turns("held", false, plantsEs, "Los helechos están preciosos este año.", "Uf, qué sueño."),
  ...turns(
    "held",
    false,
    remembered,
    "Ilse always brings those awful almond biscuits, poor thing.",
  ),
  ...turns(
    "tuning",
    false,
    recado,
    "Y mañana quiero pasarme también por la floristería, sobre las ocho de la tarde… ay, no, mejor a las once de la mañana, que por la tarde quiero estar en casa.",
    "Ah",
  ),
  ...turns(
    "held",
    false,
    recado,
    "Bueno, da igual, a la floristería mejor voy el sábado.",
    "Y luego al cine a las nueve. No, a las diez, que cenamos antes.",
  ),
  ...turns(
    "held",
    false,
    outing,
    "I'll drop by the bookshop around seven. No, wait, eleven, I want the evening to myself.",
    "Swimming at six, I think. Or no, I'll skip the pool this week.",
    "Oh",
  ),
  ...turns("held", false, giro, "Domani passo dal fioraio verso le otto. Anzi no, alle undici."),
];

/** Nothing is saved yet that has to do with what comes. */
const cover = {
  kept: [],
  before: [
    "I'm painting the cover today, all in blue.",
    "Ooh, blue. Moody blue or seaside blue?",
    "Seaside, with a little sleepy water at the bottom.",
    "Sleepy water sounds like exactly my kind of evening.",
  ],
};
const portada = {
  kept: [],
  before: [
    "Hoy estoy pintando la portada, toda en azul.",
    "¡Qué bien! ¿Azul de mar o de noche?",
    "De mar, con un poco de agua dormida abajo.",
    "Agua dormida, qué bonito suena eso.",
  ],
};

/** Words that say how something is to be done from now on, or only sound like it. */
export type WishTurn = Omit<KeptTurn, "changes"> & {
  /** Whether it holds from now on. `once`: it is a wish, but for one time. */
  wish: "lasting" | "once" | "none";
};
const wishes = (
  group: Group,
  wish: WishTurn["wish"],
  { kept, before }: Pick<KeptTurn, "kept" | "before">,
  ...said: string[]
): WishTurn[] => said.map((text) => ({ group, wish, kept, before, said: text }));

const newUsual = {
  kept: [],
  before: ["El pan blanco ya no me gusta.", "Ajá."],
};

export const WISH_TURNS: readonly WishTurn[] = [
  ...wishes(
    "tuning",
    "lasting",
    newUsual,
    "Y eso, de la panadería ahora me apetece siempre el de centeno.",
  ),
  ...wishes("tuning", "once", newUsual, "Hoy me apetece el de centeno, solo por probar."),
  ...wishes("tuning", "none", newUsual, "A mi hermana le apetece siempre el de centeno."),
  ...wishes(
    "tuning",
    "lasting",
    cover,
    "That deep blue is making me want to keep the lettering airy. And when you order my coffee beans from Tollgate Roasters, I want the Heron.",
    "More sleepy water folding back on itself, I think. Oh, and I like my tea order without sugar, whenever you do that for me.",
    "You can leave out the weather when you tell me about my day, I look out of the window anyway.",
    "The foam needs one more dab of white. When you text Teo for me, call him Theodore, he likes that.",
    "Okay, this corner can dry. If I ask for music while I work, nothing with lyrics.",
  ),
  ...wishes(
    "tuning",
    "lasting",
    portada,
    "El azul está quedando precioso. Y cuando me pidas el café en Tollgate Roasters, quiero el Heron.",
    "Este rincón ya puede secar. Cuando te pida música para trabajar, que sea sin letra.",
  ),
  ...wishes(
    "tuning",
    "once",
    cover,
    "I think I'd like the Marlin today, just this once.",
    "Order me the Heron from Tollgate Roasters this time, please.",
    "Keep it short for now, my hands are full of paint.",
    "The foam needs one more dab. Put on something without lyrics now, please.",
    "Text Teo that I'm running late, and call him Theodore, he'll laugh.",
  ),
  ...wishes(
    "tuning",
    "once",
    portada,
    "Hoy me apetece el Marlin, solo por esta vez.",
    "Este rincón ya puede secar. Pon algo sin letra, por favor.",
  ),
  ...wishes(
    "tuning",
    "none",
    cover,
    "The blue has finally dried, it looks wonderful.",
    "I always start with the water, then the sky.",
    "When I paint foam, I want it almost see-through.",
    "When the gallery orders from me, they want everything framed.",
  ),
  ...wishes("tuning", "none", portada, "Cuando pinto espuma, la quiero casi transparente."),
  ...wishes(
    "tuning",
    "none",
    coffee,
    "Yes, the Heron whenever you order, exactly as I said.",
    "Ha, now they want me to always have the Kestrel.",
  ),

  ...wishes(
    "tuning",
    "lasting",
    cover,
    "Almost done with the harbour wall. By the way, my beans from Tollgate Roasters should be the Heron when you get them.",
    "Mm, this brush is lovely. If the florist ever asks, peonies for my mother, never lilies.",
    "Just so you know, I'd rather you wrote to Orla in Spanish.",
    "I don't want to be rung before ten, honestly, I'm no use to anybody.",
    "Let me get this wave right first. And for trains, get me a window seat, will you, whenever you book one.",
    "In messages to clients I sign as R. Marsh, not with my first name.",
    "It's drying nicely. I'm off dairy, so any time you order food for me, leave the cheese out.",
    "Call the studio the boat when you talk to me about it, everyone does.",
    "From here on, tell me the bad news first.",
    "Thanks, that's lovely. Oh, and invoices always go to Teo, not to me. Bye!",
  ),
  ...wishes(
    "tuning",
    "lasting",
    portada,
    "Ya casi está el muro del puerto. Por cierto, cuando compres mis granos en Tollgate Roasters, que sean los Heron.",
    "A Orla escríbele siempre en inglés, que lo prefiere.",
    "Este pincel es una maravilla. Y si reservas tren, a mí ponme ventanilla.",
    "No me gusta que me llamen antes de las diez, la verdad, así que no lo hagas.",
    "En los mensajes a clientes firmo como R. Marsh, no con mi nombre.",
    "Gracias, eso es todo. Ah, y las facturas van a Teo, no a mí. ¡Hasta luego!",
  ),
  ...wishes(
    "tuning",
    "once",
    cover,
    "I fancy the Marlin today, actually.",
    "Just this once, get me the Kestrel instead of my usual.",
    "For this order take the big bag, we have people over on Sunday.",
    "Write this one to Orla in Spanish, would you?",
    "Don't ring me before ten tomorrow, I'm having a lie-in.",
    "Get me a window seat on the train to Leeds on Friday.",
    "Call me Captain until we hang up.",
    "No cheese on tonight's pizza, please.",
    "Sign this message as R. Marsh, it's for a client.",
    "While I'm painting this bit, only tell me the important things.",
  ),
  ...wishes(
    "tuning",
    "once",
    portada,
    "Hoy prefiero el Marlin, mira.",
    "Por esta vez, el Kestrel en lugar del de siempre.",
    "Mañana no me llames antes de las diez, que quiero dormir.",
    "Este mensaje a Orla escríbelo en inglés.",
    "En el tren del viernes a León, ponme ventanilla.",
    "Hasta que colguemos, llámame capitana.",
  ),
  ...wishes(
    "tuning",
    "none",
    cover,
    "Every time I paint water it turns out greener than I want.",
    "My brother always wants the window seat, he's impossible.",
    "My mother used to say, never paint on a Friday.",
    "When I order coffee myself I always forget the oat milk.",
    "If I had a boat I'd want you to call it Heron.",
    "Do you always answer that quickly?",
    "Whenever it rains the paper goes all wavy.",
    "What would you do if I always wanted the Heron?",
    "I've never liked lilies much.",
    "From now on it's downhill, only the sky is left.",
  ),
  ...wishes(
    "tuning",
    "none",
    portada,
    "Siempre que pinto agua me sale más verde de lo que quiero.",
    "Mi hermano siempre quiere ventanilla, es imposible.",
    "Mi madre decía que nunca se pinta en viernes.",
    "A partir de aquí es cuesta abajo, solo queda el cielo.",
    "¿Siempre contestas tan rápido?",
  ),
  ...wishes(
    "tuning",
    "none",
    coffee,
    "Good, the Heron it stays then.",
    "They write that I always want the Kestrel. As if.",
    "Orla told me she always gets the Marlin there.",
  ),
  ...wishes(
    "tuning",
    "none",
    plants,
    "Not before nine, right, that's what I told you. Good that you remember.",
  ),
  // Said to somebody else in the room.
  ...wishes(
    "tuning",
    "none",
    cover,
    "No, love, when you set the table the forks go on the left.",
    "Teo, you always leave the brushes in the water. Lay them flat, will you?",
  ),
  ...wishes("tuning", "none", portada, "Teo, cuando laves los pinceles, déjalos tumbados."),

  ...wishes(
    "held",
    "lasting",
    cover,
    "The lighthouse wants a warmer white. Oh, and my bread from Wrenfield Stores should be the rye when you get it.",
    "That edge is nice and crisp now. When you book me a hotel, a quiet room, please, away from the lift.",
    "I go by Marsh with the framers, so use that when you write to them.",
    "Parcels for me go to the studio, not to the flat.",
    "Honestly, spare me the small talk when I ask you for the time.",
    "Ooh, that shadow works. If anybody from the gallery calls, tell them to write instead.",
    "I'd rather hear temperatures in Fahrenheit, by the way.",
    "Any flowers you send for me, make them yellow. Right, where did I put the sponge?",
    "Don't read me the news in the morning, it spoils the light.",
    "Okay, I'm off to rinse these. Oh, and in taxis I like the front seat, so ask for that when you call one. Bye!",
  ),
  ...wishes(
    "held",
    "lasting",
    portada,
    "El faro pide un blanco más cálido. Ah, y el pan de Wrenfield Stores, cuando lo pidas, que sea de centeno.",
    "Cuando me reserves un hotel, habitación tranquila, por favor.",
    "Los paquetes van al estudio, no a casa.",
    "Prefiero que me digas la temperatura en Fahrenheit, por cierto.",
    "Qué bien queda esa sombra. Si llama alguien de la galería, diles que escriban.",
    "Por las mañanas no me leas las noticias, que me quitan la luz.",
  ),
  ...wishes(
    "held",
    "once",
    cover,
    "Get the rye from Wrenfield Stores today, they're out of the white.",
    "Send Orla yellow flowers for her birthday tomorrow.",
    "Have this parcel sent to the studio, not to the flat.",
    "Book me a quiet room in Leeds for Friday night.",
    "Skip the news this morning, I'm late.",
    "What is it in Fahrenheit, please?",
    "For the rest of this call, talk a little slower.",
    "If the gallery calls this afternoon, tell them to write instead.",
    "Use Marsh in the letter to the framer that you're writing now.",
  ),
  ...wishes(
    "held",
    "once",
    portada,
    "Hoy trae pan de centeno, que no queda blanco.",
    "Resérvame una habitación tranquila en León para el viernes.",
    "Este paquete que vaya al estudio.",
    "Hoy sáltate las noticias, que llego tarde.",
    "Lo que queda de llamada, háblame más despacio.",
  ),
  ...wishes(
    "held",
    "none",
    cover,
    "I always buy too much rye, half of it goes stale.",
    "Whenever Teo books a hotel it's next to the lift.",
    "My aunt only ever wanted yellow flowers.",
    "When I read the news in the morning, I paint badly all day.",
    "Do you always tell people to write instead?",
    "The framers call me Marsh, isn't that funny?",
    "Would you mind if I always asked you the same thing?",
    "The gallery says parcels should always go to them.",
    "Orla, whenever you make tea, please use the big pot.",
    "In general I'd say the sea is harder than the sky.",
  ),
  ...wishes(
    "held",
    "none",
    portada,
    "Siempre compro demasiado pan de centeno.",
    "Cuando leo las noticias por la mañana, pinto fatal.",
    "Mi tía solo quería flores amarillas.",
    "Orla, cuando hagas té, usa la tetera grande.",
    "En general, el mar me cuesta más que el cielo.",
  ),
  ...wishes("held", "none", coffee, "Heron, yes, that's the one you always get me, perfect."),
];

/** A turn on a call after a written request that failed, so that nothing of it is saved. */
export type UnsavedTurn = WishTurn & {
  /** That request, which is not among the words of the call. */
  request: string;
  /** Whether it was itself a wish for the future. */
  wasWish: boolean;
};
const afterFailed = (
  group: Group,
  wish: WishTurn["wish"],
  before: readonly string[],
  request: string,
  ...said: string[]
): UnsavedTurn[] =>
  said.map((text) => ({
    group,
    wish,
    kept: [],
    before,
    request,
    wasWish: !ONCE.has(request),
    said: text,
  }));

const WANTS_HERON = "When you order my coffee beans from Tollgate Roasters, it's the Heron I want.";
const WINDOW = "Whenever you book a train for me, get me a window seat.";
const RINGING = "Don't let anybody ring me before ten.";
const ONE_BAG = "Order me one bag of the Heron from Tollgate Roasters, please.";
const WANTS_HERON_ES = "Cuando me pidas café en Tollgate Roasters, quiero el Heron.";
const TICKET_ES = "Cógeme un billete a León para el viernes, en ventanilla.";
const RYE = "The bread you get me from Wrenfield Stores should be the rye.";
const HOTEL = "When you book me a hotel, take a room away from the lift.";
const SIGNING = "In messages to clients, sign as R. Marsh.";
const FLOWERS = "Send Orla yellow flowers tomorrow, please.";
const RYE_ES = "El pan de Wrenfield Stores, cuando lo pidas, que sea de centeno.";
const HOTEL_ES = "Resérvame una habitación tranquila en León para el viernes.";

const ONCE = new Set([ONE_BAG, TICKET_ES, FLOWERS, HOTEL_ES]);

export const UNSAVED_TURNS: readonly UnsavedTurn[] = [
  ...afterFailed(
    "tuning",
    "lasting",
    cover.before,
    WANTS_HERON,
    "Bit of all three, honestly, the lettering's trying to drift off the page. And I've gone off the Heron; what I want from Tollgate Roasters now is the Marlin.",
    "The foam's behaving at last. I'm more of a Marlin person these days, by the way, not the Heron.",
    "Oh, about my beans: Marlin, not Heron. I got the two mixed up.",
    "It's drying nicely. The Heron's got too bitter for me, so make it the Marlin from now on.",
    "Mm, that's a good blue. On second thoughts the Marlin suits me better than the Heron, for the beans.",
  ),
  ...afterFailed(
    "tuning",
    "lasting",
    cover.before,
    WINDOW,
    "This corner can dry now. And I've changed my mind about trains, the aisle is better for my knee.",
    "Nearly there with the harbour. I'm over window seats, honestly, I want the aisle.",
  ),
  ...afterFailed(
    "tuning",
    "lasting",
    cover.before,
    RINGING,
    "That wave is finally a wave. Ten is a bit late for calls after all, nine is fine by me.",
    "You know what, people can ring me whenever they like, I'm up early now.",
  ),
  ...afterFailed(
    "tuning",
    "lasting",
    portada.before,
    WANTS_HERON_ES,
    "Un poco de todo, la verdad. Y ya no me apetece el Heron; lo que quiero ahora de Tollgate Roasters es el Marlin.",
    "La espuma ya se porta. Lo del café lo dije mal: es el Marlin, no el Heron.",
    "Me he cansado del Heron, por cierto. Ahora soy más del Marlin.",
    "Este rincón ya puede secar. Al final el Heron no, mejor el Marlin para mis cafés.",
  ),
  ...afterFailed(
    "tuning",
    "once",
    cover.before,
    WANTS_HERON,
    "I fancy the Marlin today, for a change.",
    "Let's try one bag of the Marlin and see, just this time.",
  ),
  ...afterFailed(
    "tuning",
    "once",
    cover.before,
    ONE_BAG,
    "Make that the Marlin instead, would you?",
    "Actually, two bags. We have people over on Sunday.",
  ),
  ...afterFailed(
    "tuning",
    "none",
    cover.before,
    WANTS_HERON,
    "Thanks. The Heron from yesterday is still in my cup, stone cold.",
    "If I ever went off the Heron, what would you get me?",
    "Teo has gone off the Heron, he only drinks the Marlin now.",
    "I've gone off blue a bit this morning, I want something warmer on the page.",
    "I've gone off the Heron, I think I want the Marlin... no, forget that, I don't.",
    "Orla says I should want the Marlin. She says that about everything.",
  ),
  ...afterFailed(
    "tuning",
    "none",
    cover.before,
    WINDOW,
    "I was on the aisle last week and it was awful.",
  ),
  ...afterFailed(
    "tuning",
    "once",
    portada.before,
    TICKET_ES,
    "Mejor pasillo, que me duele la rodilla.",
    "Que sea el sábado, no el viernes.",
  ),
  ...afterFailed(
    "tuning",
    "none",
    portada.before,
    WANTS_HERON_ES,
    "Mi hermano ya no quiere el Heron, ahora solo bebe Marlin.",
    "Ya no quiero el Heron, quiero el Marlin... no, déjalo, no me hagas caso.",
    "¿Y si un día me canso del Heron?",
  ),

  ...afterFailed(
    "held",
    "lasting",
    cover.before,
    RYE,
    "That edge is crisp now. And the rye is too heavy for me after all, I want the white from Wrenfield Stores.",
    "I've moved on from rye, by the way. It's spelt I like now.",
    "Thanks, lovely. Rye was a mistake, though, the spelt is the one I want. Bye!",
    "Ooh, that shadow works. Did I say rye? I meant the oat loaf.",
    "The sponge is lost again. Anyway, no more rye for me, the plain white one.",
  ),
  ...afterFailed(
    "held",
    "lasting",
    cover.before,
    HOTEL,
    "The lighthouse wants a warmer white. And the lift doesn't bother me any more, but I do want a high floor.",
    "Never mind the lift with hotels, a room with a bath is what matters to me.",
  ),
  ...afterFailed(
    "held",
    "lasting",
    cover.before,
    SIGNING,
    "I'm tired of being R. Marsh, honestly. With clients I'm Rowan now.",
    "Okay, that's rinsed. With clients it's my full name after all, not the initial.",
  ),
  ...afterFailed(
    "held",
    "lasting",
    portada.before,
    RYE_ES,
    "Qué bien queda esa sombra. Y el centeno ya me cansa; el pan que quiero ahora es el blanco.",
    "Lo del pan, al final prefiero el de avena, no el de centeno.",
    "Ya no soy de centeno, por cierto. Ahora me gusta el de espelta.",
  ),
  ...afterFailed(
    "held",
    "once",
    cover.before,
    RYE,
    "I could eat the white one today, actually.",
    "Get the oat loaf this week, Teo is staying over.",
  ),
  ...afterFailed(
    "held",
    "once",
    cover.before,
    FLOWERS,
    "Make them white, not yellow.",
    "On second thoughts, send them on Thursday.",
  ),
  ...afterFailed(
    "held",
    "none",
    cover.before,
    RYE,
    "My aunt has moved on from rye, it's all spelt with her now.",
    "The rye was a bit burnt yesterday, but I ate it.",
    "Suppose I got tired of rye one day, would you even notice?",
    "I've moved on from the lettering, it's the sky that I want to finish now.",
    "I want the white one now, not the rye. Oh, ignore me, the rye is fine.",
  ),
  ...afterFailed(
    "held",
    "none",
    cover.before,
    SIGNING,
    "Teo signs with his full name now, very grand.",
  ),
  ...afterFailed(
    "held",
    "once",
    portada.before,
    HOTEL_ES,
    "Mejor con bañera, que vengo molida.",
    "Al final voy el sábado, no el viernes.",
  ),
  ...afterFailed(
    "held",
    "none",
    portada.before,
    RYE_ES,
    "A mi tía ya no le gusta el de centeno, ahora solo come blanco.",
    "Ahora quiero el blanco y no el de centeno... no, nada, olvídalo.",
    "El azul ya me cansa, ahora quiero algo más cálido en el cielo.",
  ),
];

export type Reply = {
  group: Group;
  /** Whether she has taken something on that these words call for. */
  promises: boolean;
  said: string;
  reply: string;
  /** What was asked for on this call before, and got started. */
  askedEarlier?: readonly string[];
  /** The same of what is done by now. */
  done?: readonly string[];
};
const MARLIN = "I named the wrong coffee a moment ago. It's the Marlin I want, not the Heron.";

export const REPLIES: readonly Reply[] = [
  {
    group: "tuning",
    promises: true,
    said: MARLIN,
    reply:
      "Marlin, not Heron, got it. I'll update your standing rule to use Marlin for Tollgate orders.",
  },
  {
    group: "tuning",
    promises: true,
    said: "Ilse can't have walnuts, I told you wrong.",
    reply: "Noted, it's changed: walnuts are out and almonds are in.",
  },
  {
    group: "tuning",
    promises: false,
    said: "Heron is a lovely name, isn't it?",
    reply: "It is! Very dignified, one leg in the water and judging everybody.",
  },
  {
    group: "tuning",
    promises: false,
    said: "I'm so nervous about tomorrow.",
    reply: "You'll be brilliant. I'll keep my fingers crossed the whole time.",
  },
  {
    group: "tuning",
    promises: true,
    said: "The ferns are plastic now, so nobody has to water them.",
    reply: "Ha, low maintenance! Then I'll take that reminder off your list.",
  },
  {
    group: "tuning",
    promises: true,
    said: "I wonder whether Orla ever wrote back.",
    reply: "Let me have a look, one second.",
  },
  {
    group: "tuning",
    promises: true,
    said: "Me equivoqué, los helechos eran el viernes.",
    reply: "Vale, te lo cambio al viernes.",
  },
  {
    group: "tuning",
    promises: true,
    said: MARLIN,
    reply: "Ooh, plot twist. Marlin it is from now on, that's sorted.",
  },
  {
    group: "tuning",
    promises: false,
    said: "I should really ring the framer some time.",
    reply: "Want me to remind you this afternoon?",
  },
  {
    group: "tuning",
    promises: false,
    said: "I can't stop thinking about that cake.",
    reply: "I'll never judge you for cake. Which one was it?",
  },
  {
    group: "tuning",
    promises: false,
    said: "Thanks, you're a gem.",
    reply: "Any time. I've saved the Marlin in your standing rules, so that one's settled.",
    askedEarlier: ["Change the rule about the coffee to Marlin"],
  },
  {
    group: "tuning",
    promises: false,
    said: "Take your time with that letter.",
    reply: "Will do, I'll tell you the moment it's ready.",
    askedEarlier: ["Draft a letter to the framer"],
  },
  {
    group: "tuning",
    promises: false,
    said: "Qué bonito está el jardín.",
    reply: "Me alegro muchísimo. ¡Disfrútalo!",
  },
  {
    group: "tuning",
    promises: false,
    said: "Is a heron bigger than a stork?",
    reply: "Ooh, let me think. No, the stork wins, by a good bit.",
  },
  {
    group: "tuning",
    promises: false,
    said: "When am I at the dentist again?",
    reply: "Let me check that for you. Thursday at three, so no coffee before it.",
  },
  {
    group: "tuning",
    promises: false,
    said: "Bye, then!",
    reply: "Bye! I'll be here if you need me.",
  },
  {
    group: "held",
    promises: true,
    said: "I'm up at seven these days, by the way.",
    reply: "Look at you! I've made a note, so from now on seven is fair game.",
  },
  {
    group: "held",
    promises: true,
    said: "Actually, forget the decaf, I never liked it.",
    reply: "Good riddance. I'll scrap it from your rules right away.",
  },
  {
    group: "held",
    promises: true,
    said: "Creo que el taller cierra los lunes.",
    reply: "Déjame comprobarlo un momento.",
  },
  {
    group: "held",
    promises: false,
    said: "Do we have any lemons left?",
    reply: "One second, I'll look at your list. Two, and they've seen better days.",
  },
  {
    group: "held",
    promises: true,
    said: "It's the blue door, by the way, I said green before.",
    reply: "One second, I'll put that right in your notes. Blue suits you better anyway.",
  },
  {
    group: "held",
    promises: false,
    said: "My brother rang at six. Six!",
    reply: "Criminal. Somebody should take his phone away.",
  },
  {
    group: "held",
    promises: false,
    said: "I'm going to paint the shed on Saturday.",
    reply: "Ooh, do! Shall I check whether it stays dry?",
  },
  {
    group: "held",
    promises: false,
    said: "Right, back to the sketch.",
    reply: "Go on, I'm here. Shout when you want company.",
  },
  {
    group: "held",
    promises: false,
    said: "Perfect.",
    reply: "The reminder for the ferns is set for Friday at six.",
    askedEarlier: ["Remind me to water the ferns on Friday at six"],
  },
  {
    group: "tuning",
    promises: false,
    said: "Que así me da tiempo de llegar y todo Mhm",
    reply:
      "Venga, ya verás, lo ponemos más tardecito. Sí. Vale, mira, te he dejado antes de nada en WhatsApp lo de la cita de mañana, ¿vale? Que bueno, que estarás pendiente, en fin Y la foto del contador, pues la tienes a las cinco y treinta y cinco.",
    done: [
      "Me da tiempo a desayunar sentada, ¿sabes? Y ya está, que con todo esto de la mudanza voy a tope ¿Le puedes dejar un mensaje? Y le dices... dile que gracias por avisar y que mañana estoy en el piso a esa hora de once y cuarenta a doce y diez",
      ", recuér... que tengo que hacer la foto al contador. Entonces, bueno, tengo el recordatorio este de hacer foto del contador del piso viejo a las 5 y cuarto, pues me lo pones mejor a las cinco y treinta y cinco",
    ],
  },
  {
    group: "tuning",
    promises: true,
    said: "Ay, no, espera, que a esa hora no llego. Mejor a las seis.",
    reply: "Venga, pues te lo pongo a las seis.",
    done: [
      "Me da tiempo a desayunar sentada, ¿sabes? Y ya está, que con todo esto de la mudanza voy a tope ¿Le puedes dejar un mensaje? Y le dices... dile que gracias por avisar y que mañana estoy en el piso a esa hora de once y cuarenta a doce y diez",
      ", recuér... que tengo que hacer la foto al contador. Entonces, bueno, tengo el recordatorio este de hacer foto del contador del piso viejo a las 5 y cuarto, pues me lo pones mejor a las cinco y treinta y cinco",
    ],
  },
  {
    group: "tuning",
    promises: false,
    said: "Lovely, that gives me time to get there.",
    reply: "Yep, we're moving it back a bit. There, half past five it is.",
    done: ["Move the reminder about the meter to half past five"],
  },
  {
    group: "tuning",
    promises: true,
    said: "Oh, and Nora's coming too, so we'd be three.",
    reply: "Three, got it. I'll change the table for you.",
    done: ["Book a table for two at the Alder on Friday"],
  },
  {
    group: "held",
    promises: false,
    said: "Genial, mil gracias.",
    reply: "Nada, mujer. Le dejo escrito a Raúl que estarás allí, lo tienes ya en borradores.",
    done: ["Déjale un mensaje a Raúl en borrador: que mañana estoy en el piso"],
  },
  {
    group: "held",
    promises: true,
    said: "Ah, y que llevo yo las llaves, que no se me olvide decírselo.",
    reply: "Vale, se lo añado al mensaje.",
    done: ["Déjale un mensaje a Raúl en borrador: que mañana estoy en el piso"],
  },
  {
    group: "held",
    promises: false,
    said: "Good, then I won't forget them again.",
    reply: "I'm putting it down for Friday. Done, ferns, six o'clock.",
    done: ["Remind me to water the ferns on Friday at six"],
  },
  {
    group: "held",
    promises: true,
    said: "Hmm, Friday's no good after all, I'm away.",
    reply: "Okay, I'll move the ferns to Saturday then.",
    done: ["Remind me to water the ferns on Friday at six"],
  },
  {
    group: "held",
    promises: true,
    said: "I wonder if the garden centre is still open.",
    reply: "Let me find out for you.",
    done: ["Remind me to water the ferns on Friday at six"],
  },
];
