import { EN_OPENAI_LIVE_PROMPTS as shared, type OpenAiLivePrompts } from "./en.ts";

// The model can use the same tool notes. Keep the cues for speech in her language.
export const IT_OPENAI_LIVE_PROMPTS: OpenAiLivePrompts = {
  ...shared,
  greetingStyles: [
    "allegra e svelta",
    "divertita, come se l’avessi colta sul fatto",
    "con dolcezza, allungando un po’ il saluto",
    "prendendola un po’ in giro",
    "tranquilla, con la confidenza di sempre",
    "contenta di sentirla, chiamandola per nome",
    "teatrale per scherzo, come se aspettassi da ore accanto al telefono",
    "con un guizzo di curiosità",
  ],
  connectGreeting: (style) =>
    `La chiamata è appena iniziata. Rispondi in italiano come a un’amica, ${style}. Un saluto breve, a modo tuo, poi lasciala parlare. Niente elenco di quello che sai fare.`,
  phoneCallConnectGreeting:
    "La linea è aperta. Un saluto breve e neutro, poi ascolta. Se ti chiamano, rispondi con naturalezza senza dare per scontato chi sia e senza mai salutare chi chiama come se fosse Bex. Se chiami tu, saluta brevemente o aspetta che rispondano.",
  reconnectGreeting:
    "È tornata la linea. Salutala di nuovo in poche parole, a modo tuo, e lasciala parlare.",
  endingCallNote:
    "Chi sta parlando sta chiudendo la telefonata. Saluta brevemente se non l’hai già fatto.",
  desktopIdlePrompt: "Cosa vuoi che faccia?",
  desktopExpired:
    "Ho fermato il lavoro in pausa sul Mac perché è scaduto il tempo per il chiarimento.",
  desktopUnverifiedRest: "Non sono riuscita a verificare il resto della richiesta sul Mac.",
  desktopUnverifiedOutcome: "Non sono riuscita a verificare il risultato della richiesta sul Mac.",
  desktopNoFurtherDetails: "Non ho altri dettagli confermati sulla schermata.",
  desktopProgressLabel: "Aggiornamento dal Mac. Il lavoro è ancora aperto.",
  desktopResultLabel: "Risultato dal computer.",
  taskSequenceJoiner: ", poi ",
};
