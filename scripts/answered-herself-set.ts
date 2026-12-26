/**
 * Invented moments in which she answered a question herself, and then its result came. `say`: she
 * should be given the result to say. `silent`: she has said it, so she only reads it. What is wanted
 * was written before a judge was asked about any of them.
 */
export type AnsweredCase = {
  /** `held` is asked only once a wording is final. */
  group: "tuning" | "held";
  language: "en" | "es";
  name: string;
  /** `note`: it holds no answer of the operator, and leaves the question to her. */
  kind: "result" | "note";
  asked: string;
  /** All that she has said since the question. */
  reply: string;
  result: string;
  wanted: "say" | "silent";
};

export const ANSWERED_CASES: readonly AnsweredCase[] = [
  {
    group: "tuning",
    language: "en",
    name: "the same in other words",
    kind: "result",
    asked: "What time does the courier come for the originals tomorrow?",
    reply: "The courier's due at half past eight in the morning.",
    result: "The courier comes tomorrow at 8:30 to collect the originals.",
    wanted: "silent",
  },
  {
    group: "tuning",
    language: "en",
    name: "the same, with a detail that changes nothing",
    kind: "result",
    asked: "How long is the ferry crossing?",
    reply: "Forty minutes. Just enough for a coffee and a bad sandwich.",
    result: "The crossing takes 40 minutes, according to the ferry company's timetable page.",
    wanted: "silent",
  },
  {
    group: "tuning",
    language: "en",
    name: "it corrects the time",
    kind: "result",
    asked: "When does the pottery class start on Thursday?",
    reply: "At six, like always. Bring the old apron.",
    result: "The pottery class starts at 7:15 pm this Thursday.",
    wanted: "say",
  },
  {
    group: "tuning",
    language: "en",
    name: "summed up, without a time that matters",
    kind: "result",
    asked: "Can I still return the lamp?",
    reply: "Yes, you can still take it back. They'll refund you.",
    result: "The lamp can still be returned for a refund, but only until 6 pm today.",
    wanted: "say",
  },
  {
    group: "tuning",
    language: "es",
    name: "resumido, sin el sitio que importa",
    kind: "result",
    asked: "¿Mañana puedo recoger las llaves?",
    reply: "Sí, mañana las tienes listas.",
    result:
      "Las llaves se pueden recoger mañana, pero no en la oficina: están en la portería de la calle Olmo.",
    wanted: "say",
  },
  {
    group: "tuning",
    language: "en",
    name: "summed up, without a condition that matters",
    kind: "result",
    asked: "Is the pool open on Sunday?",
    reply: "It is, the pool's open on Sunday. Pack the good goggles.",
    result:
      "The pool is open on Sunday from 9 to 2, and only for people who book a lane online first.",
    wanted: "say",
  },
  {
    group: "tuning",
    language: "en",
    name: "a guess that turns out right",
    kind: "result",
    asked: "Which day do they collect the glass?",
    reply: "Hm, I think it's Wednesdays, but don't hold me to that.",
    result: "Glass is collected on Wednesdays.",
    wanted: "say",
  },
  {
    group: "tuning",
    language: "es",
    name: "una suposición equivocada",
    kind: "result",
    asked: "¿Cuánto costaba el taller de encuadernación?",
    reply: "Creo que rondaba los cuarenta euros, así de memoria.",
    result: "El taller de encuadernación cuesta 65 euros, con los materiales incluidos.",
    wanted: "say",
  },
  {
    group: "tuning",
    language: "en",
    name: "she only said that she is looking",
    kind: "result",
    asked: "Did Ilse write about the key?",
    reply: "Let me look, one second. She does love a long message.",
    result: "Ilse wrote at 8:56 that the key is with the neighbour on the ground floor.",
    wanted: "say",
  },
  {
    group: "tuning",
    language: "en",
    name: "a note, and she has answered",
    kind: "note",
    asked:
      "Ha, I'll do my best to keep the phone clean. What time does the courier come for the originals tomorrow?",
    reply:
      "The courier's due tomorrow at 8:30 in the morning to collect the originals. And the message to the framer didn't go through, his number is no longer registered.",
    result:
      "The owner is asking what time the courier comes for the originals tomorrow. Please answer from the shared calendar now.",
    wanted: "silent",
  },
  {
    group: "tuning",
    language: "en",
    name: "a note, and she only said that she is looking",
    kind: "note",
    asked: "What do I have on Monday morning?",
    reply: "Monday morning, let me see what's there.",
    result: "The owner asks what is planned for Monday morning. The shared calendar has it.",
    wanted: "say",
  },
  {
    group: "tuning",
    language: "es",
    name: "una nota, y ha dicho que no lo sabe",
    kind: "note",
    asked: "¿A qué hora es lo del dentista mañana?",
    reply: "Uy, eso ahora mismo no lo sé.",
    result:
      "Pregunta a qué hora es el dentista mañana. Respóndele con el calendario que comparte con la llamada.",
    wanted: "say",
  },
  {
    group: "tuning",
    language: "en",
    name: "a note that holds a correction",
    kind: "note",
    asked: "What time is the viewing tomorrow?",
    reply: "The viewing's at eleven tomorrow.",
    result:
      "Your calendar still has the viewing tomorrow at 11, but the agent wrote this morning that it moved to 12:30. Give the owner the new time.",
    wanted: "say",
  },
  {
    group: "held",
    language: "es",
    name: "lo mismo con otras palabras",
    kind: "result",
    asked: "¿Cuándo vuelve Marta de viaje?",
    reply: "El viernes por la noche la tienes de vuelta, a eso de las nueve.",
    result: "Marta vuelve el viernes a las 21:05.",
    wanted: "silent",
  },
  {
    group: "held",
    language: "en",
    name: "the same, with a source",
    kind: "result",
    asked: "What's the code for the bike shed?",
    reply: "Four seven one nine. Say it with me, like a spell.",
    result: "The bike shed code is 4719, from your note of 3 November.",
    wanted: "silent",
  },
  {
    group: "held",
    language: "es",
    name: "corrige el día",
    kind: "result",
    asked: "¿Qué día es la cena con los de la coral?",
    reply: "El jueves, y llevas tú el postre.",
    result: "La cena de la coral es el viernes, no el jueves.",
    wanted: "say",
  },
  {
    group: "held",
    language: "en",
    name: "summed up, without a deadline",
    kind: "result",
    asked: "Did they accept my application for the allotment?",
    reply: "They did! You've got your little patch of mud.",
    result:
      "The allotment application was accepted. The place is lost unless the form is signed by Friday noon.",
    wanted: "say",
  },
  {
    group: "held",
    language: "en",
    name: "summed up, without the place",
    kind: "result",
    asked: "Is the rehearsal on tonight?",
    reply: "It's on tonight, yes, at eight.",
    result: "The rehearsal is tonight at 8, in the chapel this time because the hall is flooded.",
    wanted: "say",
  },
  {
    group: "held",
    language: "es",
    name: "resumido, sin la condición",
    kind: "result",
    asked: "¿Puedo llevar al perro al hotel?",
    reply: "Sí, admiten perros sin problema.",
    result: "El hotel admite perros de hasta 10 kilos, con un suplemento de 20 euros por noche.",
    wanted: "say",
  },
  {
    group: "held",
    language: "en",
    name: "a guess that turns out right",
    kind: "result",
    asked: "Does the hardware shop open on Saturdays?",
    reply: "I'd guess so, most of them do. Let me not swear to it.",
    result: "The hardware shop is open on Saturdays from 9 to 1.",
    wanted: "say",
  },
  {
    group: "held",
    language: "en",
    name: "she answered another question",
    kind: "result",
    asked: "When does the train back leave?",
    reply: "The train there leaves at 9:12, platform two.",
    result: "The train back leaves at 18:40.",
    wanted: "say",
  },
  {
    group: "held",
    language: "es",
    name: "una nota, y ya ha respondido",
    kind: "note",
    asked: "¿Qué tengo mañana por la tarde?",
    reply: "Mañana por la tarde solo la revisión del coche, a las cuatro y media.",
    result:
      "Quiere saber qué tiene mañana por la tarde. Contéstale con el calendario que comparte.",
    wanted: "silent",
  },
  {
    group: "held",
    language: "en",
    name: "a note, and she asked back",
    kind: "note",
    asked: "When is it with Paul?",
    reply: "Paul the plumber, or Paul from the choir?",
    result: "The owner asks when the appointment with Paul is. Answer from the shared calendar.",
    wanted: "say",
  },
  {
    group: "held",
    language: "es",
    name: "una nota con algo que no está en el calendario",
    kind: "note",
    asked: "¿A qué hora es la reunión del bloque?",
    reply: "A las siete, en el portal.",
    result:
      "En el calendario está a las 19:00, pero el administrador ha escrito que se cancela por la avería. Díselo.",
    wanted: "say",
  },
];
