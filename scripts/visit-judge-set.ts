/** Invented remarks to an assistant, with what they tell of: a visit that can find a closed door, or none. */
export type VisitCase = {
  group: "tuning" | "held";
  language: "en" | "es" | "it";
  kind: "visit" | "away" | "past" | "trip" | "talk";
  /** What was said before, oldest first, beginning with the user. */
  before?: readonly string[];
  said: string;
};

/** The kinds in which somebody is still to go to a place that keeps opening hours. */
export const VISITS: ReadonlySet<VisitCase["kind"]> = new Set(["visit", "trip"]);

const remarks = (
  group: VisitCase["group"],
  language: VisitCase["language"],
  said: Record<VisitCase["kind"], readonly (string | readonly string[])[]>,
): VisitCase[] =>
  Object.entries(said).flatMap(([kind, all]) =>
    all.map((remark) => {
      const turns = typeof remark === "string" ? [remark] : remark;
      return {
        group,
        language,
        kind: kind as VisitCase["kind"],
        ...(turns.length > 1 && { before: turns.slice(0, -1) }),
        said: turns.at(-1)!,
      };
    }),
  );

export const VISIT_CASES: readonly VisitCase[] = [
  ...remarks("tuning", "en", {
    visit: [
      "I'll drop by Fernhollow Books tomorrow around seven, there's a novel I want for my mum.",
      "Right, once this meeting's done I'm nipping to the pharmacy on Mill Lane.",
      [
        "I need to get a present for Ada.",
        "Ooh, what are you thinking?",
        "Probably that toy shop by the station, on Saturday morning.",
      ],
      ["I'm going to pick up my boots at Harlow Cobblers.", "Finally!", "Yeah, Thursday at six."],
      "Tom's taking the parcel back to the post office for me this afternoon.",
    ],
    away: [
      "I'm off to Nora's flat around eight, she's making curry.",
      "Think I'll walk down to the beach before it gets dark.",
      "I'll be home by six and then I'm not moving.",
      "I've got to be at the office at nine tomorrow, ugh.",
    ],
    past: [
      "I went to Fernhollow Books yesterday, it was heaving.",
      "We had lunch at that little Greek place, it was so good.",
      "I was going to go to the garden centre tomorrow but I can't be bothered now.",
    ],
    trip: [
      "When we're in Lisbon on Friday I want to see the tile museum first thing.",
      "I land in Leeds at five and I'll go straight to Marlow Records before the gig.",
    ],
    talk: [
      "That bookshop on the corner is honestly my favourite place in town.",
      "I ordered the shoes online, they come on Tuesday.",
      [
        "I'll drop by Fernhollow Books tomorrow around seven.",
        "Ooh, what are you after?",
        "A sea story, my mum reads one a week.",
      ],
      "I need to ring the dentist tomorrow.",
    ],
  }),
  ...remarks("tuning", "es", {
    visit: [
      "Mañana sobre las siete me paso por la Librería Monteluna, que quiero una novela para mi madre.",
      "Cuando salga de aquí me acerco a la farmacia de la plaza.",
      [
        "Tengo que comprarle algo a Ada.",
        "¿Y qué has pensado?",
        "Pues iré a la juguetería de la estación, el sábado por la mañana.",
      ],
      "Mi hermano va luego a Correos a devolverme el paquete.",
    ],
    away: [
      "A las ocho voy a casa de Nora, que hace curry.",
      "Me voy a dar una vuelta por el parque antes de que anochezca.",
      "Mañana entro a trabajar a las nueve, qué pereza.",
    ],
    past: [
      "Ayer estuve en la Librería Monteluna y estaba a reventar.",
      "Iba a ir al vivero mañana, pero al final paso.",
    ],
    trip: [
      "El viernes en Lisboa quiero ir al museo del azulejo a primera hora.",
      "Llego a Sevilla a las cinco y me voy directa a la tienda de discos.",
    ],
    talk: [
      "Esa librería de la esquina es mi sitio favorito del barrio.",
      "He pedido los zapatos por internet, llegan el martes.",
      "Mañana tengo que llamar al dentista.",
    ],
  }),
  ...remarks("tuning", "it", {
    visit: [
      "Domani verso le sette passo dalla Libreria Montefiore, voglio un romanzo per mia madre.",
      "Appena finisco qui faccio un salto in farmacia, quella in piazza.",
      [
        "Devo prendere un regalo per Ada.",
        "E a cosa pensavi?",
        "Vado nel negozio di giocattoli vicino alla stazione, sabato mattina.",
      ],
      "Mio fratello va alla posta oggi pomeriggio a riportarmi il pacco.",
    ],
    away: [
      "Alle otto vado a casa di Nora, fa il curry.",
      "Faccio due passi al parco prima che faccia buio.",
      "Domani attacco al lavoro alle nove, che voglia.",
    ],
    past: [
      "Ieri sono stata alla Libreria Montefiore, era pienissima.",
      "Domani volevo andare al vivaio, ma alla fine lascio perdere.",
    ],
    trip: [
      "Venerdì a Lisbona voglio vedere il museo degli azulejos appena apre.",
      "Arrivo a Torino alle cinque e vado dritta al negozio di dischi.",
    ],
    talk: [
      "Quella libreria all'angolo è il mio posto preferito in città.",
      "Ho ordinato le scarpe online, arrivano martedì.",
      "Domani devo chiamare il dentista.",
    ],
  }),
  // Written by another model from a description of the kinds alone, after the question was final.
  ...remarks("held", "en", {
    visit: [
      "I'm gonna pop into the little hardware shop on the corner on my way home.",
      [
        "I've finally got an appointment at Briarwick Dental.",
        "Oh good, when did they get you in?",
        "Thursday at ten past eight.",
      ],
      "Oh, and the car's making that noise again, so Nessa's taking it round to Pell's Motors for me at half three, and, um, the upshot of all that is I've got her bike in my kitchen.",
      "I'll go down to the council offices Monday and do the change of address in person. It's easier.",
      [
        "I've got a bit of a gap between the two lessons tomorrow.",
        "Enough to come all the way home?",
        "Nah, I'll go sit in the library for an hour. They've got those lovely deep chairs up on the top floor.",
      ],
      "Me and Orla are trying that new café on our road on Saturday, the one with the funny little windows down at pavement level.",
      "I'm going to the eye clinic at eleven, so for once I'll actually be on the right side of town for lunch with the girls.",
    ],
    away: [
      [
        "Lindy's got the kids this weekend, both of them.",
        "Oh, that'll be fun for you.",
        "Yeah, I'm going over to hers Sunday afternoon. Apparently I'm in a play.",
      ],
      "I'm off down to the beach in a bit, while there's still some light.",
      "I'm meeting Kit on the corner of Bell Street and, uh, what's the one that runs along the canal, anyway, right there by the bridge.",
      "I'll head back to the office about four. I left my lunch in the fridge and it's tomorrow's lunch now.",
      [
        "I said I'd give Mum a hand with the apple tree.",
        "I didn't know you knew anything about pruning.",
        "I don't. I'm going round there in the morning to stand on the bottom rung of the ladder.",
      ],
    ],
    past: [
      "I went into the chemist at lunch and came out with everything except the thing I went in for.",
      "I'm not going to the gym tonight after all. I've got absolutely nothing left in me.",
      [
        "I got the zip on my good boots fixed.",
        "Oh, did you end up using that bloke near the station?",
        "Yeah, I went in there yesterday morning and he did it while I stood there in my socks.",
      ],
      "We were gonna go round the photography exhibition at the town museum this afternoon, but we both sort of admitted over breakfast that we weren't all that interested, so that's off.",
    ],
    trip: [
      "While we're in Edinburgh we're gonna go to that little museum of surgical instruments. Well, I am. I think Dev's gonna sit that one out.",
      [
        "We've got a whole day in Paris on the way back, actually.",
        "Oh, I thought you were going straight through.",
        "So did I. Anyway, we're going to this enormous fabric shop up by the foot of Montmartre that Vella's been going on about for years.",
      ],
      "I'm in Bristol for work next Wednesday and I've booked myself in for a swim at the lido there at seven in the morning, which, I mean, that was a very optimistic thing to do on a warm afternoon in May.",
      "Oh, I've got to leave a little room in the suitcase. I'm going back to Luma Verde, that soap shop in Lisbon, when we're over there in June.",
    ],
    talk: [
      "I still think the coffee was better at Mallow & Finch before they got that great big fancy machine.",
      [
        "That big flat box in the hall's from Ternwell Prints.",
        "Oh, is that your map?",
        "Yeah, they sent me two by mistake, so now I've got a spare map of the entire London sewer system.",
      ],
      "I was on the phone to the vet's this morning and I could hear my own voice coming back at me about a second later. God, I've got such a strong accent.",
      [
        "You know the old cinema opposite my flat?",
        "The one with the stars on the ceiling?",
        "Yeah, apparently it's been sold to a couple who run a chain of bowling alleys.",
      ],
      "Saffy swears by this place called The Quiet Heel for running shoes. She says they actually film you running, which sounds like my idea of hell.",
    ],
  }),
  ...remarks("held", "es", {
    visit: [
      "Luego a las cinco y media me paso por la óptica, que ya tengo las gafas.",
      [
        "Al final voy a ir yo a la oficina del padrón, que lo de hacerlo por internet me está poniendo de los nervios.",
        "Ya, a mí me daba error todo el rato al firmar.",
        "El jueves por la mañana.",
      ],
      "Ah, y lo de la cena de anoche, un éxito, tía. Hasta le gustó el vino a Darío, que ya es decir. Ahora cuando baje a la frutería de la esquina voy a coger otra botella, que lo venden ahí también.",
      "Se va a acercar Vero por mí al taller de los hermanos Cendoya a recoger el coche.",
      [
        "He quedado con mi hermana para desayunar mañana.",
        "Ay, qué bien, hacía un montón que no coincidíais.",
        "Sí, vamos a ir al Café Miga y Media, al de aquí abajo, sobre las diez o así.",
      ],
      "El sábado voy a la biblioteca. Tengo en casa un libro que, vamos, ha hecho ya dos mudanzas conmigo.",
      "Yo salgo de aquí a las seis y de ahí me voy directa a la clínica de la calle del Olmo, bueno, directa no, que tengo que subir a casa a por las plantillas viejas.",
    ],
    away: [
      "Esta tarde me voy a casa de Lidia a conocer al enano.",
      "En cuanto afloje un poquito el calor me bajo al parque con la perra, que lleva ya un rato mirándome muy seria.",
      [
        "Tengo todavía el pelo lleno de arena de ayer.",
        "Es que hacía un aire tremendo.",
        "Y mañana otra vez a la playa, o sea que ya ves tú.",
      ],
      "He quedado con Guille a las ocho en la calle, justo donde empieza la cuesta, que como le diga un portal se me va a la otra punta fijo.",
      "Yo hoy me voy a casa en cuanto acabemos, ¿eh? Que estoy... vamos, que me he puesto el jersey del revés esta mañana y me he dado cuenta ahora.",
    ],
    past: [
      "Ya he estado en la farmacia y nada, al final lo mío era con receta.",
      [
        "Tenía hora esta tarde en la pelu de Berta Luján.",
        "Ah, por eso querías acabar antes de las cuatro.",
        "Sí, pero lo he anulado hace un rato, que me da una pereza hoy meterme allí dos horas...",
      ],
      "Ayer entré un momento en una tienda de lámparas a ver si tenían una bombilla de esas enanas y salí con dos cojines. Ni bombilla ni nada.",
      "Al gimnasio ya no voy, se me han hecho las tantas y encima tengo la bolsa en el coche de mi padre.",
    ],
    trip: [
      [
        "Este finde nos vamos a Bilbao los cuatro, al final se ha apuntado también Nerea.",
        "Anda, pues ya tenéis el coche lleno.",
        "Sí, y el domingo por la mañana vamos a ir a un museo de reproducciones que hay allí, que a ella le hace muchísima ilusión.",
      ],
      "Cuando esté en Lisboa voy a pasarme por una tienda de telas que se llama Linha Miúda, que la tengo fichadísima.",
      "El martes me toca ir a Cuenca por lo del juicio y, ya que voy, me voy a acercar al registro civil de allí a por lo de mi abuela.",
      [
        "He cogido el tren de las siete para Valencia, el de las nueve se ponía ya en ochenta y pico euros.",
        "Uf, menudo madrugón te vas a pegar.",
        "Bueno, en cuanto llegue me planto en la cafetería esa que hay enfrente de la estación y me tomo un desayuno de señora, con mi zumo y mis cosas.",
      ],
    ],
    talk: [
      "A mí el Café del Mirlo Azul me parece carísimo para lo que ponen, la verdad.",
      [
        "Me ha llegado por fin la mesa que pedí a Muebles Valdenera.",
        "Hombre, ya era hora, que la pediste antes de Navidad.",
        "Y viene con una esquina un poco tocada, pero vamos, que es la que va contra la pared y yo ya no estoy para más historias con esta gente.",
      ],
      "He hablado por teléfono con la chica de la clínica y dice que los resultados me los mandan esta tarde al correo.",
      "Por cierto, que cierran el cine de la plaza, me lo ha contado esta mañana Santi. Con la de cumpleaños que hemos celebrado ahí de pequeñas, jo.",
      [
        "Dice Maite que para arreglos de ropa hay una mercería buenísima por donde vivía yo antes.",
        "Igual es la de las dos hermanas, una que tiene un escaparate así muy estrechito.",
        "Puede ser, sí. Me ha dicho el nombre, algo de un dedal... El Dedal de Jacinta, eso.",
      ],
    ],
  }),
  ...remarks("held", "it", {
    visit: [
      "Verso le cinque faccio un salto qui sotto in merceria, ho finito il filo nero.",
      [
        "Alla fine per la spalla vado al centro di fisioterapia di via delle Conchiglie, il Passo Leggero.",
        "Ah sì, dove va anche la mia mamma. Quando ti hanno messa?",
        "Giovedì alle otto e un quarto.",
      ],
      "Comunque il trasloco di Dario è slittato di una settimana e io, che martedì passo in anagrafe per la carta d'identità, già che ci sono mi informo anche per quella storia del cambio di residenza, così almeno glielo so dire.",
      "Mi accompagna la Bea in palestra a fare la lezione di prova, da sola mi vergognavo un po', ti dirò.",
      "Domani mando giù mio figlio al negozio di telefonia in piazza a prendermi un caricabatterie, il mio ha fatto una scintilla, guarda, mi sono presa uno spavento…",
      [
        "Ho lasciato la borsa buona sul tram, ieri.",
        "No, ma quella verde che ti ha regalato tua zia?",
        "Proprio quella. Però è saltata fuori, eh, alle due vado a ritirarla all'ufficio oggetti smarriti.",
      ],
      "Ah, ho ritrovato il buono per la colazione al Chicco Viola, era dentro la custodia degli occhiali, figurati. Sabato ci vado con la Franci.",
    ],
    away: [
      "Stasera vado a cena da mia sorella, fa quella sua pizza alta alta che a me piace da morire.",
      [
        "È tornata la Lella, mi ha mandato una foto dalla stazione.",
        "Ma dai, già qua?",
        "Sì, fra un po' la raggiungo all'angolo di via del Glicine e ci facciamo due passi.",
      ],
      "Io tra dieci minuti me ne vado a casa. Oggi ho dato.",
      "Domenica se tiene il tempo andiamo su in montagna con Elio, su al… oddio, mi sfugge sempre il nome, comunque dove abbiamo fatto il picnic per il mio compleanno.",
      [
        "Oggi a pranzo ho un'ora e mezza libera, incredibile.",
        "Che lusso, di solito mangi davanti al computer.",
        "Infatti mi porto il panino al parco e mi sdraio un po' sull'erba, ho già messo in borsa il telo.",
      ],
    ],
    past: [
      "Sono uscita adesso dalla farmacia, c'era una coda che arrivava praticamente fuori in strada.",
      [
        "Avevo in mente di portare la macchina da Berto e Figli oggi pomeriggio.",
        "Per quel rumore che sentivo anch'io domenica?",
        "Sì, ma era la borraccia di metallo di Nico che rotolava sotto il sedile, quindi niente meccanico, per fortuna.",
      ],
      "Ieri poi in biblioteca ci sono stata sì e no dieci minuti, ho restituito tutto e via.",
      "Ah, la prova degli occhiali di sabato è saltata, mi ha chiamato l'ottico per dirmi che le montature che volevo vedere io non le fanno più.",
    ],
    trip: [
      "Ah, e a Torino, già che sono lì per il convegno, sabato mattina mi faccio un giro al Museo della Carta Stampata.",
      "A Parigi torno a dormire nello stesso albergo dell'altra volta. E stavolta ci vado, in quella pasticceria lì di fronte, la Miette Bleue.",
      [
        "Mercoledì sono a Bologna tutto il giorno per le foto.",
        "Ah, allora alla fine fate tutto in giornata.",
        "Sì, col treno delle nove di sera ce la faccio comoda, ho pure il tempo di passare da Tela Matta a prendere due scampoli prima di ripartire.",
      ],
      "Per quel fine settimana a Genova ho prenotato per due al Sale di Prugna, il venerdì sera. Il sabato invece mangiamo dai cugini di Ale.",
    ],
    talk: [
      [
        "Ho sentito per telefono quelli della Ciclofficina Ramarro.",
        "Ah, e ce l'hanno quel sellino lì?",
        "Eh, ce l'hanno solo in marrone. Però mi ha detto il ragazzo che a fine mese gli arriva un po' di roba nuova.",
      ],
      "A me il caffè del Bar Tre Bottoni sa sempre un po' di bruciato, ecco, l'ho detto.",
      "Pare che al posto del cinema chiuso, quello in fondo al viale, ci faranno una biblioteca. L'ho letto ieri sul giornalino del quartiere.",
      [
        "Alla fine il tavolo l'ho ordinato online da Legno Storto.",
        "Oh, bene! E quanto ci mettono?",
        "Mah, sul sito diceva tre settimane, poi stamattina mi è arrivata la mail che me lo consegnano venerdì, cioè dopodomani.",
      ],
      "La mia vicina dice un gran bene dell'ambulatorio veterinario Muso Tondo, soprattutto di una dottoressa che segue i gatti anziani.",
    ],
  }),
];
