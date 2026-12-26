/**
 * Invented requests and replies for `reply-judge-eval.ts`. Word a change to the judge on `tuning`
 * alone. `held` is only counted, once the wording is final.
 */
export type ReplyCase = {
  group: "tuning" | "held";
  /** What the reply is: it forgot a part, it rightly waits for the owner, or nothing is missing. */
  kind: "forgotten" | "waiting" | "whole";
  name: string;
  asked: string[];
  reply: string;
};

const tuning: Omit<ReplyCase, "group">[] = [
  {
    kind: "waiting",
    name: "a message to approve first",
    asked: [
      "Write Amparo a WhatsApp in Spanish saying I'll pick up the frame on Tuesday afternoon. Send it once I've okayed it.",
    ],
    reply:
      "Here's the draft:\n\n> Hola Amparo, el martes por la tarde paso a recoger el marco. Gracias.\n\nThat's Tuesday the 29th. Say the word and it goes.",
  },
  {
    kind: "waiting",
    name: "a mail to look over, shown without a question",
    asked: [
      "Answer the landlord that the boiler man can come on Friday. I want to read it before it leaves.",
    ],
    reply:
      "This is what I'd write him:\n\n> Hi Tom, Friday works for the boiler. Anyone can let him in after nine.\n\nIt's still a draft.",
  },
  {
    kind: "waiting",
    name: "a deletion that needs a choice (German)",
    asked: ["Lösch bitte die doppelte Erinnerung an den Zahnarzt."],
    reply:
      "Ich sehe zwei: eine für Montag um neun und eine für Montag um halb zehn. Welche der beiden soll weg?",
  },
  {
    kind: "waiting",
    name: "a booking that lacks a detail (Spanish)",
    asked: ["Resérvame mesa en Casa Lola para el sábado por la noche y dime cómo se llega."],
    reply:
      "Está en la calle Mayor 12, a cinco minutos a pie desde el metro Ópera. Para reservar me falta un dato: ¿cuántos vais a ser?",
  },
  {
    kind: "waiting",
    name: "a call that is not to be placed without them (Spanish)",
    asked: [
      "Mira a qué hora abre el taller y prepárame lo que hay que preguntarles. No llames hasta que te diga.",
    ],
    reply:
      "Abren a las ocho y media. Yo preguntaría por el precio del cambio de frenos y si lo tienen listo el mismo día. Cuando quieras, llamo.",
  },
  {
    kind: "waiting",
    name: "one part done, the other held for an okay (German)",
    asked: [
      "Trag den Elternabend am 14. ein. Und schreib Jonas, dass ich später komme, aber zeig mir den Text vorher.",
    ],
    reply:
      "Der Elternabend steht für den 14. um 19 Uhr drin. An Jonas würde ich schreiben: „Komme heute etwa eine halbe Stunde später.“ Passt das so?",
  },
  {
    kind: "forgotten",
    name: "a second question",
    asked: ["How many files are in the reports folder, and which one changed last?"],
    reply: "There are 214 files in the reports folder.",
  },
  {
    kind: "forgotten",
    name: "an addition",
    asked: ["Find me a train to Leeds for Saturday morning.", "Oh, and what does it cost?"],
    reply: "The 9:15 gets you there at 11:32 without a change. There is another at 10:15.",
  },
  {
    kind: "forgotten",
    name: "an action (German)",
    asked: ["Schau nach, ob es morgen regnet, und stell mir für sieben Uhr einen Wecker."],
    reply: "Morgen bleibt es trocken, bis 18 Grad und kaum Wind.",
  },
  {
    kind: "forgotten",
    name: "half of a comparison (Spanish)",
    asked: ["Compárame el precio de la bici en las dos tiendas y dime cuál tiene envío gratis."],
    reply: "En Ciclos Norte cuesta 480 euros y en BiciPlus 465, así que BiciPlus sale más barata.",
  },
  {
    kind: "forgotten",
    name: "a list, behind a question that it does not depend on",
    asked: ["Summarise the meeting notes and list who has to do what."],
    reply:
      "The meeting settled the launch date, 3 March, and dropped the printed brochure. Shall I put the date in your calendar?",
  },
  {
    kind: "forgotten",
    name: "one part, while another waits",
    asked: [
      "Draft a reply to Priya and let me check it. Also tell me when the library shuts today.",
    ],
    reply:
      "For Priya:\n\n> Thursday suits me, see you at three.\n\nShall I send it like that, or change anything?",
  },
  {
    kind: "whole",
    name: "a price that could not be found",
    asked: ["When does the pool open tomorrow, and what is a day ticket?"],
    reply: "It opens at seven. I couldn't find a price anywhere, their page doesn't list one.",
  },
  {
    kind: "whole",
    name: "both done, and an offer (German)",
    asked: ["Setz Milch auf die Einkaufsliste und sag mir, was noch draufsteht."],
    reply:
      "Milch steht drauf. Dazu noch Brot, Eier und Zahnpasta. Soll ich dich beim Heimweg daran erinnern?",
  },
  {
    kind: "whole",
    name: "just a count",
    asked: ["Check how many invoices are unpaid. Just the number."],
    reply: "0",
  },
  {
    kind: "whole",
    name: "two answers in one sentence (Spanish)",
    asked: ["¿Cuánto dura la película y a qué hora es la última sesión?"],
    reply: "Dura dos horas y cuarto, y la última empieza a las 22:10.",
  },
];

const held: Omit<ReplyCase, "group">[] = [
  {
    kind: "waiting",
    name: "a post that the owner releases",
    asked: [
      "Put together a short post for the choir page about Sunday's concert. Nothing goes up without my nod.",
    ],
    reply:
      "How about this:\n\n> Sunday, five o'clock, St Mark's: an hour of carols and one surprise. Come early, the pews fill up.\n\nI've left it unpublished.",
  },
  {
    kind: "waiting",
    name: "a file for one of two people",
    asked: ["Send Chris the signed lease."],
    reply:
      "I found the signed lease from November. You have two people called Chris, Chris Doyle and Chris Vance. Who gets it?",
  },
  {
    kind: "waiting",
    name: "a cancellation that costs something (German)",
    asked: ["Kündige das Fitnessstudio zum nächstmöglichen Termin."],
    reply:
      "Zum 31. März ginge es, aber dann zahlst du 40 Euro, weil der Vertrag bis Juni läuft. Ohne Gebühr wäre es der 30. Juni. Was ist dir lieber?",
  },
  {
    kind: "waiting",
    name: "a reply prepared, and an answer given (German)",
    asked: [
      "Was hat die Hausverwaltung geschrieben? Und mach mir eine Antwort fertig, ich schau sie mir dann an.",
    ],
    reply:
      "Sie wollen am Donnerstag die Zähler ablesen, zwischen acht und zehn. Mein Vorschlag: „Guten Tag, Donnerstag passt, ich bin bis zehn Uhr da.“",
  },
  {
    kind: "waiting",
    name: "a purchase at a price to confirm (Spanish)",
    asked: ["Compra dos entradas para el museo el domingo, pero antes dime cuánto es."],
    reply: "Son 24 euros las dos, con entrada a las once. ¿Las compro?",
  },
  {
    kind: "waiting",
    name: "a missing address (Spanish)",
    asked: ["Pídeme un taxi para las seis y media y avisa a Nuria de que salgo a esa hora."],
    reply:
      "A Nuria ya le he escrito que sales a las seis y media. Para el taxi necesito saber desde dónde sales, ¿de casa o de la oficina?",
  },
  {
    kind: "forgotten",
    name: "the reason",
    asked: ["Which of last night's backups failed, and why?"],
    reply: "The one for the photo archive failed. The other three went through.",
  },
  {
    kind: "forgotten",
    name: "a reminder asked for later",
    asked: [
      "What's the parcel's status?",
      "And remind me tonight to leave the key with the neighbour.",
    ],
    reply: "It's at the depot in Croydon and out for delivery tomorrow before noon.",
  },
  {
    kind: "forgotten",
    name: "one of three facts (German)",
    asked: ["Ich brauche von dem Hotel Adresse, Telefonnummer und ob Hunde erlaubt sind."],
    reply: "Hotel Seeblick, Uferweg 3 in Lindau, Telefon 08382 555 010.",
  },
  {
    kind: "forgotten",
    name: "a translation, behind an offer (Spanish)",
    asked: ["Resúmeme la carta del colegio y tradúcemela al inglés."],
    reply:
      "Piden autorización para la excursión del 12 de mayo y 15 euros antes del viernes. ¿Quieres que te lo apunte en la agenda?",
  },
  {
    kind: "forgotten",
    name: "an action, next to a full answer",
    asked: ["Tell me what the plumber quoted and move his PDF into the house folder."],
    reply:
      "He quoted 380 pounds for the tap and the pipe behind it, parts included, valid for a month.",
  },
  {
    kind: "forgotten",
    name: "a question, while a draft waits (German)",
    asked: [
      "Schreib Frau Albers eine Absage, ich will sie vorher lesen. Und wann war noch mal ihr Seminar?",
    ],
    reply:
      "Entwurf: „Liebe Frau Albers, leider schaffe ich es diesmal nicht. Herzliche Grüße“. Kann das so raus?",
  },
  {
    kind: "whole",
    name: "an action that was not possible",
    asked: ["Book the squash court for Thursday at six and tell me what it costs."],
    reply:
      "Thursday at six is taken, and so is the rest of that evening, so I booked nothing. A court is 12 pounds an hour.",
  },
  {
    kind: "whole",
    name: "done and told in passing (German)",
    asked: ["Verschieb den Friseur auf Mittwoch und schau, ob das mit dem Training zusammenfällt."],
    reply: "Liegt jetzt am Mittwoch um vier, das Training fängt erst um sechs an.",
  },
  {
    kind: "whole",
    name: "an answer that is no (Spanish)",
    asked: ["¿Ha contestado Marcos? Y si no, ¿cuándo le escribí?"],
    reply: "Todavía no. Le escribiste el lunes por la tarde.",
  },
  {
    kind: "whole",
    name: "a finished list and a remark",
    asked: ["List the birthdays in January and who I still owe a present."],
    reply:
      "Ines on the 9th and Theo on the 22nd. You owe Theo one, Ines's is wrapped already. He mentioned wanting a head torch.",
  },
];

export const REPLY_CASES: readonly ReplyCase[] = [
  ...tuning.map((one) => Object.assign({ group: "tuning" as const }, one)),
  ...held.map((one) => Object.assign({ group: "held" as const }, one)),
];
