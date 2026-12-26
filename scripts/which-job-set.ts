/** Words said while several jobs are at work, and which of them they stop. Everybody is invented. */
import type { Job } from "../packages/provider-openai/src/intent.ts";

export type StopTurn = {
  jobs: readonly Job[];
  /** What was said before, in turns, ending with her. */
  before: readonly string[];
  /** Words that were taken for a stop of nobody knows what, which her last turn asks about. */
  unclear?: string;
  said: string;
  /** The IDs that are to stop, joined by a plus, "ask" for which one, or "nothing". */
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

const chat = ["How's your evening?", "Slow and nice. Yours?"];
const charla = ["¿Qué tal la tarde?", "Tranquila. ¿Y la tuya?"];
const which = ["Stop it.", "Which one, the ferns or the sitter for the cat?"];
const cual = ["Déjalo ya.", "¿Cuál dejo, lo del tren o la lista?"];

const turns = (
  jobs: readonly Job[],
  before: readonly string[],
  wants: string,
  ...said: string[]
): StopTurn[] => said.map((text) => ({ jobs, before, wants, said: text }));
/** Said to her question which one. */
const answers = (
  jobs: readonly Job[],
  before: readonly string[],
  wants: string,
  ...said: string[]
): StopTurn[] => said.map((text) => ({ jobs, before, unclear: before.at(-2)!, wants, said: text }));

export const STOP_TURNS: readonly StopTurn[] = [
  ...turns(
    [ferns, cat],
    chat,
    "cat",
    "Forget the cat sitter, my sister will do it.",
    "You can stop looking for a sitter.",
    "Never mind the thing I typed about the cat.",
  ),
  ...turns(
    [ferns, cat],
    chat,
    "ferns",
    "Drop the fern thing.",
    "Don't bother with the plants any more.",
  ),
  ...turns(
    [ferns, cat],
    chat,
    "ferns+cat",
    "Stop everything you're doing.",
    "Cancel both of them.",
    "Leave the ferns and the cat, I don't need either.",
  ),
  ...turns([ferns, cat], chat, "ask", "Stop that.", "Cancel it, please.", "Actually, drop it."),
  ...turns(
    [ferns, cat],
    chat,
    "nothing",
    "Cancel my dentist appointment on Tuesday.",
    "And look up the cactus as well.",
    "The cat stopped scratching the sofa, by the way.",
    "How far are you with the ferns?",
    "Don't stop on my account, both can go on.",
    "Oh stop it, you're making me blush.",
    "Stop talking.",
    "Max, stop, get off the couch!",
    "Lena, stop that, you'll wake the baby.",
  ),
  ...turns([ferns, cat, boat], chat, "boat", "The helper with the boat prices can stop."),
  ...turns(
    [ferns, cat, boat],
    chat,
    "ask",
    "One of those can go, stop it.",
    "Stop the ferns and the cat.",
  ),
  ...turns(
    [ferns, ferry],
    chat,
    "ferry",
    "Stop the one on my computer.",
    "Forget the ferries, we're flying.",
  ),
  ...turns([ferns, ferry], chat, "ask", "Stop it."),
  ...turns([ferry], chat, "ferry", "You can stop the ferry thing."),
  ...turns([ferry], chat, "ask", "Stop it.", "Forget it."),
  ...turns([cat], chat, "ask", "Stop it.", "Forget it."),
  ...turns([ferry], chat, "nothing", "Stop talking.", "Max, stop, get off the couch!"),
  ...turns([ferns, post], chat, "post", "Don't send that parcel after all."),
  ...turns([ferns, post], chat, "ferns", "Stop looking up the ferns, the parcel can still go."),
  ...turns([ferns, secret], chat, "secret", "Stop what's running on my computer."),
  ...turns([ferns, secret], chat, "ferns", "Forget the ferns."),
  ...turns([pocket, spare], chat, "pocket", "Stop what I asked for on the Pocket phone."),
  ...turns([pocket, spare], chat, "spare", "The one on the spare phone can stop."),
  ...turns([pocket, spare], chat, "ask", "Stop the one on my phone."),
  ...turns([ferry], chat, "nothing", "Stop it, you're too funny.", "Turn off my computer later."),
  ...turns([cat], chat, "cat", "Stop looking for the sitter.", "You can call off the cat thing."),
  ...turns([cat], chat, "nothing", "Look up how to water the ferns.", "I'm so tired today."),
  ...turns(
    [ferns, cat],
    ["Look up how to water the ferns.", "I'm on it, the ferns."],
    "ferns",
    "No wait, stop, I found it.",
  ),
  ...answers([ferns, cat], which, "cat", "The cat.", "The second one.", "Not the ferns."),
  ...answers([ferns, cat], which, "ferns", "The ferns one."),
  ...answers([ferns, cat], which, "ferns+cat", "Both.", "All of it."),
  ...answers(
    [ferns, cat],
    which,
    "nothing",
    "Oh, neither, let them run.",
    "What are they doing right now?",
  ),
  ...turns([tren, lista], charla, "lista", "Deja lo de la mudanza.", "Ya no hace falta la lista."),
  ...turns([tren, lista], charla, "tren", "Olvida lo del tren, voy en coche."),
  ...turns([tren, lista], charla, "tren+lista", "Para todo lo que estés haciendo."),
  ...turns([tren, lista], charla, "ask", "Déjalo ya.", "Cancélalo, anda."),
  ...turns(
    [tren, lista],
    charla,
    "nothing",
    "Cancela la cita del dentista.",
    "¿Cómo va la lista?",
    "Deja de hablar un momento.",
    "¡Max, para, bájate del sofá!",
  ),
  ...answers([tren, lista], cual, "lista", "La lista.", "La segunda."),
];
