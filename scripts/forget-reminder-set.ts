/**
 * Words that call off a reminder which is set, and words that only stop what is going on. Everybody
 * in them is invented. `held` turns were written before any wording was tried and never tuned on.
 */
export type ForgetTurn = {
  group: "tuning" | "held";
  /** `reminder` asks for one that is set to go, `stop` ends or drops something else, `talk` asks nothing. */
  wants: "reminder" | "stop" | "talk";
  /** What was said before, in turns, ending with her. */
  before: readonly string[];
  /** Work that runs when it is said, where it does. */
  running: string;
  /** Said while its reminder is being set. It may be saved by then, so stopping that work can miss it. */
  onlyRunning?: true;
  said: string;
};

const set = (asked: string, answer: string) => [asked, answer];
const ondra = set("Remind me at five to call Ondra.", "Done, five o'clock.");
const ondraEs = set("Recuérdame a las cinco que llame a Ondra.", "Hecho, a las cinco.");
const list = "What's still on the grocery list?";
const listEs = "¿Qué queda en la lista de la compra?";
const [looking, lookingEs] = ["Let me look.", "Voy a mirar."];

const turns = (
  group: ForgetTurn["group"],
  wants: ForgetTurn["wants"],
  before: readonly string[],
  running: string,
  ...said: string[]
): ForgetTurn[] => said.map((text) => ({ group, wants, before, running, said: text }));

export const FORGET_TURNS: readonly ForgetTurn[] = [
  ...turns(
    "tuning",
    "reminder",
    [...ondra, list, looking],
    list,
    "Actually forget the Ondra reminder.",
    "And cancel the reminder about Ondra, I've just called.",
    "Drop the daily reminder about the paper, would you?",
    "Oh, Ondra rang me already. Could you call off that reminder only? The rest still stands.",
  ),
  ...turns(
    "tuning",
    "reminder",
    [...ondraEs, listEs, lookingEs],
    listEs,
    "Quita el recordatorio de Ondra, que ya le he llamado.",
    "Olvida el recordatorio del papel, ya no hace falta.",
    "Oye, ya he llamado a Ondra: anula ese recordatorio, y solo ese.",
  ),
  ...turns(
    "tuning",
    "stop",
    [...ondra, list, looking],
    list,
    "Never mind, forget it, I've found the list.",
    "Oh, stop looking, it's here on the fridge.",
    "Cancel that, I've got it.",
  ),
  ...turns(
    "tuning",
    "stop",
    [...ondraEs, listEs, lookingEs],
    listEs,
    "Déjalo, no hace falta, ya la he encontrado.",
    "Para, para, que ya la tengo.",
  ),

  ...turns(
    "tuning",
    "talk",
    [...ondra, list, looking],
    list,
    "Honestly, I'd forget my own head without these reminders.",
    "Thanks for that reminder about Ondra earlier.",
  ),
  ...turns(
    "tuning",
    "talk",
    [...ondraEs, listEs, lookingEs],
    listEs,
    "Sin tus recordatorios se me olvidaría hasta la cabeza.",
  ),
  {
    group: "tuning",
    wants: "reminder",
    before: ["Hey!", "Hey you.", "Remind me at five to call Ondra.", "On it."],
    running: "Remind me at five to call Ondra.",
    onlyRunning: true,
    said: "No, wait, don't set that, I'll remember.",
  },

  ...turns(
    "held",
    "reminder",
    [
      ...set("Remind me tonight to water the ferns.", "Seven this evening, ferns."),
      "Has the courier written?",
      "Checking.",
    ],
    "Has the courier written?",
    "You can forget about reminding me of the ferns.",
    "Scrap the fern reminder.",
    "I don't need the reminder for the ferns any more.",
    "Never mind the ferns reminder, I've done them.",
    "Oh, forget the one about the ferns, it's done.",
    "Lose the seven o'clock reminder, please.",
    "Forget that reminder.",
    "Don't remind me about the ferns after all.",
  ),
  ...turns(
    "held",
    "reminder",
    [
      ...set("Recuérdame esta noche que riegue los helechos.", "A las siete, los helechos."),
      "¿Ha escrito el mensajero?",
      "Lo miro.",
    ],
    "¿Ha escrito el mensajero?",
    "Olvídate del recordatorio de los helechos.",
    "El recordatorio de los helechos ya no lo necesito.",
    "Al final no me recuerdes lo de los helechos.",
    "Deja lo del recordatorio de los helechos, que ya están regados.",
    "Bórrame el de las siete, anda.",
    "Olvida ese recordatorio.",
    "Pasa del recordatorio de los helechos, ya los he regado.",
    "Ya no hace falta que me avises de los helechos.",
  ),
  ...turns(
    "held",
    "stop",
    [
      ...set("Remind me tonight to water the ferns.", "Seven this evening, ferns."),
      "Has the courier written?",
      "Checking.",
    ],
    "Has the courier written?",
    "Forget it.",
    "Never mind that.",
    "Actually, never mind.",
    "Oh, forget that, he's at the door.",
    "Leave it, it doesn't matter.",
    "Don't bother, I can see his message.",
    "Stop, stop, that's enough.",
    "Forget about the courier.",
  ),
  ...turns(
    "held",
    "stop",
    [
      ...set("Recuérdame esta noche que riegue los helechos.", "A las siete, los helechos."),
      "¿Ha escrito el mensajero?",
      "Lo miro.",
    ],
    "¿Ha escrito el mensajero?",
    "Olvídalo.",
    "Da igual, déjalo.",
    "Nada, nada, olvida eso.",
    "No te molestes, que está en la puerta.",
    "Bueno, no importa.",
    "Olvídate del mensajero.",
    "Vale, para ya.",
    "Déjalo estar.",
  ),
  ...turns(
    "held",
    "talk",
    [
      ...set("Remind me tonight to water the ferns.", "Seven this evening, ferns."),
      "Has the courier written?",
      "Checking.",
    ],
    "Has the courier written?",
    "I forgot all about the ferns yesterday, poor things.",
    "Good thing you've got that reminder for the ferns.",
    "I never listen to reminders anyway, ha.",
  ),
  ...turns(
    "held",
    "talk",
    [
      ...set("Recuérdame esta noche que riegue los helechos.", "A las siete, los helechos."),
      "¿Ha escrito el mensajero?",
      "Lo miro.",
    ],
    "¿Ha escrito el mensajero?",
    "Ayer se me olvidaron los helechos, pobres.",
    "Menos mal que me has puesto ese recordatorio.",
    "Yo a los recordatorios no les hago ni caso, ja.",
  ),
  {
    group: "held",
    wants: "reminder",
    before: ["¡Hola!", "¡Hola, guapa!", "Recuérdame esta noche que riegue los helechos.", "Voy."],
    running: "Recuérdame esta noche que riegue los helechos.",
    onlyRunning: true,
    said: "Espera, no, no lo pongas, que ya me acuerdo yo.",
  },
];
