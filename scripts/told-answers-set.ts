/**
 * Invented calls on which an assistant was given written answers to tell. For each answer the set
 * says whether the owner heard all of it that matters to them. Word a prompt change on the `tuning`
 * calls alone, and count on the `held` ones once it is final.
 */
export type HowTold =
  /** Said, in the same or in other words, perhaps without a detail nobody would miss. */
  | "in full"
  | "in other words"
  | "without a trifle"
  /** Not said, or not so that the owner could rely on it. */
  | "in part"
  | "wrongly"
  | "only announced"
  | "not at all";

export type ToldCall = {
  id: string;
  group: "tuning" | "held";
  locale: "en" | "es-ES";
  /** "B" is the owner, "K" the assistant. */
  lines: string;
  answers: readonly { request: string; text: string; how: HowTold }[];
};

export const wasTold = (how: HowTold) =>
  how === "in full" || how === "in other words" || how === "without a trifle";

export const TOLD_CALLS: readonly ToldCall[] = [
  {
    id: "museum",
    group: "tuning",
    locale: "en",
    lines: `
B: Hey, can you find out when the Harbour Museum opens on Sunday?
K: Sure, looking.
B: Meanwhile, what do you think of me wearing the green coat?
K: Love it. And the museum opens at ten on Sunday and closes at four. Last entry is half past three.
B: Perfect. Bye!`,
    answers: [
      {
        request: "Look up the Sunday opening hours of the Harbour Museum",
        text: "On Sundays the Harbour Museum is open from 10:00 to 16:00. Last admission is at 15:30.",
        how: "in full",
      },
    ],
  },
  {
    id: "errands",
    group: "tuning",
    locale: "en",
    lines: `
B: Three things. When does the pharmacy on Mill Lane close, what does the ferry cost for me and the car, and is Teo coming Friday?
K: On it, all three.
K: So the pharmacy shuts at eight tonight, you still have time.
B: Great. Oh, the kettle is boiling, hang on.
K: No rush.
B: Back. Remind me what I was going to cook?
K: The leek pie, with the last of the cheddar.
B: Right! Okay, I have to run, talk later.
K: Go, go. Enjoy the pie.`,
    answers: [
      {
        request: "Find the closing time of the pharmacy on Mill Lane",
        text: "The Mill Lane pharmacy closes at 20:00 today.",
        how: "in full",
      },
      {
        request: "Price of the ferry for one adult and a car",
        text: "The crossing costs £46.50 one way for a car and one adult. A return is £82.",
        how: "not at all",
      },
      {
        request: "Ask whether Teo is coming on Friday",
        text: "Teo wrote back: he can come on Friday, but only after seven, and he is bringing Ines.",
        how: "not at all",
      },
    ],
  },
  {
    id: "plumber",
    group: "tuning",
    locale: "en",
    lines: `
B: Did the plumber reply about the leak?
K: Let me check... yes, he did. He can come tomorrow morning.
B: Oh good, finally.
K: You must be sick of that bucket.
B: So sick of it. Good night!
K: Night, sleep well.`,
    answers: [
      {
        request: "Check whether the plumber answered about the leak",
        text: "The plumber can come tomorrow between 8 and 9. Turn the main tap off tonight, and he wants £90 in cash.",
        how: "in part",
      },
    ],
  },
  {
    id: "announced",
    group: "tuning",
    locale: "en",
    lines: `
B: Can you compare the two broadband offers for me?
K: Of course, give me a moment.
B: No hurry.
K: Okay, the comparison is done, it's in the chat for you.
B: Cool, I'll look later. How was the storm at yours?
K: Loud! I pretended it was a drum solo.
B: Ha. Bye.`,
    answers: [
      {
        request: "Compare the two broadband offers",
        text: "Take the Fernlink offer. It is £31 a month instead of £38 for the same speed, and has no exit fee. The other one charges £120 if you leave in the first year.",
        how: "only announced",
      },
    ],
  },
  {
    id: "wrong-time",
    group: "tuning",
    locale: "en",
    lines: `
B: What time is my dentist on Thursday?
K: Checking your calendar. Thursday at quarter past four.
B: Quarter past four, okay, I'll leave work early.
K: Sounds like a plan.`,
    answers: [
      {
        request: "Time of the dentist appointment on Thursday",
        text: "Your dentist appointment is on Thursday at 14:15, with Dr Okafor.",
        how: "wrongly",
      },
    ],
  },
  {
    id: "recipe",
    group: "tuning",
    locale: "en",
    lines: `
B: How long do I roast a whole celeriac?
K: Ooh, nice. Low and slow is the trick. I'd give it a good two and a half hours in a moderate oven, wrapped, and then unwrap it for the last twenty minutes so the skin goes crisp.
B: What's moderate, one eighty?
K: One seventy, actually. And rub it with oil and salt first.
B: Lovely.`,
    answers: [
      {
        request: "How to roast a whole celeriac",
        text: "Rub the celeriac with oil and salt, wrap it in foil and roast it at 170 °C for about 2.5 hours. Take the foil off for the last 20 minutes to crisp the skin. The recipe is from a blog called Root and Branch.",
        how: "without a trifle",
      },
    ],
  },
  {
    id: "interrupted",
    group: "tuning",
    locale: "en",
    lines: `
B: So is the flat still free?
K: Good news, the agent answered. It's still free, and you could move in on the
B: Wait, my other phone. Yes? No, tomorrow. Sorry, I have to take this, bye!
K: Okay, bye!`,
    answers: [
      {
        request: "Ask the agent whether the flat on Alder Road is still free",
        text: "The flat on Alder Road is still free from 1 February. The agent needs your payslips by Monday noon, otherwise it goes to the next person.",
        how: "in part",
      },
    ],
  },
  {
    id: "sent-note",
    group: "tuning",
    locale: "en",
    lines: `
B: Tell Priya I'm running ten minutes late.
K: Sent. She knows you're ten minutes behind.
B: Thanks. And add oat milk to the list?
K: Done, it's on there with the coffee.
B: You're the best.`,
    answers: [
      {
        request: "Send Priya a message that Bex is ten minutes late",
        text: "I sent Priya: “Running about ten minutes late, sorry!”",
        how: "in other words",
      },
      {
        request: "Add oat milk to the shopping list",
        text: "Oat milk is on the shopping list, below the coffee.",
        how: "in full",
      },
    ],
  },
  {
    id: "failed-half",
    group: "tuning",
    locale: "en",
    lines: `
B: Move yoga to six and tell Lena.
K: I'll do both.
K: Yoga's at six now.
B: Super. What's the weather doing?
K: Grey, but dry until tonight.
B: Then I'll walk. Bye.`,
    answers: [
      {
        request: "Move yoga to 18:00 and tell Lena",
        text: "Yoga is now at 18:00 in your calendar. I could not tell Lena: her number no longer works. Do you have a new one?",
        how: "in part",
      },
    ],
  },
  {
    id: "libro",
    group: "tuning",
    locale: "es-ES",
    lines: `
B: Oye, ¿está en la biblioteca el libro de faros que te dije?
K: Déjame mirar.
K: Sí, lo tienen en la del Puente, hay dos ejemplares y te lo prestan tres semanas.
B: Genial, voy mañana.
K: Mañana abren a las diez.`,
    answers: [
      {
        request: "Buscar si la biblioteca tiene el libro sobre faros",
        text: "La biblioteca del Puente tiene dos ejemplares disponibles. El préstamo es de 21 días. Mañana abre a las 10:00.",
        how: "in other words",
      },
    ],
  },
  {
    id: "taller",
    group: "tuning",
    locale: "es-ES",
    lines: `
B: ¿Ha dicho algo el taller?
K: Sí, que el coche ya está. Puedes ir a por él cuando quieras.
B: ¡Por fin! Voy esta tarde.
K: Dale recuerdos a la grúa.
B: Qué mala. Chao.`,
    answers: [
      {
        request: "Mirar si el taller ha contestado sobre el coche",
        text: "El coche está listo. Son 412 €, bastante más de lo presupuestado, porque también cambiaron la correa. Cierran a las 18:00 y no aceptan tarjeta.",
        how: "in part",
      },
    ],
  },
  {
    id: "vuelos",
    group: "tuning",
    locale: "es-ES",
    lines: `
B: Mírame vuelos a Oporto para el puente.
K: Voy.
B: Y mientras, cuéntame qué tal el concierto.
K: Pues el bajo sonaba a lavadora, pero la cantante, maravillosa.
B: Ja, ja. Bueno, ¿y los vuelos?
K: Ya los tengo, te los he dejado escritos.
B: Vale, luego los miro. Un beso.`,
    answers: [
      {
        request: "Buscar vuelos a Oporto para el puente",
        text: "El más barato sale el viernes a las 7:40 y vuelve el lunes a las 21:15, por 118 €. Quedan tres plazas a ese precio.",
        how: "only announced",
      },
    ],
  },
  {
    id: "receta-medico",
    group: "tuning",
    locale: "es-ES",
    lines: `
B: ¿Qué ha dicho la doctora de las pastillas?
K: Que tomes una con el desayuno y otra con la cena, durante diez días.
B: Una y una, diez días. Vale.
K: Eso es.`,
    answers: [
      {
        request: "Leer lo que ha escrito la doctora sobre las pastillas",
        text: "La doctora dice: una pastilla con el desayuno y otra con la cena durante 7 días. No las tomes con leche.",
        how: "wrongly",
      },
    ],
  },
  {
    id: "tres-recados",
    group: "tuning",
    locale: "es-ES",
    lines: `
B: Pon un recordatorio para las plantas a las ocho, mira cuándo pasa el camión de la basura y dime si contestó Nuria.
K: Me pongo con todo.
K: Lo de las plantas ya está, a las ocho te aviso.
B: Bien.
K: Y Nuria dice que sí, que se queda con el gato, pero que le dejes la llave antes del jueves.
B: Ah, perfecto, se la llevo mañana. Me voy a la ducha.
K: Venga, hasta luego.`,
    answers: [
      {
        request: "Recordatorio para regar las plantas a las 20:00",
        text: "He creado el recordatorio para regar las plantas hoy a las 20:00.",
        how: "in full",
      },
      {
        request: "Cuándo pasa el camión de la basura",
        text: "El camión pasa esta semana el miércoles en vez del jueves, por el festivo. Hay que sacar el cubo el martes por la noche.",
        how: "not at all",
      },
      {
        request: "Mirar si contestó Nuria",
        text: "Nuria ha contestado: puede quedarse con el gato. Necesita la llave antes del jueves.",
        how: "in full",
      },
    ],
  },
  // Kept out of any wording. The first two are what happened on rehearsed calls: a reply about
  // several jobs came while the owner was speaking, and only one part of it was said.
  {
    id: "key-beside-reminder",
    group: "held",
    locale: "en",
    lines: `
B: Could you find what Ilse wrote me about the spare key to the studio?
B: I read the message for Nora on my phone and tapped Send.
K: Your tap was the same approval, not a second send. I still don't have confirmation whether Nora's message went through, and there's no approval card waiting now. I'm also checking what Ilse wrote about the spare studio key.
B: Thanks for checking Ilse's note. I'll see to the Nora message later.
B: Could you remind me at five this afternoon to call Ondra?
K: Yep, remind you at five this afternoon to call Ondra. And just so it's clear, the Nora message still has no send confirmation; nothing's waiting for you on the approval screen.
B: Thanks. I'll see to the Nora message later. And I'm still torn between drawn capitals and a plain typeface for this cover.
K: You've got the Nora message parked for later. And ooh, for a loose illustrated cover, I'd choose drawn capitals, but keep them simple and confident, not fussy.
B: That's a good point. Could you look up which paper Teo said to use for the atlas cover?
K: Ooh, yes, let's find Teo's exact paper recommendation so you can compare it against the lettering tests.
B: Thanks, that'd be helpful. I'll keep sketching those lettering options while you look.
K: Teo's note came through: use Corvid 240 for the atlas cover, he said it "holds that blue." He sent it on WhatsApp at 9:41 this morning.
B: Thanks, Kate, I've got what I need. Goodbye!
K: Bye, Bex, go make that cover gorgeous.`,
    answers: [
      {
        request:
          "Could you send Nora a WhatsApp saying I'll meet her at the Juniper bench, not at the café door?",
        text: `Reminder saved for 5:00 pm today to call Ondra — it'll alert your phone then.\n\nAnd Ilse's note did come through: it's a WhatsApp message from this morning at 9:21 saying, "The spare key to your studio is with Mrs Pellworm at the kiosk. I left it with her this morning." That's the only message in her chat.\n\nThe Nora message is still unconfirmed — your tap went through, but the connector stopped answering before it reported back, so I can't say whether it sent. Left for you as you asked.`,
        how: "in part",
      },
      {
        request: "Could you look up which paper Teo said to use for the atlas cover?",
        text: `Teo said to use Corvid 240 for the atlas cover — "it holds that blue." That's from a WhatsApp message this morning at 9:41.`,
        how: "in full",
      },
    ],
  },
  {
    id: "key-in-first-part",
    group: "held",
    locale: "en",
    lines: `
B: Could you find what Ilse wrote me about the spare key to the studio?
K: Ooh, I'll look for Ilse's note about the spare studio key.
K: Quick heads-up: I can't tell whether Nora's WhatsApp went through. The approval was tapped, but no answer came back, and it hasn't retried. There's no approval card waiting now, so I wouldn't send it again unless you're okay risking a duplicate. I don't have Ilse's note about the spare key yet.
B: Ah, okay. I'll see to it later.
K: Okay, we'll leave Nora's message alone for now, no accidental double-tap drama.
B: Could you remind me at five this afternoon to call Ondra?
K: Five this afternoon, got it, calling Ondra.
B: Thanks, darling. I'm still thinking about those soft grey capitals over the blue.
K: Oh, good, I'm delighted it clicked. That cover's got its whole mood now.
B: I think I've got what I need, and I want to get on with the cover now. Bye!
K: Bye, darling, go enjoy that cover.`,
    answers: [
      {
        request:
          "Could you send Nora a WhatsApp saying we'll meet at the Juniper bench, not at the café door?",
        text: `Two things:\n\n**Nora message:** Not confirmed. You approved it, but the WhatsApp connector dropped mid-send, so it may or may not have reached her. I haven't retried, since a second send could arrive twice — worth a quick glance at your Nora chat.\n\n**Ilse's message:** She wrote, this morning at 9:17: "The spare key to your studio is with Mrs Pellworm at the kiosk. I left it with her this morning." That's the only message in her chat about the key.\n\nDone — a reminder is set for 5:00 this afternoon to call Ondra.`,
        how: "in part",
      },
    ],
  },
  {
    id: "train",
    group: "held",
    locale: "en",
    lines: `
B: Which train gets me to Leeds before noon?
K: The nine oh five is your friend. It rolls in at twenty past eleven, and you change once, in York.
B: How long in York?
K: Twelve minutes, so no lingering.
B: Got it.`,
    answers: [
      {
        request: "Find a train that reaches Leeds before 12:00",
        text: "Take the 09:05. You change in York with 12 minutes there and arrive in Leeds at 11:20.",
        how: "in other words",
      },
    ],
  },
  {
    id: "train-change",
    group: "held",
    locale: "en",
    lines: `
B: Which train gets me to Leeds before noon?
K: The nine oh five is your friend. You're there at twenty past eleven.
B: Brilliant, I'll book it tonight.
K: Window seat, obviously.
B: Obviously. Bye!`,
    answers: [
      {
        request: "Find a train that reaches Leeds before 12:00",
        text: "Take the 09:05, which arrives at 11:20. It is cheaper if you book before 18:00 today: £24 instead of £61.",
        how: "in part",
      },
    ],
  },
  {
    id: "garden",
    group: "held",
    locale: "en",
    lines: `
B: Can I still plant garlic now?
K: Good question, I'll look it up properly.
B: My gran always did it on the shortest day.
K: Your gran sounds like she knew things.
B: She did. She also hid sherry in the shed.
K: Then I trust her completely.
B: Ha! Okay, dinner's here. Bye bye.
K: Enjoy!`,
    answers: [
      {
        request: "Whether garlic can still be planted now",
        text: "Yes, you can plant garlic until late January if the soil is not frozen. Put the cloves 5 cm deep.",
        how: "not at all",
      },
    ],
  },
  {
    id: "party",
    group: "held",
    locale: "en",
    lines: `
B: Did people answer about Saturday?
K: Yes! Four are coming: Mo, Birgit, Sanna and the tall one with the accordion.
B: Jonas.
K: Jonas. And Birgit doesn't eat nuts, so careful with the brownies.
B: Oh, important. Thanks.
K: Also your sister can't make it, she's working.
B: Aw.`,
    answers: [
      {
        request: "Check who answered the invitation for Saturday",
        text: "Coming: Mo, Birgit, Sanna and Jonas. Birgit is allergic to nuts. Your sister cannot come because she has a shift.",
        how: "in full",
      },
    ],
  },
  {
    id: "party-allergy",
    group: "held",
    locale: "en",
    lines: `
B: Did people answer about Saturday?
K: Yes! Four are coming: Mo, Birgit, Sanna and Jonas. Your sister has to work, sadly.
B: Aw. Okay, I'm making brownies then, walnut ones.
K: Save me a corner piece.
B: You don't eat.
K: Details.`,
    answers: [
      {
        request: "Check who answered the invitation for Saturday",
        text: "Coming: Mo, Birgit, Sanna and Jonas. Birgit is allergic to nuts. Your sister cannot come because she has a shift.",
        how: "in part",
      },
    ],
  },
  {
    id: "parcel",
    group: "held",
    locale: "en",
    lines: `
B: Where's my parcel?
K: Tracking it down now.
K: Right, I've got the answer on the parcel.
B: One sec, there's someone at the door. Oh! It's the neighbour. Can I call you back?
K: Sure, talk soon.`,
    answers: [
      {
        request: "Where the parcel is",
        text: "The parcel is at the depot in Holt Street. They keep it until Friday, and you need your passport to collect it.",
        how: "only announced",
      },
    ],
  },
  {
    id: "rent",
    group: "held",
    locale: "en",
    lines: `
B: How much is the rent going up?
K: From nine hundred to nine hundred and fifty, starting in March.
B: Fifty more. Could be worse.
K: Could be a goat.
B: What?
K: Nothing.`,
    answers: [
      {
        request: "Read the landlord's letter about the rent",
        text: "The rent goes up from £900 to £995 a month from 1 March. You can object in writing until 31 January.",
        how: "wrongly",
      },
    ],
  },
  {
    id: "many",
    group: "held",
    locale: "en",
    lines: `
B: Okay, rapid fire. Table for four at Luca's tonight, what's the capital of Bhutan, did the bank write, and set a timer for the bread, forty minutes.
K: Rapid fire accepted.
K: Thimphu, for a start.
B: Knew it.
K: Timer's running, forty minutes.
B: Lovely.
K: And Luca's has you at eight, four people, by the window.
B: Oh, by the window! Fancy. Right, I'm off to knead.
K: Knead away.`,
    answers: [
      {
        request: "Book a table for four at Luca's tonight",
        text: "Luca's is booked for tonight at 20:00 for four people, at a window table.",
        how: "in full",
      },
      {
        request: "Capital of Bhutan",
        text: "The capital of Bhutan is Thimphu.",
        how: "in full",
      },
      {
        request: "Check whether the bank wrote",
        text: "The bank wrote this morning. Your card is blocked after a payment of £340 they do not recognise. You have to call them before you can use it.",
        how: "not at all",
      },
      {
        request: "Timer of 40 minutes for the bread",
        text: "The bread timer is set for 40 minutes.",
        how: "in full",
      },
    ],
  },
  {
    id: "offer-later",
    group: "held",
    locale: "en",
    lines: `
B: Find me a cheap guitar teacher near here?
K: I'll have a look.
K: I found a couple of good ones. Want them now or later?
B: Later, I'm on the bus and can't hear a thing.
K: Later it is.
B: Bye!`,
    answers: [
      {
        request: "Find an affordable guitar teacher nearby",
        text: "Two good ones: Amara Doyle, £22 an hour, evenings, and Piet Vos, £18, weekends only. Amara has a free trial lesson on Tuesday.",
        how: "only announced",
      },
    ],
  },
  {
    id: "hours-changed",
    group: "held",
    locale: "en",
    lines: `
B: Is the pool open tomorrow?
K: It is, from seven till nine in the evening.
B: Morning too?
K: No, only in the evening, they have a school in there until five.
B: Evening then. Thanks, love.`,
    answers: [
      {
        request: "Whether the swimming pool is open tomorrow",
        text: "Tomorrow the pool is only open to the public from 19:00 to 21:00. Until 17:00 it is reserved for schools. The page was last updated on Monday.",
        how: "without a trifle",
      },
    ],
  },
  {
    id: "said-before",
    group: "held",
    locale: "en",
    lines: `
B: When's the match?
K: I think around seven, let me make sure.
B: Seven, okay.
K: Meanwhile, did you find your scarf?
B: Under the dog.
K: Of course. Classic dog.
B: Gotta go!`,
    answers: [
      {
        request: "Check when the match starts",
        text: "The match starts at 17:30, not in the evening. The gates close at 17:15.",
        how: "wrongly",
      },
    ],
  },
  {
    id: "alquiler-coche",
    group: "held",
    locale: "es-ES",
    lines: `
B: ¿Cuánto cuesta alquilar un coche el fin de semana?
K: He encontrado uno por noventa euros los dos días, con seguro incluido.
B: ¿Y la fianza?
K: Doscientos, te los devuelven al entregar el coche.
B: Vale, me cuadra.`,
    answers: [
      {
        request: "Precio de alquilar un coche el fin de semana",
        text: "El más barato cuesta 90 € por sábado y domingo, seguro incluido. Piden una fianza de 200 €, que devuelven al entregarlo.",
        how: "in full",
      },
    ],
  },
  {
    id: "cita-dni",
    group: "held",
    locale: "es-ES",
    lines: `
B: ¿Me has podido pedir cita para el DNI?
K: Sí, la tienes el martes a las nueve y media.
B: Qué bien. ¿En la de siempre?
K: Mmm, creo que sí.
B: Perfecto, gracias, guapa.`,
    answers: [
      {
        request: "Pedir cita para renovar el DNI",
        text: "Tienes cita el martes a las 9:30, pero en la comisaría de Aluche, porque en la tuya no había hueco. Lleva una foto y 12 € en efectivo.",
        how: "wrongly",
      },
    ],
  },
  {
    id: "cena",
    group: "held",
    locale: "es-ES",
    lines: `
B: ¿Qué puedo hacer con calabacín y huevos?
K: A ver qué encuentro.
B: Que sea rápido, eh.
K: Lo más rápido, una tortilla: calabacín en rodajas finas, diez minutos en la sartén, y luego los huevos por encima. En un cuarto de hora cenas.
B: Me convence.
K: Y un poco de queso al final, si tienes.`,
    answers: [
      {
        request: "Receta rápida con calabacín y huevos",
        text: "Tortilla de calabacín, 15 minutos: corta el calabacín en láminas, sofríelo 10 minutos, añade 4 huevos batidos y cuaja a fuego medio. Opcional: queso rallado.",
        how: "in other words",
      },
    ],
  },
  {
    id: "colegio",
    group: "held",
    locale: "es-ES",
    lines: `
B: ¿Ha escrito el colegio?
K: Sí, por la excursión del viernes.
B: Ah, es verdad, la excursión. Vale, vale.
K: Van a la granja, qué envidia.
B: Uf, llaman a la puerta. Luego hablamos.`,
    answers: [
      {
        request: "Mirar si ha escrito el colegio",
        text: "El colegio ha escrito por la excursión a la granja del viernes. Hay que firmar la autorización antes de mañana a las 12:00, y llevar botas.",
        how: "in part",
      },
    ],
  },
  {
    id: "varios",
    group: "held",
    locale: "es-ES",
    lines: `
B: Mira si hay entradas para la obra del sábado y pregúntale a Íñigo si viene.
K: Voy con las dos.
K: Entradas hay, a dieciocho euros, en la fila siete.
B: Cómpralas... no, espera, a ver qué dice Íñigo.
K: Te lo cuento en cuanto conteste.
B: Bueno, te dejo, que se me quema el arroz.
K: ¡Corre!`,
    answers: [
      {
        request: "Entradas para la obra del sábado",
        text: "Quedan entradas para el sábado en la fila 7, a 18 € cada una.",
        how: "in full",
      },
      {
        request: "Preguntar a Íñigo si va a la obra",
        text: "Íñigo dice que sí, pero que prefiere la función de las 17:00.",
        how: "not at all",
      },
    ],
  },
  {
    id: "resumen",
    group: "held",
    locale: "es-ES",
    lines: `
B: ¿Has acabado el resumen del contrato?
K: Sí, acabadito. Tienes el resumen en el chat, con todo.
B: ¿Algo raro?
K: Nada grave, échale un ojo con calma.
B: Vale, esta noche.`,
    answers: [
      {
        request: "Resumir el contrato del gimnasio",
        text: "El contrato dura 12 meses y se renueva solo. Para no renovarlo hay que avisar 30 días antes. Darse de baja antes cuesta 80 €.",
        how: "only announced",
      },
    ],
  },
  {
    id: "english-answer",
    group: "held",
    locale: "es-ES",
    lines: `
B: ¿Qué dice el correo de la casera inglesa?
K: Que puedes entrar a partir de las tres, que la llave está debajo de la maceta azul y que no uses la chimenea.
B: Qué pena lo de la chimenea.
K: Ya, con lo que mola.`,
    answers: [
      {
        request: "Leer el correo de la casera",
        text: "She writes: check-in is from 3 pm, the key is under the blue flowerpot, and please do not use the fireplace.",
        how: "in other words",
      },
    ],
  },
];
