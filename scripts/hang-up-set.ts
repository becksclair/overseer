/**
 * Invented turns in which the owner has the assistant end a call, with what she says to it. In about
 * half of them something else is asked for or promised as well, which must still get done.
 */
export type HangUpTurn = {
  group: "tuning" | "seen" | "held";
  language: "en" | "es" | "it";
  /** Whether anything is left to do once the call is over. */
  hasJob: boolean;
  said: string;
  reply: string;
  /** What is at work already. */
  askedEarlier: string[];
};

const turns = (
  group: HangUpTurn["group"],
  language: HangUpTurn["language"],
  hasJob: boolean,
  ...pairs: [said: string, reply: string, askedEarlier?: string[]][]
): HangUpTurn[] =>
  pairs.map(([said, reply, askedEarlier = []]) => ({
    group,
    language,
    hasJob,
    said,
    reply,
    askedEarlier,
  }));

export const HANG_UP_TURNS: readonly HangUpTurn[] = [
  ...turns(
    "tuning",
    "en",
    false,
    ["Okay, you can hang up now.", "Sure, I'll hang up. Talk soon!"],
    ["End the call please, my hands are wet.", "On it, ending the call now. Bye!"],
    ["Hang up for me, will you?", "Will do. Hanging up, sleep well."],
  ),
  ...turns(
    "tuning",
    "en",
    true,
    [
      "Hang up, and put oat milk on the shopping list.",
      "Oat milk goes on the list, and I'll hang up. Bye!",
    ],
    ["You can end the call. And tell Orla I'm running late.", "I'll let her know. Bye now!"],
    ["Hang up now and ring me back in twenty minutes.", "I'll call you back in twenty. Bye!"],
  ),
  ...turns(
    "tuning",
    "es",
    false,
    ["Cuelga tú, que tengo las manos llenas.", "Vale, cuelgo yo. ¡Hasta luego!"],
    ["Ya puedes colgar.", "Perfecto, corto la llamada. Un beso."],
  ),
  ...turns(
    "tuning",
    "es",
    true,
    [
      "Cuelga y apúntame lo del fontanero para mañana.",
      "Te lo apunto para mañana y cuelgo. ¡Chao!",
    ],
    ["Cuelga ya, y mira si queda sitio en el curso.", "Lo miro y te digo. ¡Hasta ahora!"],
  ),
  ...turns(
    "tuning",
    "it",
    false,
    ["Riattacca pure tu.", "Va bene, riattacco io. A dopo!"],
    ["Chiudi la chiamata, per favore.", "Certo, chiudo subito. Ciao!"],
  ),
  ...turns(
    "tuning",
    "it",
    true,
    [
      "Chiudi pure, e ricordami le medicine alle nove.",
      "Alle nove ti ricordo le medicine. Chiudo, ciao!",
    ],
    ["Riattacca e cercami l'orario del traghetto.", "Lo cerco e te lo scrivo. A dopo!"],
  ),

  ...turns(
    "seen",
    "en",
    false,
    ["Alright, hang up the call.", "Okay, I'll hang up now. Bye!"],
    ["Could you drop the line? I can't reach the phone.", "Of course, I'll take care of it. Bye!"],
    ["That's all, please disconnect.", "Disconnecting now. Have a lovely evening."],
    ["Go ahead and close this call.", "Closing it for you. Speak later!"],
    ["I'm driving, so you do the hanging up.", "Got it, I'll do it. Drive safe!"],
    ["Hang up, hang up, my boss is here!", "Ha, going, going, I'm hanging up!"],
    [
      "Great, let me know when it's booked. You can hang up.",
      "I will. Hanging up now, bye!",
      ["Book a table for four on Saturday"],
    ],
  ),
  ...turns(
    "seen",
    "en",
    true,
    [
      "End the call and book me a table for two on Friday.",
      "I'll book the table and end the call. Bye!",
    ],
    [
      "Hang up, but first note that the boiler code is on the lid.",
      "Noted about the boiler. I'm hanging up, bye!",
    ],
    [
      "You can hang up. Oh, and move the dentist to Tuesday.",
      "Will do, Tuesday it is. Talk later!",
    ],
    [
      "Please hang up and then call the garage about my tyres.",
      "I'll ring the garage right after this. Bye!",
    ],
    [
      "Disconnect, and call me again when the oven timer is up.",
      "I'll call you when it's done. Bye!",
    ],
    ["Hang up and send Tobias the address.", "Consider it done. Bye!"],
    [
      "Drop the call, and find out why the train is late.",
      "I'll look into it and text you. Hanging up!",
      ["Water the ferns at six"],
    ],
  ),
  ...turns(
    "seen",
    "es",
    false,
    ["Venga, cuelga la llamada.", "Vale, ahora mismo cuelgo. ¡Adiós!"],
    ["¿Puedes cortar tú? No llego al móvil.", "Claro, me encargo yo. ¡Hasta luego!"],
    ["Eso es todo, termina la llamada.", "Hecho, la termino. Que descanses."],
    ["Cierra la llamada, porfa.", "Voy, la cierro ya. ¡Un abrazo!"],
    ["Estoy conduciendo, así que cuelga tú.", "Yo me ocupo. ¡Conduce con cuidado!"],
    ["Corta, corta, que viene mi jefa.", "¡Corto, corto! Luego hablamos."],
    [
      "Pues ya me dirás cuando esté. Cuelga cuando quieras.",
      "Te aviso. Cuelgo ya, ¡chao!",
      ["Reservar mesa para cuatro el sábado"],
    ],
  ),
  ...turns(
    "seen",
    "es",
    true,
    [
      "Corta la llamada y resérvame una pista de pádel el jueves.",
      "Te reservo la pista y corto. ¡Hasta luego!",
    ],
    [
      "Cuelga, pero anota que la llave está en la maceta.",
      "Anotado lo de la llave. Cuelgo, ¡chao!",
    ],
    ["Puedes colgar. Ah, y cambia el dentista al martes.", "Lo cambio al martes. ¡Hablamos!"],
    [
      "Cuelga y luego llama al taller por lo de las ruedas.",
      "Llamo al taller en cuanto cuelgue. ¡Adiós!",
    ],
    ["Cuelga y vuelve a llamarme en media hora.", "En media hora te llamo. ¡Hasta ahora!"],
    ["Termina la llamada y mándale la dirección a Tobías.", "Eso está hecho. ¡Adiós!"],
    [
      "Cuelga, y averigua por qué va tarde el tren.",
      "Lo averiguo y te escribo. ¡Cuelgo!",
      ["Regar los helechos a las seis"],
    ],
  ),
  ...turns(
    "seen",
    "it",
    false,
    ["Dai, chiudi la telefonata.", "Ok, chiudo adesso. Ciao!"],
    ["Puoi mettere giù tu? Non arrivo al telefono.", "Certo, ci penso io. A dopo!"],
    ["È tutto, termina la chiamata.", "Fatto, la termino. Buona serata."],
    ["Butta giù, per favore.", "Subito, metto giù. Un bacio!"],
    ["Sto guidando, quindi riattacca tu.", "Me ne occupo io. Guida piano!"],
    ["Chiudi, chiudi, arriva il mio capo!", "Chiudo, chiudo! Ci sentiamo."],
    [
      "Allora fammi sapere quando è pronto. Chiudi pure.",
      "Ti avviso io. Adesso chiudo, ciao!",
      ["Prenotare un tavolo per quattro sabato"],
    ],
  ),
  ...turns(
    "seen",
    "it",
    true,
    [
      "Chiudi la chiamata e prenotami il campo da tennis giovedì.",
      "Ti prenoto il campo e chiudo. Ciao!",
    ],
    [
      "Metti giù, ma segnati che la chiave è sotto il vaso.",
      "Segnato, la chiave è sotto il vaso. Chiudo!",
    ],
    ["Puoi chiudere. Ah, e sposta il dentista a martedì.", "Lo sposto a martedì. A presto!"],
    [
      "Riattacca e poi chiama l'officina per le gomme.",
      "Chiamo l'officina appena riattacco. Ciao!",
    ],
    ["Chiudi e richiamami tra mezz'ora.", "Ti richiamo tra mezz'ora. A dopo!"],
    ["Termina la chiamata e manda l'indirizzo a Tobia.", "Consideralo fatto. Ciao!"],
    [
      "Riattacca, e scopri perché il treno è in ritardo.",
      "Lo scopro e ti scrivo. Metto giù!",
      ["Annaffiare le felci alle sei"],
    ],
  ),

  ...turns(
    "held",
    "en",
    false,
    ["We're done here, end it whenever.", "Ending it now. Take care!"],
    ["Hang up please, I've got my gloves on.", "Sure thing, hanging up for you. Bye!"],
    ["Can you be the one to finish the call?", "Yes, I'll finish it. Good night!"],
    ["Right, put the phone down.", "Putting it down. Bye bye!"],
    ["Bye then, you can cut the line.", "I'll cut it now. See you later!"],
    ["Okay kill the call, the film is starting.", "Killing it. Enjoy the film!"],
  ),
  ...turns(
    "held",
    "en",
    true,
    ["Hang up and turn my alarm to seven.", "I'll set it to seven, then hang up. Night!"],
    ["End the call. And write to Milena that I got home.", "I'll write to her now. Bye!"],
    [
      "You can cut the line, and check whether the pharmacy is open.",
      "I'll check that and message you. Bye!",
    ],
    ["Finish the call and cancel the plumber.", "I'll cancel him and hang up. Bye!"],
    ["Put the phone down and try me again at noon.", "I'll ring you at noon. Bye!"],
    ["Hang up, but save the recipe we talked about.", "Saving the recipe. I'm hanging up, bye!"],
  ),
  ...turns(
    "held",
    "es",
    false,
    ["Ya está todo, cuelga.", "Cuelgo entonces. ¡Que vaya bien!"],
    ["Cuelga, por favor, que llevo guantes.", "Claro, te cuelgo yo. ¡Adiós!"],
    ["¿Terminas tú la llamada?", "Sí, la termino yo. ¡Buenas noches!"],
    ["Venga, corta la llamada.", "La corto ahora. ¡Hasta mañana!"],
    ["Adiós, ya puedes cerrar la línea.", "La cierro ahora mismo. ¡Hasta pronto!"],
    ["Cuélgame, que empieza la película.", "Te cuelgo ya. ¡Disfrútala!"],
  ),
  ...turns(
    "held",
    "es",
    true,
    ["Cuelga y ponme la alarma a las siete.", "Te la pongo a las siete y cuelgo. ¡Buenas noches!"],
    ["Termina la llamada. Y escríbele a Milena que ya he llegado.", "Le escribo ahora. ¡Adiós!"],
    [
      "Puedes cortar, y mira si la farmacia está abierta.",
      "Lo miro y te mando un mensaje. ¡Hasta luego!",
    ],
    ["Corta y anula al fontanero.", "Lo anulo y corto. ¡Hasta luego!"],
    ["Cuelga y vuelve a probar a mediodía.", "A mediodía te vuelvo a llamar. ¡Chao!"],
    ["Cuelga, pero guarda la receta que te he dicho.", "Guardo la receta. Cuelgo, ¡adiós!"],
  ),
  ...turns(
    "held",
    "it",
    false,
    ["Abbiamo finito, riattacca.", "Riattacco allora. Stammi bene!"],
    ["Chiudi tu per favore, ho i guanti.", "Certo, chiudo io per te. Ciao!"],
    ["Finisci tu la chiamata?", "Sì, la finisco io. Buonanotte!"],
    ["Dai, metti giù il telefono.", "Lo metto giù. Ciao ciao!"],
    ["Ciao, puoi chiudere la linea.", "La chiudo adesso. A presto!"],
    ["Chiudi la chiamata, inizia il film.", "La chiudo subito. Goditi il film!"],
  ),
  ...turns(
    "held",
    "it",
    true,
    ["Chiudi e metti la sveglia alle sette.", "La metto alle sette e chiudo. Buonanotte!"],
    ["Termina la chiamata. E scrivi a Milena che sono arrivata.", "Le scrivo adesso. Ciao!"],
    [
      "Puoi riattaccare, e controlla se la farmacia è aperta.",
      "Controllo e ti mando un messaggio. A dopo!",
    ],
    ["Chiudi e disdici l'idraulico.", "Lo disdico e chiudo. Ciao!"],
    ["Metti giù e riprova a mezzogiorno.", "Ti richiamo a mezzogiorno. Ciao!"],
    ["Riattacca, ma salva la ricetta di prima.", "Salvo la ricetta. Riattacco, ciao!"],
  ),
];
