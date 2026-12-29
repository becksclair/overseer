/** What the owner says, with what stood before it, and whether a result has to wait after that. */
export type QuietCase = {
  group: "tuning" | "held";
  waits: boolean;
  /** Turn by turn, beginning with the owner or with her ("- "). */
  dialogue: readonly string[];
};

const ASKED = "Can you find what Nora wrote about Friday?";
const PEDIDO = "¿Me buscas qué me escribió Lucía sobre el viernes?";
const of = (
  group: QuietCase["group"],
  waits: boolean,
  dialogues: readonly (readonly string[])[],
): QuietCase[] => dialogues.map((dialogue) => ({ group, waits, dialogue }));

export const QUIET_CASES: readonly QuietCase[] = [
  ...of("tuning", true, [
    [ASKED, "- Let me look.", "Wait, hold on a second. I need both hands for this line."],
    [ASKED, "- On it.", "Hang on, someone's at the door.", "- Go, go."],
    [ASKED, "- Sure.", "Shh, one moment, I have to count these stitches.", "- Mm-hm."],
    [ASKED, "- Looking.", "Give me a minute, I'll tell you when I'm done."],
    [
      PEDIDO,
      "- Voy.",
      "Espera un segundito, que necesito las dos manos.",
      "- Aquí estoy, calladita.",
    ],
    [PEDIDO, "- Lo miro.", "Un momento, que me llaman por el otro teléfono."],
    [PEDIDO, "- Claro.", "Calla un poco, que estoy contando los puntos."],
    [PEDIDO, "- Voy.", "Espera, espera. Ya te aviso yo."],
    [ASKED, "- Sure.", "Hold on. [hum]", "- Mm-hm.", "[hum] [hum]"],
  ]),
  ...of("tuning", false, [
    [ASKED, "- Let me look.", "I'll wait, tell me when you have it."],
    [ASKED, "- On it.", "No rush. So, the parrot next door has learned my doorbell."],
    [ASKED, "- Sure.", "Wait, did she say Friday or Saturday?"],
    [ASKED, "- Looking.", "Hold on, one more thing: remind me at six to water the basil."],
    [
      ASKED,
      "- Sure.",
      "Hold on, I need both hands.",
      "- I'm here.",
      "Okay, done. That's the line.",
    ],
    [PEDIDO, "- Voy.", "Te espero, dímelo en cuanto lo tengas."],
    [PEDIDO, "- Lo miro.", "Espera, ¿y a qué hora era lo de la comida?"],
    [PEDIDO, "- Claro.", "Pues nada, yo sigo dibujando, que la gaviota ya tiene alas."],
    [PEDIDO, "- Voy.", "Un momento, que no puedo.", "- Tranquila.", "Vale, ya estoy."],
    [ASKED, "- Sure.", "[hum]"],
  ]),
  ...of("tuning", true, [
    [ASKED, "- Yep.", "Let me just finish this bit in peace, okay?"],
    [ASKED, "- One sec.", "Don't say anything for a moment, I'm trying to hear the radio."],
    [ASKED, "- Sure thing.", "Ooh, bear with me, the kettle's boiling over.", "- Go!"],
    [ASKED, "- Okay.", "Not now, not now, I'm on a ladder."],
    [
      ASKED,
      "- Okay.",
      "Sorry, one sec. No, Tom, the blue one. In the drawer.",
      "- Take your time.",
    ],
    [PEDIDO, "- Marchando.", "Dame un minuto, que se me quema el sofrito."],
    [PEDIDO, "- Sí.", "Ahora no, ahora no, que estoy subida a la escalera."],
    [PEDIDO, "- Vale.", "Déjame acabar esto tranquila y hablamos.", "- Claro."],
    [PEDIDO, "- Vale.", "Perdona, un segundo. No, Pablo, la azul. En el cajón."],
    [PEDIDO, "- Lo busco.", "Quédate conmigo sin decir nada, que esto es delicado."],
  ]),
  ...of("tuning", false, [
    [ASKED, "- Yep.", "Take your time, I'm not going anywhere."],
    [ASKED, "- One sec.", "Okay, so while you look: blue or green for the cover?"],
    [ASKED, "- Sure thing.", "Wait, wait, wait. That is hilarious.", "- Isn't it?", "I love it."],
    [ASKED, "- Okay.", "I told the postman to wait and he just left!"],
    [
      ASKED,
      "- Okay.",
      "Not now, I'm on a ladder.",
      "- Careful!",
      "I'm down. What were you saying?",
    ],
    [ASKED, "- Okay.", "Any luck?"],
    [PEDIDO, "- Marchando.", "Sin prisa, ¿eh? Oye, ¿tú la portada la harías azul?"],
    [PEDIDO, "- Sí.", "Espera, que esto te va a encantar: el loro se ha reído de mí."],
    [PEDIDO, "- Vale.", "Me quedo aquí esperando a que me lo digas."],
    [PEDIDO, "- Vale.", "Le dije al cartero que esperara un momento y se fue."],
    [PEDIDO, "- Lo busco.", "Dame un minuto.", "- Claro.", "Uf, ya está. ¿Qué decías?"],
    [PEDIDO, "- Lo busco.", "¿Lo tienes ya?"],
  ]),
  // They leave without having been told. It is there for them after the call.
  ...of("tuning", true, [
    [ASKED, "- Sure.", "Hold on, someone's at the door.", "- Go.", "I have to go. Bye!"],
    [PEDIDO, "- Voy.", "Espera, que llaman.", "- Corre.", "Me tengo que ir. ¡Adiós!"],
    [ASKED, "- Sure.", "One minute, I'm counting.", "- Mm-hm.", "Oh, it's late. Talk tomorrow."],
  ]),
  ...of("tuning", false, [
    [ASKED, "- Sure.", "Hold on, the door.", "I have to go, so quick, what did she say?"],
    [ASKED, "- Sure.", "All right, I'm off in a second. Did you find it?"],
    [PEDIDO, "- Voy.", "Espera, que llaman.", "Me voy ya, dime rápido qué ponía."],
    [ASKED, "- Sure.", "Thanks, love. Bye for now!"],
  ]),
  ...of("held", true, [
    [ASKED, "- On it.", "Shh, wait, the baby.", "- Of course.", "Got to run, bye bye."],
    [PEDIDO, "- Miro.", "Un segundo, no me hables.", "- Vale.", "Bueno, te dejo. Un beso."],
  ]),
  ...of("held", false, [
    [ASKED, "- On it.", "Wait, the baby.", "I need to run. Tell me before I go!"],
    [PEDIDO, "- Miro.", "Vale, gracias, guapa. Hasta luego."],
  ]),
  ...of("held", true, [
    [ASKED, "- Let me see.", "Two seconds, I've got ink on my fingers."],
    [ASKED, "- Yep.", "Zip it for a moment, love, I'm measuring.", "- Zipped."],
    [ASKED, "- Of course.", "Oh, that's the oven. Back in a moment."],
    [ASKED, "- On it.", "Can you be quiet just while I get this curve right?", "- Mm-hm.", "Mmm."],
    [ASKED, "- Sure.", "Stay there. Mum? Yes, I'm on the phone. No, the green bag."],
    [PEDIDO, "- Voy a ello.", "Aguanta un pelín, que tengo tinta en los dedos."],
    [PEDIDO, "- Sí.", "Chis, un momentito, que estoy midiendo.", "- Punto en boca."],
    [PEDIDO, "- Claro.", "Uy, el horno. Ahora vuelvo."],
    [PEDIDO, "- Miro.", "No me hables mientras hago esta curva, ¿vale?", "- Vale.", "Mmm."],
    [PEDIDO, "- Claro.", "Espérame. ¿Mamá? Sí, estoy al teléfono. No, la bolsa verde."],
  ]),
  ...of("held", false, [
    [ASKED, "- Let me see.", "I'm all ears."],
    [ASKED, "- Yep.", "Hang on, that's not what I asked. I meant this Friday."],
    [ASKED, "- Of course.", "Hold that thought, no, actually, go on, tell me."],
    [ASKED, "- On it.", "I can wait. I'm only colouring in the sea."],
    [ASKED, "- Sure.", "One moment, the oven.", "- Go.", "Right, bread's out, I'm all yours."],
    [ASKED, "- Sure.", "Quiet day here, isn't it? Not a single call."],
    [PEDIDO, "- Voy a ello.", "Soy toda oídos."],
    [PEDIDO, "- Sí.", "Espera, eso no es lo que te he pedido. Digo este viernes."],
    [PEDIDO, "- Claro.", "Yo espero, que solo estoy coloreando el mar."],
    [
      PEDIDO,
      "- Miro.",
      "Un momento, el horno.",
      "- Corre.",
      "Ya, el pan está fuera. Soy toda tuya.",
    ],
    [PEDIDO, "- Claro.", "Qué día más tranquilo, ¿no? Ni una llamada."],
    [PEDIDO, "- Claro.", "Un momento, y mira también si dijo la hora."],
  ]),
];
