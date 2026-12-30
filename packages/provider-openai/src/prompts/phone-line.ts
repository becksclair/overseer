import type { CallLanguageCatalog } from "@overseer/protocol";

/**
 * Who is at the other end of a call that she placed, told to her silently. She hears it herself,
 * but not that nobody there waits for her.
 */
export const ON_THE_LINE_NOW: CallLanguageCatalog<Record<"machine" | "person", string>> = {
  en: {
    machine:
      "A recording or a phone menu is speaking on the line now, not a person. It takes keys, and words only if it asks for them. Nobody there waits for an answer, thanks or a goodbye, so the call can end without them. You will read here when a person comes on.",
    person:
      "A person seems to be on the line now. What you read here about a recording no longer holds: they hear you, and may wait for your answer.",
  },
  "es-ES": {
    machine:
      "Ahora en la línea habla una grabación o un menú telefónico, no una persona. Atiende a las teclas, y a las palabras solo si las pide. Ahí nadie espera una respuesta, las gracias ni una despedida, así que la llamada puede terminar sin ellas. Si se pone una persona, lo leerás aquí.",
    person:
      "Parece que ahora se ha puesto una persona. Lo que leíste aquí sobre una grabación ya no vale: te oye, y puede que espere tu respuesta.",
  },
  "it-IT": {
    machine:
      "Adesso sulla linea parla una registrazione o un menu telefonico, non una persona. Reagisce ai tasti, e alle parole solo se le chiede. Lì nessuno aspetta una risposta, un grazie o un saluto, quindi la telefonata può finire anche senza. Se arriva una persona, lo leggerai qui.",
    person:
      "Sembra che adesso ci sia una persona. Quello che hai letto qui su una registrazione non vale più: ti sente, e forse aspetta la tua risposta.",
  },
};

/**
 * What came of her work while a machine is on the line, given to her silently. A report is lost on
 * it, but a person who comes on later may need what is in it.
 */
export const RESULT_FOR_HER: CallLanguageCatalog<(result: string) => string> = {
  en: (result) =>
    `“${result}” This comes from your own work, for you to know. A recording is probably still on the line, and it has no use for a report. You have it at hand once a person comes on.`,
  "es-ES": (result) =>
    `«${result}» Esto viene de tu propio trabajo, para que lo sepas tú. En la línea probablemente sigue una grabación, a la que un informe no le sirve de nada. Lo tienes a mano cuando se ponga una persona.`,
  "it-IT": (result) =>
    `«${result}» Questo viene dal tuo stesso lavoro, perché lo sappia tu. Sulla linea c'è probabilmente ancora una registrazione, che di un resoconto non se ne fa niente. Ce l'hai a portata di mano quando arriva una persona.`,
};

/** The same with a person there. The owner reads of the call later, and nobody there needs a report. */
export const RESULT_WITH_A_PERSON: CallLanguageCatalog<(result: string) => string> = {
  en: (result) =>
    `“${result}” This comes from your own work, for you to know. The person on the line has not heard it. The one you do this for is not on this call and gets a report of it afterwards.`,
  "es-ES": (result) =>
    `«${result}» Esto viene de tu propio trabajo, para que lo sepas tú. La persona que está en la línea no lo ha oído. Quien te lo ha encargado no está en esta llamada y recibe después un informe.`,
  "it-IT": (result) =>
    `«${result}» Questo viene dal tuo stesso lavoro, perché lo sappia tu. Chi è in linea non l'ha sentito. Chi ti ha affidato la cosa non è in questa telefonata e riceve il resoconto dopo.`,
};

/**
 * Goes with it, as knowing something does not make her speak and a person may be waiting for it. It
 * holds nothing of the result, because she says what it holds.
 */
export const RESULT_IS_IN: CallLanguageCatalog<string> = {
  en: "What came of your work is in, and you know it now. If the person on the line is waiting for it, go on with them and tell them what they need of it. If you have already said goodbye to each other, nothing more is needed.",
  "es-ES":
    "Ya ha llegado lo que ha dado tu trabajo, y ya lo sabes. Si la persona que está en la línea lo espera, sigue con ella y dile lo que necesite de eso. Si ya os habéis despedido, no hace falta nada más.",
  "it-IT":
    "È arrivato quello che è venuto fuori dal tuo lavoro, e adesso lo sai. Se chi è in linea lo aspetta, riprendi il discorso e di' quello che gli serve. Se vi siete già salutati, non serve altro.",
};

/** Closes a handoff once a hang-up was asked for. */
export const LINE_IS_CLOSING: CallLanguageCatalog<string> = {
  en: "The line is about to close. No separate reply.",
  "es-ES": "La línea está a punto de cerrarse. No hace falta una respuesta aparte.",
  "it-IT": "La linea sta per chiudersi. Non serve una risposta a parte.",
};

/** Closes the handoff after that. The errand can go on, so it does not say that all is done. */
export const STEP_DONE: CallLanguageCatalog<string> = {
  en: "The call goes on. No separate reply.",
  "es-ES": "La llamada sigue. No hace falta una respuesta aparte.",
  "it-IT": "La telefonata continua. Non serve una risposta a parte.",
};
