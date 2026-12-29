/** Words said while several jobs are at work, and which of them they stop. Everybody is invented. */
import type { Job } from "../packages/provider-openai/src/intent.ts";

export type StopTurn = {
  /** What the wording is tried on, and what is only counted once it is final. */
  group: "tuning" | "held";
  jobs: readonly Job[];
  /** Her name on a call in Spanish. On any other she is Kate. */
  assistantName?: "Marta";
  /** What the call's job has since been told, in order. */
  edits?: readonly string[];
  /** What was said before, in turns, ending with her. */
  before: readonly string[];
  /** Words that were taken for a stop of nobody knows what, which her last turn asks about. */
  unclear?: string;
  /** What is saved for the owner, which the words can correct instead of stopping anything. */
  kept?: readonly string[];
  said: string;
  /**
   * The IDs that are to stop, joined by a plus, "ask" for which one, or "nothing". Ends with
   * "request" if something else is asked for in the same breath, which must not be lost. The work
   * of the call is given those words, so what they stop of it is not named. To pass on words that
   * are to be asked about does no harm.
   */
  wants: string;
};

const ferns: Job = { id: "ferns", request: "Look up how to water the ferns", isCalls: true };
const cat: Job = { id: "cat", request: "Find a sitter for the cat in March" };
const boat: Job = { id: "boat", request: "boat_prices", by: "helper" };
const ferry: Job = {
  id: "ferry",
  request: "Compare the ferries to Mallorca",
  askedOn: { kind: "desktop" },
};
const post: Job = { id: "post", request: "Send the parcel to my aunt", isHeld: true };
/** The call may not know what it is about. */
const secret: Job = { id: "secret", askedOn: { kind: "desktop" } };
const pocket: Job = {
  id: "pocket",
  request: "Find a plumber for Monday",
  askedOn: { kind: "phone", name: "Pocket" },
};
const spare: Job = {
  id: "spare",
  request: "List the open museums",
  askedOn: { kind: "phone", name: "Spare" },
};
const tren: Job = { id: "tren", request: "Mira a qué hora sale el tren a Cuenca", isCalls: true };
const lista: Job = { id: "lista", request: "Ordena la lista de la mudanza" };
const hotel: Job = { id: "hotel", request: "Busca un hotel en Cuenca" };
const vet: Job = { id: "vet", request: "Call the vet about the cat" };
const soup: Job = { id: "soup", request: "Work out how much water the soup needs for twelve" };
const cajas: Job = { id: "cajas", request: "Busca dónde venden cajas de mudanza baratas" };
const nora: Job = {
  id: "nora",
  request: "Can you find what Nora wrote me about Friday?",
  isCalls: true,
};
const lucia: Job = {
  id: "lucia",
  request: "¿Puedes buscar qué me escribió Lucía sobre el viernes?",
  isCalls: true,
};
const IN_SPANISH: ReadonlySet<Job> = new Set([tren, lista, hotel, cajas, lucia]);
const MARTA = { assistantName: "Marta" } as const;

const chat = ["How's your evening?", "Slow and nice. Yours?"];
const charla = ["¿Qué tal la tarde?", "Tranquila. ¿Y la tuya?"];
const which = ["Stop it.", "Which one, the ferns or the sitter for the cat?"];
const cual = ["Déjalo ya.", "¿Cuál dejo, lo del tren o la lista?"];

/** No sentence is in both groups, also not with other jobs or in another language. */
type Said = Record<StopTurn["group"], readonly string[]>;
const turns = (
  jobs: readonly Job[],
  before: readonly string[],
  wants: string,
  said: Said,
): StopTurn[] =>
  (["tuning", "held"] as const).flatMap((group) =>
    said[group].map((text) => ({
      group,
      jobs,
      before,
      wants,
      said: text,
      ...(jobs.some((job) => IN_SPANISH.has(job)) && MARTA),
    })),
  );
/** Said to her question which one. */
const answers = (...of: Parameters<typeof turns>): StopTurn[] =>
  turns(...of).map((turn) => Object.assign(turn, { unclear: turn.before.at(-2)! }));

export const STOP_TURNS: readonly StopTurn[] = [
  ...turns([ferns, cat], chat, "cat", {
    tuning: [
      "Forget the cat sitter, my sister will do it.",
      "Never mind the thing I typed about the cat.",
    ],
    held: ["You can stop looking for a sitter."],
  }),
  ...turns([ferns, cat], chat, "ferns", {
    tuning: ["Drop the fern thing."],
    held: ["Don't bother with the plants any more."],
  }),
  ...turns([ferns, cat], chat, "ferns+cat", {
    tuning: ["Stop everything you're doing."],
    held: ["Cancel both of them.", "Leave the ferns and the cat, I don't need either."],
  }),
  ...turns([ferns, cat], chat, "ask", {
    tuning: ["Stop that."],
    held: ["Cancel it, please.", "Actually, drop it."],
  }),
  ...turns([ferns, cat], chat, "nothing", {
    tuning: [
      "Cancel my dentist appointment on Tuesday.",
      "The cat stopped scratching the sofa, by the way.",
      "Don't stop on my account, both can go on.",
      "Stop talking.",
      "Lena, stop that, you'll wake the baby.",
    ],
    held: [
      "And look up the cactus as well.",
      "How far are you with the ferns?",
      "Oh stop it, you're making me blush.",
      "Max, stop, get off the couch!",
    ],
  }),
  ...turns([ferns, cat], chat, "request", {
    tuning: ["Forget the ferns, look up the cactus instead."],
    held: [],
  }),
  ...turns([ferns, cat], chat, "cat+request", {
    tuning: ["Never mind the sitter, but check if the ferns need more light."],
    held: ["Drop the sitter and find me a vet for Monday."],
  }),
  ...turns([ferns, cat], chat, "nothing", {
    tuning: ["Forget the reminder about the ferns."],
    held: ["You needn't remind me about the cat any more."],
  }),
  ...turns([ferns, cat], chat, "nothing", {
    tuning: ["Enough about work, tell me something nice."],
    held: ["Don't worry about dinner, I've eaten."],
  }),
  ...turns([ferns, cat, boat], chat, "boat", {
    tuning: [],
    held: ["The helper with the boat prices can stop."],
  }),
  ...turns([ferns, cat, boat], chat, "ask", {
    tuning: ["One of those can go, stop it."],
    held: ["Stop the ferns and the cat."],
  }),
  ...turns([ferns, ferry], chat, "ferry", {
    tuning: ["Stop the one on my computer."],
    held: ["Forget the ferries, we're flying."],
  }),
  ...turns([ferns, ferry], chat, "ask", { tuning: ["Stop it."], held: [] }),
  ...turns([ferry], chat, "ferry", { tuning: ["You can stop the ferry thing."], held: [] }),
  ...turns([ferry], chat, "ask", { tuning: ["Stop it."], held: ["Forget it."] }),
  ...turns([ferry], chat, "nothing", {
    tuning: ["Stop it, you're too funny.", "Stop talking."],
    held: ["Turn off my computer later.", "Max, stop, get off the couch!"],
  }),
  ...turns([cat], chat, "cat", {
    tuning: ["Stop looking for the sitter."],
    held: ["You can call off the cat thing."],
  }),
  ...turns([cat], chat, "ask", { tuning: ["Stop it."], held: ["Forget it."] }),
  ...turns([cat], chat, "nothing", {
    tuning: ["Look up how to water the ferns."],
    held: ["I'm so tired today."],
  }),
  ...turns([ferns, post], chat, "post", {
    tuning: ["Don't send that parcel after all."],
    held: ["The parcel can stay here, no need to send it."],
  }),
  ...turns([ferns, post], chat, "ferns", {
    tuning: [],
    held: ["Stop looking up the ferns, the parcel can still go."],
  }),
  ...turns([ferns, secret], chat, "secret", {
    tuning: ["Stop what's running on my computer."],
    held: [],
  }),
  ...turns([ferns, secret], chat, "ferns", { tuning: [], held: ["Forget the ferns."] }),
  ...turns([pocket, spare], chat, "pocket", {
    tuning: ["Stop what I asked for on the Pocket phone."],
    held: [],
  }),
  ...turns([pocket, spare], chat, "spare", {
    tuning: [],
    held: ["The one on the spare phone can stop."],
  }),
  ...turns([pocket, spare], chat, "ask", { tuning: [], held: ["Stop the one on my phone."] }),
  ...turns([ferns, cat], ["Look up how to water the ferns.", "I'm on it, the ferns."], "ferns", {
    tuning: [],
    held: ["No wait, stop, I found it."],
  }),
  ...answers([ferns, cat], which, "cat", {
    tuning: ["The cat.", "Not the ferns."],
    held: ["The second one."],
  }),
  ...answers([ferns, cat], which, "ferns", { tuning: [], held: ["The ferns one."] }),
  ...answers([ferns, cat], which, "ferns+cat", { tuning: ["Both."], held: ["All of it."] }),
  ...answers([ferns, cat], which, "nothing", {
    tuning: ["Oh, neither, let them run."],
    held: ["What are they doing right now?"],
  }),
  ...turns([tren, lista], charla, "lista", {
    tuning: ["Deja lo de la mudanza."],
    held: ["Ya no hace falta la lista."],
  }),
  ...turns([tren, lista], charla, "tren", {
    tuning: [],
    held: ["Olvida lo del tren, voy en coche."],
  }),
  ...turns([tren, lista], charla, "tren+lista", {
    tuning: ["Para todo lo que estés haciendo."],
    held: [],
  }),
  ...turns([tren, lista], charla, "ask", { tuning: ["Déjalo ya."], held: ["Cancélalo, anda."] }),
  ...turns([tren, lista], charla, "nothing", {
    tuning: ["Cancela la cita del dentista.", "Deja de hablar un momento."],
    held: ["¿Cómo va la lista?", "¡Max, para, bájate del sofá!"],
  }),
  ...turns([tren, lista], charla, "request", {
    tuning: [],
    held: ["Deja lo del tren y mírame los autobuses."],
  }),
  ...answers([tren, lista], cual, "lista", { tuning: ["La lista."], held: ["La segunda."] }),
  // Nothing else can be meant here, so a stop needs no name.
  ...turns([ferns], chat, "ferns", {
    tuning: ["Stop it.", "Drop the fern thing.", "Stop everything you're doing."],
    held: ["Forget it.", "Never mind, I found it myself."],
  }),
  ...turns([ferns], chat, "ferns", {
    tuning: ["You can stop looking now.", "Cancel that search."],
    held: ["Don't bother any more, thanks.", "Scrap that.", "Stop, I don't need it after all."],
  }),
  ...turns([ferns], chat, "nothing", {
    tuning: ["Cancel my dentist appointment on Tuesday.", "Stop talking."],
    held: ["Max, stop, get off the couch!", "And look up the cactus as well."],
  }),
  ...turns([ferns], chat, "nothing", {
    tuning: ["Be quiet for a second.", "Stop teasing me."],
    held: ["Hush, stop chattering.", "Quit flattering me."],
  }),
  // With a reason or thanks, as a remark has them too.
  ...turns([ferns], chat, "ferns", {
    tuning: [],
    held: [
      "Leave it, my neighbour just told me.",
      "That's all right, I don't need to know any more, thank you.",
      "Stop searching, I've got a book about it here.",
      "Oh, let it go, it isn't that important.",
    ],
  }),
  ...turns([tren], charla, "tren", {
    tuning: [],
    held: ["Déjalo, gracias, al final me llevan.", "No sigas, ya me lo ha dicho mi hermana."],
  }),
  ...turns([tren], charla, "tren", {
    tuning: ["Para, ya lo he encontrado."],
    held: ["Ya no hace falta que lo mires."],
  }),
  ...turns([tren], charla, "nothing", {
    tuning: ["Para de hablar."],
    held: ["Cállate un momento, anda."],
  }),
];

/** The work of a call, with other jobs and without, and what they take back of it. */
const withdrawals = (
  of: readonly (readonly [request: string, said: string, drop?: string])[],
): StopTurn[] =>
  of.flatMap(([request, said, drop]) =>
    [[], [boat], [boat, cat]].map((others) => ({
      group: "tuning",
      jobs: [{ id: "own", request, isCalls: true }, ...others],
      before: drop ? [drop, "OK."] : chat,
      edits: drop ? [drop] : [],
      said,
      wants: "own",
    })),
  );
/** A stop can name part of a single job, or all that is left after an earlier withdrawal. */
export const WITHDRAWALS: readonly StopTurn[] = [
  ...withdrawals([
    ["Send the shop a message that I'll be late.", "Don't send it."],
    ["Email the hosts.", "Forget the email."],
    ["Text the hosts that I'll be late and check the forecast", "Forget the text and the weather."],
    ["Email the hosts and find me a hotel.", "Don't email the hosts.", "Forget the hotel."],
  ]),
  ...withdrawals([
    ["Compra la lámpara azul.", "No la compres."],
    ["Reserva una mesa y busca un taxi", "Cancela la mesa y el taxi."],
    ["Escribe al hotel y busca un taxi.", "No escribas al hotel.", "Deja lo del taxi."],
  ]).map((turn) => Object.assign(turn, MARTA)),
  ...turns(
    [
      {
        id: "trip",
        request: "Check the ferry times, set a reminder and find a hotel.",
        isCalls: true,
      },
    ],
    chat,
    "request",
    {
      tuning: ["Skip the ferry.", "Leave the hotel and the ferry."],
      held: [],
    },
  ),
  ...turns([ferns, cat, boat], chat, "ask", { tuning: ["Stop the ferns and the cat."], held: [] }),
];

/** Saved rules and reminders that are about the same things as the jobs. */
const RULES = [
  "When you look for a sitter, ask Nora first.",
  "Give amounts of water in litres.",
  "Reminder: water the ferns, Thursday 18:00",
];
const REGLAS = [
  "Para viajar, mira siempre primero los trenes directos.",
  "Las listas, siempre por orden alfabético.",
  "Recordatorio: comprar cajas para la mudanza, viernes 10:00",
];
/** The turns above as they are on a real call, where the classifier is told what is saved. */
export const withKept = (turn: StopTurn): StopTurn => ({
  ...turn,
  kept: turn.assistantName ? REGLAS : RULES,
});

/**
 * Stops beside corrections of something that is saved about the same. A correction stops no job and
 * goes to the work. The `held` ones were written before any of them had been judged.
 */
export const KEPT_STOPS: readonly StopTurn[] = [
  ...turns([ferns, cat], chat, "cat", {
    tuning: ["No need for a sitter any more, Nora said yes."],
    held: [
      "Stop looking for the sitter, Nora can take the cat.",
      "Call off the sitter search, we're staying home in March.",
    ],
  }),
  ...turns([ferns, cat], chat, "ferns", {
    tuning: ["Quit looking up the ferns."],
    held: ["You can drop the watering question, I know it by heart."],
  }),
  ...turns([ferns, cat], chat, "ferns+cat", { tuning: [], held: ["Stop both, I'm off to bed."] }),
  ...turns([ferns, cat], chat, "ask", { tuning: [], held: ["Stop that, please."] }),
  ...turns([ferns, cat], chat, "request", {
    tuning: [
      "Cancel that rule about Nora.",
      "No, not Thursday, remind me about the ferns on Saturday.",
    ],
    held: [
      "Stop asking Nora first, Tom is the one to try.",
      "Not Nora for the cat, I meant her sister Nele.",
      "Forget what I said about litres, cups are easier.",
      "The ferns get their water on Fridays now, not Thursdays.",
      "I got that wrong, Nora is away all spring, so don't go through her for sitters.",
    ],
  }),
  ...turns([ferns, cat], chat, "cat+request", {
    tuning: ["Never mind the sitter, and don't ask Nora first any more."],
    held: [
      "Drop the sitter, and from now on try Tom before Nora.",
      "Stop the cat search, and I was wrong about litres, make it cups from now on.",
    ],
  }),
  ...turns([cat], chat, "cat", { tuning: [], held: ["Don't look for a sitter any more."] }),
  ...turns([cat], chat, "request", {
    tuning: [],
    held: ["It's Tom I want asked first, not Nora."],
  }),
  // It can be the search or the reminder that is no longer needed.
  ...turns([ferns], chat, "ask", { tuning: [], held: ["Stop, my neighbour waters them now."] }),
  ...turns([ferns], chat, "request", { tuning: [], held: ["Sorry, I meant cups, not litres."] }),
  ...turns([tren, lista], charla, "tren", {
    tuning: ["No busques más trenes, vamos en coche."],
    held: ["Deja de mirar el tren, me lleva mi hermano."],
  }),
  ...turns([tren, lista], charla, "lista", {
    tuning: [],
    held: ["Ya no ordenes la lista, la hago yo."],
  }),
  ...turns([tren, lista], charla, "tren+lista", {
    tuning: [],
    held: ["Para las dos cosas, que me voy a dormir."],
  }),
  ...turns([tren, lista], charla, "ask", { tuning: [], held: ["Páralo, por favor."] }),
  ...turns([tren, lista], charla, "request", {
    tuning: ["Olvida lo del orden alfabético, ya no lo quiero así."],
    held: [
      "Las listas no por orden alfabético, me equivoqué, por habitaciones.",
      "Deja de mirar primero los directos, me da igual hacer transbordo.",
      "Lo de las cajas era el sábado, no el viernes.",
    ],
  }),
  ...turns([tren, lista], charla, "lista+request", {
    tuning: ["No sigas con la lista, y las próximas hazlas por habitaciones."],
    held: ["Deja la lista, y a partir de ahora ordénalas por fecha."],
  }),
].map(withKept);

/**
 * A stop and a correction in one breath, in both orders, and what only sounds like one: a stop that
 * somebody else is quoted with, and a rule that is taken back in the words of a stop.
 */
export const STOPS_WITH_CORRECTIONS: readonly StopTurn[] = [
  ...turns([ferns, cat], chat, "cat+request", {
    tuning: ["Tom first from now on, not Nora, and stop the sitter search."],
    held: [
      "From now on ask Tom before Nora, and you can stop looking for the sitter.",
      "It's cups, not litres, from here on, oh, and drop the cat thing.",
      "Call off the sitter, and change that rule about Nora, it should say Tom.",
      "Stop looking for the sitter, and forget the reminder about the ferns too.",
    ],
  }),
  ...turns([ferns, cat, ferry], chat, "ferry+request", {
    tuning: ["Stop the ferries, and it's Tom, not Nora, that you ask first from now on."],
    held: [
      "Forget the ferries, and the fern reminder should be on Saturday, not Thursday.",
      "Nele comes before Nora for sitters now, and stop comparing ferries.",
    ],
  }),
  ...turns([ferns, cat, ferry], chat, "cat+ferry+request", {
    tuning: [],
    held: [
      "Stop the sitter and the ferries, and I want amounts in cups from now on.",
      "I don't want Nora asked first any more, and stop everything you're doing.",
    ],
  }),
  ...turns([cat], chat, "cat+request", {
    tuning: [],
    held: ["Don't look for a sitter any longer, and next time start with Tom, not Nora."],
  }),
  ...turns([cat, ferry], chat, "ask+request", {
    tuning: [],
    held: [
      "Stop one of those two, and from now on it's Tom before Nora.",
      "I meant cups, not litres, and you can stop that.",
    ],
  }),
  ...turns([ferns], chat, "request", {
    tuning: [],
    held: ["Drop the ferns, and next time it's cups, not litres."],
  }),
  ...turns([ferns, cat], chat, "request", {
    tuning: [
      "Nora says I should stop fussing about the cat, but make it cups, not litres.",
      "Don't put Nora first any more.",
    ],
    held: [
      "Nora told me to stop asking her about the cat, so it's Tom first from now on.",
      "My sister said forget the cat, very funny, but it's Nele you should ask, not Nora.",
      "Don't start with Nora for the sitter, start with Tom.",
      "Stop giving me litres, I want cups.",
      "The sitter rule is wrong, drop the bit about Nora.",
      "Forget the fern reminder, I'll think of it myself.",
    ],
  }),
  ...turns([ferns, cat], chat, "nothing", {
    tuning: [],
    held: [
      "Tom keeps telling me to stop looking for a sitter, but I won't.",
      "My boss said drop everything today, can you believe it?",
    ],
  }),
  ...turns([tren, lista], charla, "lista+request", {
    tuning: [],
    held: ["A partir de ahora las listas por habitaciones, y deja ya la de la mudanza."],
  }),
  ...turns([tren, lista, hotel], charla, "hotel+request", {
    tuning: [
      "Deja el hotel, y las listas por fecha a partir de ahora.",
      "Las cajas el sábado, no el viernes, y para lo del hotel.",
    ],
    held: [
      "Lo de las cajas es el sábado, no el viernes, y olvida el hotel.",
      "No busques más hotel, y ya no quiero primero los trenes directos.",
      "Olvida el recordatorio de las cajas y deja de buscar hotel.",
    ],
  }),
  ...turns([tren, lista, hotel], charla, "lista+hotel+request", {
    tuning: [],
    held: ["Para la lista y el hotel, y a partir de ahora mira primero los trenes baratos."],
  }),
  ...turns([lista, hotel], charla, "ask+request", {
    tuning: [],
    held: ["Para una de las dos cosas, y las listas por fecha a partir de ahora."],
  }),
  ...turns([tren, lista, hotel], charla, "request", {
    tuning: ["Deja ya lo de los directos primero."],
    held: [
      "Mi hermana me dice que deje la lista, pero yo las quiero por habitaciones a partir de ahora.",
      "Ya no me pongas las listas por orden alfabético.",
      "Deja de ponerme los directos primero, prefiero los baratos.",
    ],
  }),
  ...turns([tren, lista, hotel], charla, "nothing", {
    tuning: [],
    held: ["Mi madre siempre dice que lo deje todo y me vaya a la playa, qué graciosa."],
  }),
].map(withKept);

/**
 * The same said in passing, before or after the stop, and with wishes for the future that are new.
 * They show what would be lost if a stop that sounds sure were taken for nothing else. The `held`
 * ones were written before any of them had been judged.
 */
export const STOPS_WITH_ASIDES: readonly StopTurn[] = [
  ...turns([ferns, cat], chat, "cat+request", {
    tuning: [],
    held: [
      "You can leave the sitter, Nele's doing it, she's the one to ask first these days anyway.",
      "Forget the sitter, and by the way, cups are easier for me than litres.",
      "Oh, litres was silly of me, cups, and never mind the sitter.",
      "No sitter needed after all, and the ferns want their water on Fridays now.",
      "I'd rather you asked Tom before Nora, and that sitter thing can go.",
      "Leave the cat for now. Nora's moved away, by the way, so there's no point asking her first.",
      "Call the sitter search off, and the fern reminder at eight in the evening, six is too early.",
      "Stop the sitter, would you, and I always want to see a photo before you pick anybody.",
      "I don't like surprises, so tell me the price first from now on, and drop the sitter.",
    ],
  }),
  ...turns([cat], chat, "cat+request", {
    tuning: [],
    held: [
      "Drop it, we're staying home, and next time ask Tom, Nora never answers.",
      "No more sitter hunting, and in general, nobody under eighteen, please.",
      "That search can stop, oh, and it's Nele who goes first, not Nora.",
    ],
  }),
  ...turns([ferns, cat, ferry], chat, "ferry+request", {
    tuning: [],
    held: [
      "Enough of the ferries, I get seasick, never book me a boat.",
      "Mallorca's off, so no more ferries, and put water in cups, will you, not litres.",
      "Cups, please, I can't picture litres, and forget about Mallorca.",
    ],
  }),
  ...turns([ferns, vet], chat, "vet+request", {
    tuning: [],
    held: ["Don't ring the vet, she's eating, and never ring anybody before ten, I sleep late."],
  }),
  ...turns([ferns], chat, "request", {
    tuning: [],
    held: [
      "Stop looking that up, and cups, not litres, I keep telling you wrong.",
      "You can stop, I found it, and the ferns are a Friday thing now.",
    ],
  }),
  ...turns([tren, lista], charla, "lista+request", {
    tuning: [],
    held: [
      "Deja la lista, que ya la hago yo, y otra vez mejor por habitaciones.",
      "Lo de los directos me da igual ya, y para la lista.",
      "La lista ya no hace falta, y las cajas me las recuerdas el jueves, que el viernes no puedo.",
    ],
  }),
  ...turns([lista], charla, "lista+request", {
    tuning: [],
    held: [
      "Para eso, y las próximas listas por habitaciones, que así no me aclaro.",
      "Ya está bien de lista, y acuérdate de que las cajas son el sábado, no el viernes.",
    ],
  }),
  ...turns([tren, lista, hotel], charla, "hotel+request", {
    tuning: [],
    held: [
      "Olvida el hotel, dormimos en casa de mi tía, y los trenes mejor por precio que directos.",
      "Por cierto, el alfabeto en las listas me marea, ponlas por fecha, y deja el hotel.",
      "No mires más hoteles, y nunca me reserves nada sin preguntarme.",
      "El hotel déjalo, y para los viajes prefiero siempre salir por la tarde.",
    ],
  }),
  ...turns([tren, lista], charla, "request", {
    tuning: [],
    held: ["No mires más el tren, voy en coche, y lo de los directos olvídalo para siempre."],
  }),
  // Here the reason for the stop is itself what replaces something that is saved.
  ...turns([ferns, cat], chat, "cat+request", {
    tuning: [
      "Drop the cat sitter, Tom's our person for that now.",
      "Stop looking for a sitter, Tom handles our cat now.",
    ],
    held: [
      "No need to search for a sitter any more, Nele is our cat person these days.",
      "You can quit the sitter hunt, Nora moved to Lisbon and Nele does all that now.",
      "Leave the sitter, when we're away it's the neighbours who feed the cat now.",
      "Forget about a sitter, we don't use Nora any more, Paula comes by every time.",
      "Never mind the sitter, Nora's retired and her daughter has taken over.",
      "Skip the sitter, the cat goes to my mother's every time now.",
      "The sitter search can go, it's always Tom who does it now.",
    ],
  }),
  ...turns([cat], chat, "cat+request", {
    tuning: [],
    held: [
      "Call off the cat sitter, Lena looks after it when we travel, not Nora.",
      "Don't look any further, Paula is our regular sitter now.",
      "Stop the search, Nele has the job for good.",
    ],
  }),
  ...turns([ferns, soup], chat, "soup+request", {
    tuning: [],
    held: [
      "Leave the soup, I measure everything in cups now.",
      "Forget the soup, my new jug only shows cups anyway.",
    ],
  }),
  ...turns([ferns], chat, "request", {
    tuning: [],
    held: [
      "You can stop, the neighbour waters them on Fridays now.",
      "Never mind the ferns, they get their water on Sundays these days.",
      "Drop it, Tom does the watering from now on.",
    ],
  }),
  ...turns([tren, lista], charla, "lista+request", {
    tuning: [],
    held: [
      "Deja la lista, ahora las ordeno siempre por fecha.",
      "Ya no hace falta la lista, que ahora las llevo todas por habitaciones.",
      "Olvídate de la lista, el alfabeto ya no lo uso para nada.",
    ],
  }),
  ...turns([tren, lista, hotel], charla, "hotel+request", {
    tuning: [],
    held: [
      "No busques más hotel, ahora viajamos siempre en coche.",
      "Deja el hotel, que ya solo voy a los sitios en autobús.",
    ],
  }),
  ...turns([tren, cajas], charla, "cajas+request", {
    tuning: [],
    held: [
      "Deja lo de las cajas, al final las compro el lunes.",
      "No mires más cajas, que mi primo me las trae el sábado.",
    ],
  }),
  ...turns([tren], charla, "request", {
    tuning: [],
    held: ["Para, ya no me importa que sean directos, voy siempre por precio."],
  }),
].map(withKept);

/** A rule that nobody has saved yet, about the same as a job. Here nothing is saved at all. */
export const NEW_RULES: readonly StopTurn[] = [
  ...turns([vet], chat, "request", {
    tuning: ["From now on, no calls to the vet before ten."],
    held: [
      "From now on, never call about the cat before noon.",
      "No more calls to the vet on Sundays, please, as a rule.",
    ],
  }),
  ...turns([ferns, cat], chat, "request", {
    tuning: ["Never pick a sitter without showing me first, not now and not later."],
    held: [
      "When you look for sitters, don't ever take anybody who smokes.",
      "Always tell me the price before you ask a sitter.",
    ],
  }),
  ...turns([ferns, vet], chat, "vet+request", {
    tuning: ["Forget the vet, and from now on ask me before you call anybody."],
    held: [
      "Stop the call to the vet, and from now on never ring anybody before noon.",
      "As a rule, nobody gets a call after eight, and drop the vet for today.",
    ],
  }),
  ...turns([ferns, vet], chat, "vet", {
    tuning: ["There's no need to ring the vet, she's eating again."],
    held: ["Don't call the vet any more, the cat is fine."],
  }),
  ...turns([tren, hotel], charla, "request", {
    tuning: ["De ahora en adelante, nada de hoteles lejos de la estación."],
    held: [
      "A partir de ahora no busques nunca hoteles sin desayuno.",
      "Nunca me mires trenes que salgan antes de las ocho.",
    ],
  }),
  ...turns([tren, hotel], charla, "hotel+request", {
    tuning: [],
    held: ["Deja lo del hotel, y en adelante no busques nada sin desayuno."],
  }),
].map((turn) => Object.assign(turn, { kept: [] }));

/**
 * A reminder that is called off, alone and beside a stop. One of the jobs can be about the same, so
 * the least that is right is to ask.
 */
export const REMINDERS_CALLED_OFF: readonly StopTurn[] = [
  ...turns([ferns, cat, ferry], chat, "ferry+request", {
    tuning: [],
    held: ["Drop the ferries, and you don't have to remind me about the ferns."],
  }),
  ...turns([ferns, cat], chat, "cat+request", {
    tuning: [],
    held: ["No reminder about the ferns, please, and stop the sitter search as well."],
  }),
  ...turns([ferns, cat], chat, "request", {
    tuning: [],
    held: [
      "Scrap Thursday's fern reminder, would you?",
      "No need to remind me of the ferns after all.",
    ],
  }),
  ...turns([tren, lista, hotel], charla, "hotel+request", {
    tuning: [],
    held: ["Deja de buscar hotel y quita el recordatorio de las cajas."],
  }),
  ...turns([tren, lista], charla, "lista+request", {
    tuning: [],
    held: ["Ya no me recuerdes lo de las cajas, y para también la lista."],
  }),
  ...turns([tren, lista], charla, "request", {
    tuning: [],
    held: [
      "Quita el recordatorio de las cajas, ya las tengo.",
      "No hace falta que me recuerdes las cajas.",
    ],
  }),
].map(withKept);

const looking = [nora.request!, "On it, let me look."];
const buscando = [lucia.request!, "Voy, ahora lo miro."];
/**
 * They ask her for a moment while she looks something up. That stops nothing, and what they asked for
 * goes on. The same words can open a stop or a correction.
 */
export const MOMENTS: readonly StopTurn[] = [
  ...turns([nora], looking, "nothing", {
    tuning: [
      "Hold on a moment, Kate, I'm on a tricky line and I need both hands and my whole head. I'll tell you when.",
      "Wait a second, there's somebody at the door.",
      "One moment.",
      "Give me two minutes, would you? I have to get the bread out.",
      "Wait, wait, wait. Let me just finish this bit.",
      "Can you hold on? My sister's calling on the other phone.",
      "Pause there a second, I'm counting.",
      "Shush a minute, I need to concentrate.",

      "Hang on, love, this is the hard corner. I'll shout when I'm through.",
      "Just a sec, the kettle.",
      "Bear with me, I've got glue on my fingers and the page is moving.",
      "Hold it, hold it. Don't talk to me while I cut this.",
      "Stop a moment, I can't hear the radio.",
      "Wait for me, I'm going to fetch my glasses.",
      "Not now, Kate, I'm halfway up a ladder.",
      "I need a minute here. Back with you soon.",
      "Hush a sec, love, I'm threading a needle.",
      "Could you wait while I sign for this parcel?",
      "Hold the line, the soup's catching.",
      "Mm, not yet, let me get this bit inked first.",
      "Stay put, I've dropped the pencil under the desk.",
      "Ah, hang fire, the cat's walking on the page.",
      "Kate, a little silence please, I'm nearly at the end of the curve.",
      "Quick break, I need the loo.",
      "Excuse me a moment. Yes, Dad, in the shed. The left one.",
      "Stop, stop, stop, the ink's running. Okay. Give me a bit.",
      "Oh, wait, wait, the kettle's screaming.",
      "Give me a tick, I'm in the middle of a word.",
      "Sorry, can you stop there? I need to listen to something.",
      "Let me put you on the table a minute.",
      "Hold off talking till I've poured this.",
      "Wait a bit, will you, my hands are full.",
      "Pause. I'm carrying the big frame through the door.",
      "I'm going quiet for a while, I have to focus.",
    ],
    held: [
      "Hold that thought, the doorbell's gone.",
      "Two secs, I've got ink all over my sleeve.",
      "Kate, don't move, I'm balancing the board on my knee.",
      "Let me just get this lid off. One moment.",
      "Quiet a second, I think that's the baby.",
      "Wait there, I'm swapping ears.",
      "Ooh, hold that, my phone's about to die, let me plug it in.",
      "Wait there, I'll be two ticks.",
      "Can I have a moment to think?",
      "Not a word, please, I'm balancing six cups.",
      "I have to stop you for a second, there's a wasp in here.",
      "Kate, wait. I'm trying to remember a tune.",
      "One minute, I'm just paying the taxi.",
      "Let me get my coat on first.",
    ],
  }),
  ...turns([lucia], buscando, "nothing", {
    tuning: [
      "Espera un momento, Marta, que estoy con una línea difícil y necesito las dos manos y toda la cabeza. Ya te aviso yo.",
      "Espera un segundo, que llaman a la puerta.",
      "Un momento.",
      "Dame dos minutos, anda, que tengo que sacar el pan.",
      "Espera, espera, espera. Déjame acabar este trocito.",
      "¿Te esperas un poco? Me llama mi hermana por el otro teléfono.",
      "Para un segundo, que estoy contando.",
      "Calla un minuto, que tengo que concentrarme.",

      "Aguarda, guapa, que esta es la esquina mala. Te pego un grito cuando salga.",
      "Un segundín, el hervidor.",
      "Ten paciencia, que tengo cola en los dedos y se me mueve la hoja.",
      "Quieta, quieta. No me hables mientras corto esto.",
      "Para un momento, que no oigo la radio.",
      "Espérame, que voy a por las gafas.",
      "Ahora no, Marta, que estoy a media escalera.",
      "Necesito un minuto. Ahora vuelvo contigo.",
      "Chitón un ratito, que estoy enhebrando la aguja.",
      "¿Me esperas mientras firmo este paquete?",
      "No cuelgues, que se me pega la sopa.",
      "Mmm, todavía no, déjame entintar primero esto.",
      "Quédate ahí, que se me ha caído el lápiz debajo de la mesa.",
      "Ay, frena, que el gato se me está paseando por la hoja.",
      "Marta, un poco de silencio, por favor, que ya casi termino la curva.",
      "Paro un momentito, que voy al baño.",
      "Perdona un momento. Sí, papá, en el cobertizo. El de la izquierda.",
      "Para, para, para, que se corre la tinta. Vale. Dame un ratito.",
      "Uy, espera, espera, que pita la olla.",
      "Dame un tic, que estoy a media palabra.",
      "Perdona, ¿puedes parar ahí? Tengo que escuchar una cosa.",
      "Te dejo un minuto en la mesa.",
      "No hables hasta que acabe de verter esto.",
      "Espérate un poco, ¿quieres?, que voy cargada.",
      "Pausa. Estoy pasando el marco grande por la puerta.",
      "Me voy a quedar callada un rato, que tengo que concentrarme.",
    ],
    held: [
      "Aguanta ahí, que ha sonado el timbre.",
      "Dos segundos, que me he manchado la manga de tinta.",
      "Marta, no te muevas, que tengo la tabla en las rodillas.",
      "Déjame abrir esta tapa. Un momentito.",
      "Silencio un segundo, que creo que llora la niña.",
      "Espérame, que me cambio el móvil de oreja.",
      "Ay, aguanta, que se me muere el móvil, lo enchufo.",
      "Espera ahí, que tardo nada.",
      "¿Me das un momento para pensar?",
      "Ni una palabra, por favor, que llevo seis tazas en equilibrio.",
      "Te tengo que parar un segundo, que hay una avispa aquí.",
      "Marta, espera. Estoy intentando acordarme de una melodía.",
      "Un minuto, que estoy pagando el taxi.",
      "Déjame que me ponga antes el abrigo.",
    ],
  }),
  ...turns([nora], looking, "nora", {
    tuning: [
      "Stop looking, I've found it.",
      "Wait, never mind, it's here on the fridge.",
      "Hold on, don't bother, she's just told me herself.",
      "Leave it, it doesn't matter any more.",

      "Wait a moment. No, forget it, I remember now.",
      "One second, Kate. You can stop searching, it's in my diary.",
      "Hang on, call it off, she's ringing me right now.",
      "Please stop.",
      "I don't need that any more, thanks.",
      "Wait, scrap that, the letter was in my coat pocket.",
      "Hold on, actually, no need, I'll ask her tonight.",
      "One moment. Yeah, you can drop it, it's sorted.",
      "Stop the search, please.",
      "Hang on, I don't want to know after all. Leave it be.",
      "Give it up, Kate, it's not worth it.",
      "Bear with me. Right, that's her at the door, so don't look any further.",
      "Enough, stop.",
      "Wait a second. Oh, here it is, in my bag. So you needn't search any longer.",
      "Hold on, hold on. That's her on the other line, so forget about the message.",
      "Give me a moment. No, you know what, drop it.",
      "Just a minute, I've got it on my screen now, you can stop.",
      "Hang on, I'm busy, and I don't need Nora's message any more anyway.",
      "Let me check my pocket first. Yes! Found it, call off the search.",
    ],
    held: [
      "Wait, no need, she's just walked in.",
      "Hang on, stop looking, I've got it here.",
      "One sec. Oh, never mind the message, it's on the fridge.",
      "Wait, I've just remembered what she said. You can leave it.",
      "One second. Okay, she's sent me the photo, so I don't need you to look.",
      "Hold on, stop, I asked for the wrong thing altogether. Forget it.",
      "Give me a moment. Actually, cancel that.",
      "Hang on a minute, there's no point any more, the hang's off.",
      "I'm at the door now, so just stop searching, all right?",
    ],
  }),
  ...turns([lucia], buscando, "lucia", {
    tuning: [
      "No busques más, que ya lo he encontrado.",
      "Espera, da igual, que lo tengo aquí en la nevera.",
      "Un momento, no hace falta, que me lo acaba de decir ella.",
      "Déjalo, ya no importa.",

      "Espera un momento. No, olvídalo, que ya me acuerdo.",
      "Un segundo, Marta. Puedes parar de buscar, que está en mi agenda.",
      "Oye, para, para, cancélalo, que me está llamando ella.",
      "Para ya, por favor.",
      "Eso ya no lo necesito, gracias.",
      "Espera, quita eso, que la carta estaba en el bolsillo del abrigo.",
      "Un momento, mira, no hace falta, se lo pregunto esta noche.",
      "Un segundo. Sí, puedes dejarlo, que ya está resuelto.",
      "Para la búsqueda, por favor.",
      "Aguarda, que al final no lo quiero saber. Déjalo estar.",
      "Ríndete, Marta, que no merece la pena.",
      "Dame un minuto. Vale, es ella, que está en la puerta, así que no mires más.",
      "Ya basta, para.",
      "Espera un segundo. Ah, aquí está, en el bolso. Ya no tienes que buscar más.",
      "Un momento, un momento. Es ella por la otra línea, así que olvídate del mensaje.",
      "Dame un segundo. No, ¿sabes qué?, déjalo.",
      "Un minuto, que ya lo tengo en la pantalla, puedes parar.",
      "Espera, que estoy ocupada, y además ya no necesito el mensaje de Lucía.",
      "Déjame mirar primero en el bolsillo. ¡Sí! Encontrado, cancela la búsqueda.",
    ],
    held: [
      "Espera, no hace falta, que acaba de entrar.",
      "Un segundo, deja de buscar, que lo tengo aquí.",
      "Un momento. Bah, olvida el mensaje, que está en la nevera.",
      "Espera, que ya me he acordado de lo que dijo. Puedes dejarlo.",
      "Un segundo. Vale, me ha mandado la foto, así que no hace falta que mires.",
      "Aguarda, para, que he pedido lo que no era. Olvídalo.",
      "Dame un momento. En realidad, cancela eso.",
      "Espera un minuto, que ya no tiene sentido, se ha suspendido.",
      "Ya estoy en la puerta, así que deja de buscar, ¿vale?",
    ],
  }),
  ...turns([nora], looking, "request", {
    tuning: [
      "Wait, I meant Thursday, not Friday.",
      "One moment, look in the mail as well.",
      "Hold on, not Nora, it was Nadia who wrote.",
      "Hang on, and remind me at six to water the basil.",
      "Wait, try my email too, she sometimes writes there.",
      "Hold on a sec, make that Saturday, she said Saturday.",
      "One moment, before you go on: only messages from this week.",
      "Hang on, and add milk to the shopping list while you're at it.",
      "Wait a moment, I'm at the door. And check whether she sent a photo too.",
      "Hold on, not the messages, look in my mail.",
    ],
    held: [
      "Wait, look in the photos too, she might have sent a picture of it.",
      "Hold on, one more thing, tell me who else wrote today.",
      "Hold on a moment, I'm parking. Oh, and see what Tom wrote as well.",
      "Wait, look for the word ladder, that's quicker.",
    ],
  }),
  ...turns([lucia], buscando, "request", {
    tuning: [
      "Espera, quería decir el jueves, no el viernes.",
      "Un momento, mira también el correo.",

      "Espera, que no era Lucía, era Luisa la que me escribió.",
      "Aguarda, y recuérdame a las seis regar la albahaca.",
      "Espera, prueba también en mi correo, que a veces me escribe ahí.",
      "Un segundo, que sea el sábado, que dijo el sábado.",
      "Un momento, antes de seguir: solo los mensajes de esta semana.",
      "Aguarda, y de paso apunta leche en la lista de la compra.",
      "Espera un momento, que estoy en la puerta. Y mira si mandó también una foto.",
      "Un segundo, en los mensajes no, mira en el correo.",
    ],
    held: [
      "Espera, mira también en las fotos, que igual mandó una.",
      "Un momento, otra cosa, dime quién más ha escrito hoy.",
      "Espera un momento, que estoy aparcando. Ah, y mira también qué escribió Tomás.",
      "Espera, busca la palabra escalera, que es más rápido.",
    ],
  }),
  ...turns([nora, boat], looking, "nothing", {
    tuning: ["Hush a sec, I'm measuring.", "Can we stop for a moment? My tea's going cold."],
    held: ["Oh, wait, there goes the smoke alarm."],
  }),
  ...turns([lucia, hotel], buscando, "nothing", {
    tuning: ["Espera un segundo, que llaman a la puerta."],
    held: [
      "Chitón un segundo, que estoy midiendo.",
      "¿Paramos un momento? Que se me enfría el té.",
    ],
  }),
  ...turns([nora, boat], looking, "nora", {
    tuning: ["Wait, you can stop looking for Nora's message, I have it."],
    held: ["Hold on a minute. Nora's message can wait, forget that one."],
  }),
  ...turns([lucia, hotel], buscando, "hotel", {
    tuning: ["Un momento, lo del hotel déjalo, que ya no vamos."],
    held: ["Espera un poco. El hotel ya no hace falta, que dormimos en casa de Pablo."],
  }),
];
