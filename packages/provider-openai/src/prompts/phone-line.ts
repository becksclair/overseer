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
