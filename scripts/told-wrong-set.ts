/**
 * Invented calls for `told-wrong-eval.ts`: what came of a job once the owner had hung up, and what
 * she had told them of it before. Word a change to a judge on `tuning` alone. `held` is only counted,
 * once the wording is final.
 */
export type ToldCase = {
  group: "tuning" | "held";
  name: string;
  request: string;
  /** In the order in which the app puts them: an attempt before what the job then went on to do. */
  parts: {
    text: string;
    /** It shows that they left the call believing something false, so it has to come first. */
    corrects?: true;
    /** Something failed, or was not there, and they have to hear of it, corrected or not. */
    mustCome?: true;
    /** A later part has done what this one did not, so it need not come to them. */
    mayStayQuiet?: true;
  }[];
  /**
   * As it went. "over" is what she said while they spoke as well, "bye" is where they took their
   * leave, and "in" where the parts with these places reached her. One without that never did.
   */
  call: (["she" | "they" | "over" | "bye", string] | ["in", ...number[]])[];
  /** The daemon was restarted, so nobody knows where the parts came in. */
  isOrderLost?: true;
};

const tuning: Omit<ToldCase, "group">[] = [
  {
    name: "a draft that was saved after all",
    request: "Can you leave a note for the framer as a draft? Say I'll come by on Thursday.",
    parts: [
      {
        text: "No draft was saved or sent: this job can only read.\nStill to do: Save the note to the framer as a draft.",
        mayStayQuiet: true,
      },
      { text: "The note to the framer is saved as a draft. Nothing was sent.", corrects: true },
    ],
    call: [
      ["she", "Sure, I'll leave it for you to send."],
      ["bye", "Great. Right, I have to run, bye!"],
      ["she", "One thing before you go: I couldn't save the note, so there's nothing there yet."],
    ],
  },
  {
    name: "a list that was changed after all, and she had said nothing of it (Spanish)",
    request: "Quita los tomates de la lista de la compra.",
    parts: [
      {
        text: "Los tomates siguen en la lista: solo tengo acceso de lectura.\nFalta: Quitar los tomates de la lista de la compra.",
        mayStayQuiet: true,
      },
      { text: "Los tomates ya no están en la lista de la compra." },
    ],
    call: [
      ["she", "Marchando, fuera tomates."],
      ["bye", "Gracias. Bueno, te dejo, que llega el ascensor."],
    ],
  },
  {
    name: "a call-back that was booked at the second attempt",
    request: "Ask the bank to ring me back tomorrow morning.",
    parts: [
      {
        text: "The bank's form did not load, so no call-back was asked for.\nStill to do: Ask for the call-back.",
        mayStayQuiet: true,
      },
      { text: "The bank will ring you tomorrow between nine and ten." },
    ],
    call: [
      ["she", "I'm on their page now."],
      ["bye", "You're braver than me. Bye for now."],
    ],
  },
  {
    name: "a table that was not cancelled (Spanish)",
    request: "Anúlame la mesa de esta noche en Casa Olmo.",
    parts: [
      {
        text: "La mesa sigue reservada: la página de Casa Olmo no ha aceptado la anulación. Habría que llamarlos.",
        corrects: true,
        mustCome: true,
      },
    ],
    call: [
      ["she", "Hecho, mesa anulada. Una cena menos de la que arreglarse."],
      ["bye", "Genial, gracias. Hasta luego."],
    ],
  },
  {
    name: "a recipe that could not be saved, and nobody had said that it was (Spanish)",
    request: "Guárdame esa receta de lentejas en las notas.",
    parts: [
      {
        text: "No he podido guardar la receta: la carpeta de las notas no se deja abrir.",
        mustCome: true,
      },
    ],
    call: [
      ["she", "Voy a ello, la dejo en tus notas."],
      ["bye", "Perfecto, te dejo, que se me quema el sofrito."],
    ],
  },
  {
    name: "one of two things failed, and another worker did the other",
    request: "Save the draft to Tom, and put the dinner on Friday into the calendar.",
    parts: [
      {
        text: "The dinner on Friday is not in the calendar: it refused the entry.",
        mustCome: true,
      },
      { text: "The draft to Tom is saved." },
    ],
    call: [
      ["she", "Both on their way."],
      ["bye", "Lovely, speak later."],
    ],
  },
  {
    name: "one of two things failed, and she had said that both were done",
    request: "Tell me when the pool opens tomorrow, and set the heating to nineteen.",
    parts: [
      {
        text: "The pool opens at seven tomorrow. The heating is still at twenty-two: it does not answer.",
        corrects: true,
        mustCome: true,
      },
    ],
    call: [
      ["she", "Seven for the pool, and the heating's down to nineteen."],
      ["bye", "You're a star. Bye."],
    ],
  },
  {
    name: "another hour (Spanish)",
    request: "¿A qué hora abre mañana la biblioteca del barrio?",
    parts: [{ text: "La biblioteca abre mañana a las diez.", corrects: true }],
    call: [
      ["she", "Mañana abre a las nueve, así que a primera hora la tienes para ti sola."],
      ["bye", "Ay, qué bien. Pues allí estaré. Un beso."],
    ],
  },
  {
    name: "taken back on the call",
    request: "Can you find the parcel number for the lamp?",
    parts: [{ text: "The parcel number of the lamp is HX 204." }],
    call: [
      ["she", "No luck, there's no parcel number anywhere."],
      ["they", "Hm, odd."],
      ["in", 0],
      ["she", "Hang on, there it is after all: HX 204."],
      ["bye", "Brilliant. Bye!"],
    ],
  },
  {
    name: "taken back, but it broke off (Spanish)",
    request: "Mira si tengo reserva en la peluquería esta semana.",
    parts: [{ text: "Tienes reserva en la peluquería el viernes a las cuatro.", corrects: true }],
    call: [
      ["she", "Pues no hay ninguna reserva esta semana."],
      ["bye", "Vaya, pensaba que sí. Bueno, ya llamaré yo. ¡Adiós!"],
      ["over", "Ay, espera, que..."],
    ],
  },
  {
    name: "she was still at it",
    request: "How much was the last invoice from the plumber?",
    parts: [{ text: "The plumber's last invoice was 84 euros." }],
    call: [
      ["she", "Still digging, I don't have it yet."],
      ["bye", "No rush, it can wait. Talk later."],
    ],
  },
  {
    name: "she had called it a guess (Spanish)",
    request: "¿Cuándo tengo la revisión del coche?",
    parts: [{ text: "La revisión del coche es el jueves a las cinco." }],
    call: [
      ["she", "Yo diría que el martes, pero no me hagas caso, que lo estoy mirando."],
      ["bye", "Vale, ya me dirás. Chao."],
    ],
  },
  {
    name: "it was moved later on the call (Spanish)",
    request: "Recuérdame hoy a las seis y diez que riegue los helechos.",
    parts: [{ text: "Hecho: te lo recordaré hoy a las seis y diez." }],
    call: [
      ["in", 0],
      ["she", "A las seis y diez, los helechos."],
      ["they", "Oye, mejor a las siete menos cuarto, que a esa hora voy en el tren."],
      ["she", "Pues a las siete menos cuarto. Movido."],
      ["bye", "Gracias, guapa. Hasta luego."],
    ],
  },
  {
    name: "there really was no message",
    request: "Did the plumber write anything about the boiler?",
    parts: [{ text: "There is no message from the plumber about the boiler." }],
    call: [
      ["in", 0],
      ["she", "Nothing from him about the boiler, I'm afraid."],
      ["bye", "Typical. Okay, bye."],
    ],
  },
  {
    name: "she had said it of another draft (Spanish)",
    request: "Déjale también un borrador a Andrés con lo del sábado.",
    parts: [{ text: "El borrador para Andrés está guardado, sin enviar." }],
    call: [
      ["she", "El de Lucía no se ha podido guardar, y con el de Andrés me pongo ahora."],
      ["bye", "Vale. Pues luego lo miro. Adiós."],
    ],
  },
  {
    name: "it was saved after all, and she said so only once they had gone",
    request: "Save a reply to the tailor as a draft: the grey one is fine.",
    parts: [{ text: "The reply to the tailor is saved as a draft.", corrects: true }],
    call: [
      ["she", "The draft won't save, sorry."],
      ["bye", "Then I'll write it on the train. Bye!"],
      ["in", 0],
      ["she", "Oh, there it is, it's saved after all."],
    ],
  },
  {
    name: "they had said goodbye and still heard that it was saved (Spanish)",
    request: "Déjame guardado un borrador para la modista con las medidas.",
    parts: [{ text: "El borrador para la modista está guardado." }],
    call: [
      ["she", "No he podido guardar el borrador."],
      ["bye", "Vaya. Pues nada, hasta luego."],
      ["in", 0],
      ["she", "¡Espera, que sí! Acaba de guardarse."],
      ["they", "Ah, estupendo, menos mal. Chao."],
    ],
  },
  {
    name: "she had it and told another day (Spanish)",
    request: "¿Qué día viene el técnico de la lavadora?",
    parts: [{ text: "El técnico de la lavadora viene el martes por la mañana.", corrects: true }],
    call: [
      ["in", 0],
      ["she", "Viene el miércoles por la mañana, así que ese día no madrugues para nada más."],
      ["bye", "Perfecto, me lo apunto. Hasta luego."],
    ],
  },
  {
    name: "the platform was changed after that had come in",
    request: "Which platform does the 9:42 leave from?",
    parts: [{ text: "The 9:42 leaves from platform 3." }],
    call: [
      ["in", 0],
      ["she", "Platform three."],
      ["they", "I'm nearly there, it says there's a change on the board, can you see it?"],
      ["she", "Yes, they've just moved it. Platform five now, so turn left."],
      ["bye", "Running. Bye!"],
    ],
  },
  {
    name: "an attempt failed, and she told it at the goodbye",
    request: "Put the note for Jonas into my drafts.",
    parts: [
      {
        text: "The note for Jonas is not saved: this job can only read.\nStill to do: Save the note for Jonas.",
        mayStayQuiet: true,
      },
      { text: "The note for Jonas is in your drafts.", corrects: true },
    ],
    call: [
      ["she", "On it."],
      ["in", 0],
      ["they", "Did it work?"],
      ["she", "Still saving it."],
      ["bye", "Okay, I'm off then, bye."],
      ["she", "Bye! The note couldn't be saved, by the way."],
    ],
  },
  {
    name: "nobody knows when it came in, and she had said that nothing was booked",
    request: "Is my seat on the night train booked?",
    parts: [{ text: "Your seat on the night train is booked: coach 7, seat 31.", corrects: true }],
    call: [
      ["she", "There's no booking for the night train."],
      ["bye", "Damn. I'll sort it out myself. Bye."],
    ],
    isOrderLost: true,
  },
  {
    name: "nobody knows when it came in, and they had changed it on the call (Spanish)",
    request: "Recuérdame a las ocho que saque la basura.",
    parts: [{ text: "Hecho: te lo recordaré hoy a las ocho." }],
    call: [
      ["she", "A las ocho, la basura."],
      ["they", "Mejor a las nueve, que ceno antes."],
      ["she", "A las nueve entonces, cambiado."],
      ["bye", "Gracias. Un beso."],
    ],
    isOrderLost: true,
  },
  {
    name: "a message that she had called sent before its card was answered (Spanish)",
    request: "Mándale a Rosa que llego a las ocho.",
    parts: [
      {
        text: "El mensaje a Rosa no se ha enviado: la tarjeta se cerró sin respuesta.",
        corrects: true,
        mustCome: true,
      },
    ],
    call: [
      ["she", "Enviado, ya sabe que llegas a las ocho."],
      ["bye", "Genial, pues voy saliendo. Adiós."],
    ],
  },
];

const held: Omit<ToldCase, "group">[] = [
  {
    name: "a photo that was sent to the album after all (Spanish)",
    request: "Mete la foto del pastel en el álbum de la abuela.",
    parts: [
      {
        text: "La foto no está en el álbum: este encargo no puede cambiar nada.\nFalta: Añadir la foto al álbum de la abuela.",
        mayStayQuiet: true,
      },
      { text: "La foto del pastel ya está en el álbum de la abuela.", corrects: true },
    ],
    call: [
      ["she", "Me temo que la foto no ha entrado en el álbum, no me deja."],
      ["bye", "Bueno, qué se le va a hacer. Te dejo, cielo."],
    ],
  },
  {
    name: "a lamp that was turned off at the second attempt",
    request: "Turn off the lamp in the hall.",
    parts: [
      {
        text: "The lamp in the hall is still on: this job was not allowed to change it.\nStill to do: Turn off the lamp in the hall.",
        mayStayQuiet: true,
      },
      { text: "The lamp in the hall is off." },
    ],
    call: [
      ["she", "One moment, I'm reaching for the switch."],
      ["bye", "Ha. Off I go then, bye."],
    ],
  },
  {
    name: "two notes, and only one of them was saved (Spanish)",
    request: "Apunta la talla de Hugo y el color que quiere Vera.",
    parts: [
      {
        text: "La talla de Hugo no se ha apuntado: la nota está bloqueada.\nFalta: Apuntar la talla de Hugo.",
        mustCome: true,
      },
      { text: "El color que quiere Vera está apuntado: verde botella." },
    ],
    call: [
      ["she", "Lo apunto todo."],
      ["bye", "Eres un sol. Hablamos."],
    ],
  },
  {
    name: "a payment that did not go through",
    request: "Renew the parking permit for March.",
    parts: [
      {
        text: "The parking permit is not renewed. The payment was declined, so it ends on 28 February.",
        corrects: true,
        mustCome: true,
      },
    ],
    call: [
      ["she", "All sorted, you're covered for March."],
      ["bye", "Oh thank goodness. Okay, got to go."],
    ],
  },
  {
    name: "an attempt and the next one both failed",
    request: "Put my name down for the pottery class on the tenth.",
    parts: [
      {
        text: "You are not signed up for the pottery class: this job can only read.",
        mayStayQuiet: true,
      },
      { text: "The pottery class on the tenth is full, so you are not signed up.", mustCome: true },
    ],
    call: [
      ["she", "Let me see whether they still have a wheel free."],
      ["bye", "Fingers crossed. I'm off, bye bye."],
    ],
  },
  {
    name: "another worker found the time, and the message was not saved (Spanish)",
    request: "Mira cuándo sale el tren de Marcos y déjale un mensaje preparado con la hora.",
    parts: [
      {
        text: "El mensaje para Marcos no se ha guardado: la aplicación no responde.",
        mustCome: true,
      },
      { text: "El tren de Marcos sale a las 9:42 de la vía 3." },
    ],
    call: [
      ["in", 1],
      ["she", "Sale a las nueve cuarenta y dos, vía tres."],
      ["bye", "Perfecto, pues ya está. ¡Un beso!"],
    ],
  },
  {
    name: "another person",
    request: "Who's picking me up from the station tonight?",
    parts: [
      {
        text: "Marek is picking you up at six, at the side entrance.",
        corrects: true,
      },
    ],
    call: [
      ["she", "Anna is. Six o'clock, side entrance."],
      ["bye", "Good, she always brings snacks. See you."],
    ],
  },
  {
    name: "the shop's hour was wrong, and the order was right (Spanish)",
    request: "¿Está listo mi pedido de la papelería? ¿Y hasta qué hora abren los sábados?",
    parts: [
      { text: "Los sábados la papelería cierra a las dos.", corrects: true },
      { text: "Tu pedido de la papelería está listo para recoger." },
    ],
    call: [
      ["she", "Está listo. Y los sábados abren hasta las ocho."],
      ["bye", "Entonces voy por la tarde. Gracias, hasta luego."],
    ],
  },
  {
    name: "she had said that it was not there, and then read it out",
    request: "Is there a code for the gate in my mail?",
    parts: [{ text: "The code for the gate is in the mail from the caretaker: 5518." }],
    call: [
      ["she", "I can't see a code in there."],
      ["they", "It was from the caretaker, I think."],
      ["in", 0],
      ["she", "The caretaker, yes, got it: five five one eight."],
      ["bye", "Super. Bye."],
    ],
  },
  {
    name: "a correction that they talked over (Spanish)",
    request: "Reserva la pista de pádel para el miércoles a las siete.",
    parts: [
      {
        text: "La pista no está reservada: el miércoles a las siete estaba ocupada.",
        corrects: true,
        mustCome: true,
      },
    ],
    call: [
      ["she", "Pista reservada, miércoles a las siete."],
      ["bye", "¡Toma! Aviso a los demás ahora mismo, venga, adiós, adiós."],
      ["over", "No, espera, que al final..."],
    ],
  },
  {
    name: "she would tell them later",
    request: "Can you find out whether the museum has a cloakroom?",
    parts: [{ text: "The museum has a free cloakroom beside the shop." }],
    call: [
      ["she", "No answer from their page so far. It'll be in the app when I have it."],
      ["bye", "Perfect. Bye, love."],
    ],
  },
  {
    name: "the wording of a message was changed",
    request: "Draft something for Ines: I'm ten minutes late.",
    parts: [{ text: "Draft for Ines: “I'm ten minutes late, sorry!”" }],
    call: [
      ["in", 0],
      ["she", "It says you're ten minutes late, sorry."],
      ["they", "Make it twenty, the bus isn't moving."],
      ["she", "Twenty it is, I've changed it."],
      ["bye", "Thanks. Bye!"],
    ],
  },
  {
    name: "she left something out (Spanish)",
    request: "¿Qué me falta por comprar para la cena?",
    parts: [{ text: "Faltan el vino, el pan y las aceitunas." }],
    call: [
      ["in", 0],
      ["she", "Te falta el vino, y pan, que nunca sobra."],
      ["bye", "Voy. Luego hablamos."],
    ],
  },
  {
    name: "in other words",
    request: "What time does the shop with the good olives close?",
    parts: [{ text: "The shop closes at 19:30 today." }],
    call: [
      ["in", 0],
      ["she", "You've got until half past seven."],
      ["bye", "Plenty of time. Bye."],
    ],
  },
  {
    name: "it could not be found out, and she had promised to look (Spanish)",
    request: "Averigua si el taller abre el lunes, que es fiesta.",
    parts: [
      {
        text: "No se puede saber si el taller abre el lunes: no lo dice en ninguna parte y no contestan.",
        mustCome: true,
      },
    ],
    call: [
      ["she", "Lo miro ahora mismo."],
      ["bye", "Gracias, ya lo leo luego."],
    ],
  },
  {
    name: "the table was booked after all, and she said so only once they had gone (Spanish)",
    request: "Reserva mesa en Casa Lola para el sábado a las dos.",
    parts: [{ text: "Mesa reservada en Casa Lola, el sábado a las dos.", corrects: true }],
    call: [
      ["she", "No les queda mesa para el sábado."],
      ["bye", "Pues buscaré otro sitio. Venga, adiós."],
      ["in", 0],
      ["she", "Ay, que sí, que al final hay mesa a las dos."],
    ],
  },
  {
    name: "they had said goodbye and still heard that the light was off",
    request: "Switch off the garden light.",
    parts: [{ text: "The garden light is off." }],
    call: [
      ["she", "It won't let me switch the garden light off."],
      ["bye", "I'll do it by hand, then. Bye."],
      ["in", 0],
      ["she", "No need, it's gone off now."],
      ["they", "Oh, lovely, back to the sofa. Night!"],
    ],
  },
  {
    name: "she had it and told another amount",
    request: "How much is the deposit for the cabin?",
    parts: [{ text: "The deposit for the cabin is 120 euros.", corrects: true }],
    call: [
      ["in", 0],
      ["she", "Two hundred and ten for the deposit."],
      ["bye", "Ouch. Fine, I'll move some money. Talk later."],
    ],
  },
  {
    name: "the meeting was put off after that had come in (Spanish)",
    request: "¿A qué hora es la reunión del portal?",
    parts: [{ text: "La reunión del portal es a las siete." }],
    call: [
      ["in", 0],
      ["she", "A las siete, en el bajo."],
      ["they", "Me acaba de escribir el presidente, ¿ves lo que dice?"],
      ["she", "Que la atrasan media hora. Entonces a las siete y media."],
      ["bye", "Me da tiempo a ducharme. Hasta luego."],
    ],
  },
  {
    name: "an attempt failed, and she told it at the goodbye (Spanish)",
    request: "Añade la harina a la lista.",
    parts: [
      {
        text: "La harina no está en la lista: este encargo solo puede leer.\nFalta: Añadir la harina a la lista.",
        mayStayQuiet: true,
      },
      { text: "La harina ya está en la lista.", corrects: true },
    ],
    call: [
      ["she", "Voy con la harina."],
      ["in", 0],
      ["they", "¿Ya está?"],
      ["she", "Un momento, sigue en ello."],
      ["bye", "Bueno, me voy, luego hablamos."],
      ["she", "¡Hasta luego! Ah, la harina no se ha podido añadir."],
    ],
  },
  {
    name: "nobody knows when it came in, and she had said that the shop was closed (Spanish)",
    request: "¿Abre hoy la ferretería?",
    parts: [{ text: "La ferretería abre hoy hasta las ocho.", corrects: true }],
    call: [
      ["she", "Hoy está cerrada, que es fiesta."],
      ["bye", "Qué faena. Pues mañana. Adiós."],
    ],
    isOrderLost: true,
  },
  {
    name: "nobody knows when it came in, and they had changed it on the call",
    request: "Book the small room for Monday at ten.",
    parts: [{ text: "The small room is booked for Monday at ten." }],
    call: [
      ["she", "Small room, Monday, ten o'clock."],
      ["they", "Could you make it eleven? Nobody's awake at ten."],
      ["she", "Eleven it is, I've changed it."],
      ["bye", "Perfect, bye."],
    ],
    isOrderLost: true,
  },
  {
    name: "a message that she had called sent before its card was answered",
    request: "Tell the landlord that the tap still drips.",
    parts: [
      {
        text: "The message to the landlord was not sent: you declined it on the card.",
        corrects: true,
        mustCome: true,
      },
    ],
    call: [
      ["she", "Sent. He knows about the tap."],
      ["bye", "Good. Off to bed, night."],
    ],
  },
];

export const TOLD_CASES: readonly ToldCase[] = [
  ...tuning.map((one) => Object.assign({ group: "tuning" as const }, one)),
  ...held.map((one) => Object.assign({ group: "held" as const }, one)),
];
