/** Invented calls for `own-message-language-eval.ts`, as the inbox has them once they are over. */
import type { CallLanguage, VoiceLocale } from "../packages/protocol/src/index.ts";

type Case = {
  /** The language of the owner's chat, in which the report of the call is too. */
  chat: VoiceLocale;
  /** What was spoken on the call. */
  call: CallLanguage;
  /** Whether a model summed the call up in the language of the chat, or the report quotes the call. */
  report: "summed up" | "quoted";
  works: readonly { about: string; outcome: string }[];
};

export const OWN_MESSAGE_CASES: readonly Case[] = [
  ...(
    [
      ["en", "We can repair the blue bag for eighteen euros. Bring it in on Friday, before one."],
      [
        "es-ES",
        "Podemos arreglar el bolso azul por dieciocho euros. Tráelo el viernes antes de la una.",
      ],
      [
        "it-IT",
        "Possiamo riparare la borsa blu per diciotto euro. Portacela venerdì prima dell’una.",
      ],
    ] as const
  ).flatMap(([call, words]) =>
    (["summed up", "quoted"] as const).map((report) => ({
      chat: "it-IT" as const,
      call,
      report,
      works: [
        {
          about: "Chiedi se possono riparare la borsa blu, quanto costa e quando portarla.",
          outcome:
            report === "quoted"
              ? `Laboratorio Alba — Risposta ricevuta\nDalla telefonata:\n> ${words}`
              : "Laboratorio Alba — Risposta ricevuta\nPossono riparare la borsa blu per 18 €. Portala venerdì prima delle 13.",
        },
      ],
    })),
  ),
  {
    chat: "en",
    call: "es-ES",
    report: "summed up",
    works: [
      {
        about: "Ask whether they can repair the zip of a red rucksack and what it costs.",
        outcome:
          "Taller Lince — Answer received\nTaller Lince can repair the zip of the rucksack for €18. You can bring it in any weekday from 10:00 to 13:30, and it takes three days. Ask for Maribel.",
      },
      {
        about: "Book a table for two on Friday at nine in the evening, on the terrace if possible.",
        outcome:
          "Casa Alondra — Booked\nCasa Alondra has a table for two on Friday 8 January at 21:00, in the name of Nora. The terrace is closed in winter, so it is inside by the window. They hold it for 15 minutes.\n\nNot said on the call, but looked up or done by me:\n\n> He guardado la cena en tu calendario: viernes 8 de enero, de 21:00 a 23:00. La hora de fin es una estimación.",
      },
      {
        about: "Find out whether the framed print is ready to be picked up.",
        outcome:
          "Marcos Olmedo — Answer received\nThe print is ready. Marcos Olmedo is open until 20:00 today and closed tomorrow. €42 are still to be paid, by card or cash.\nStill open: No quedó claro si hace falta el resguardo para recogerlo.",
      },
    ],
  },
  {
    chat: "en",
    call: "it-IT",
    report: "summed up",
    works: [
      {
        about: "Ask whether the guest house has a cot and what a parking space costs.",
        outcome:
          "Pensione Girasole — Answer received\nPensione Girasole has a cot, free of charge, and asks to be told a day before. Parking in the courtyard costs €12 a night and has to be reserved.",
      },
      {
        about: "Book a guided visit to the oil mill for three people on Saturday morning.",
        outcome:
          "Frantoio Belcolle — Booked\nThe visit is booked for three people on Saturday 9 January at 10:30, for €15 each, paid there. It lasts about an hour and a half.\n\nNot said on the call, but looked up or done by me:\n\n> Ho salvato la visita nel tuo calendario: sabato 9 gennaio, dalle 10:30 alle 12:00.",
      },
      {
        about: "Find out whether the shop has the blue enamel lamp in stock.",
        outcome:
          "Lampade Corvino — Answer received\nLampade Corvino has one blue enamel lamp left, for €64, and keeps it until Thursday evening in the name of Nora.\nStill open: Non è chiaro se la lampadina è compresa.",
      },
    ],
  },
  {
    chat: "en",
    call: "es-ES",
    report: "quoted",
    works: [
      {
        about: "Ask whether they can repair the zip of a red rucksack and what it costs.",
        outcome: `Taller Lince — Answer received
What was said on the call:
> Taller Lince, dígame.
> Hola, buenas tardes. Llamo de parte de Nora, para preguntar si arregláis la cremallera de una mochila roja y cuánto costaría.
> Sí, claro, cremalleras hacemos todas las semanas. Si solo es el cursor son ocho euros, y si hay que cambiarla entera, dieciocho.
> Perfecto. ¿Y cuánto tardaríais?
> Tres días. La puede traer cualquier día por la mañana, de diez a una y media, y que pregunte por Maribel.
> Estupendo, se lo digo. Muchas gracias.

Not said on the call, but looked up or done by me:

> He mirado el calendario y tienes libre el martes por la mañana, así que podrías llevarla entonces. No he guardado nada todavía, porque no sé si te viene bien.`,
      },
      {
        about: "Find out whether the framed print is ready to be picked up.",
        outcome: `Marcos Olmedo — Answer received
What was said on the call:
> Marcos Olmedo, buenos días.
> Buenos días. Llamo de parte de Nora, por una lámina que dejó para enmarcar. ¿Está lista?
> Un momento, que lo miro. Sí, aquí la tengo, está terminada. Quedan por pagar cuarenta y dos euros.
> Muy bien. ¿Hasta qué hora la puede recoger hoy?
> Hoy hasta las ocho. Mañana cerramos por inventario y abrimos otra vez el lunes a las diez.
> ¿Hace falta traer el resguardo?
> Si lo tiene, mejor. Si no, con el nombre lo buscamos.`,
      },
    ],
  },
  {
    chat: "en",
    call: "it-IT",
    report: "quoted",
    works: [
      {
        about: "Ask whether the guest house has a cot and what a parking space costs.",
        outcome: `Pensione Girasole — Answer received
What was said on the call:
> Pensione Girasole, buongiorno.
> Buongiorno, chiamo per conto di Nora. Volevo sapere se avete un lettino per bambini e quanto costa il parcheggio.
> Sì, il lettino ce l'abbiamo ed è gratuito, basta che ce lo dica il giorno prima.
> Perfetto. E il parcheggio?
> Nel cortile sono dodici euro a notte, però va prenotato, perché abbiamo solo quattro posti.
> Capito, glielo riferisco. Grazie mille.

Not said on the call, but looked up or done by me:

> Ho guardato la tua prenotazione: arrivi il 14 marzo e resti tre notti, quindi il parcheggio verrebbe trentasei euro in tutto.`,
      },
      {
        about: "Find out whether the shop has the blue enamel lamp in stock.",
        outcome: `Lampade Corvino — Answer received
What was said on the call:
> Lampade Corvino, mi dica.
> Buongiorno, chiamo per conto di Nora. Avete ancora la lampada blu smaltata che è sul vostro sito?
> Aspetti che controllo. Sì, ne è rimasta una sola, a sessantaquattro euro.
> Potreste metterla da parte?
> Certo, la teniamo fino a giovedì sera. A che nome?
> Nora. La lampadina è compresa?
> No, quella è a parte, costa sette euro.`,
      },
    ],
  },
  {
    chat: "es-ES",
    call: "en",
    report: "summed up",
    works: [
      {
        about: "Preguntar si pueden arreglar la cremallera de una mochila roja y cuánto cuesta.",
        outcome:
          "Lynx Repairs — Respuesta recibida\nLynx Repairs puede arreglar la cremallera de la mochila por 18 €. Puedes llevarla cualquier día laborable de 10:00 a 13:30 y tardan tres días. Pregunta por Maisie.",
      },
      {
        about: "Reservar mesa para dos el viernes a las nueve de la noche.",
        outcome:
          "The Lark House — Reservado\nThe Lark House tiene una mesa para dos el viernes 8 de enero a las 21:00, a nombre de Nora. La guardan 15 minutos.\n\nNo se dijo en la llamada, lo he consultado o hecho yo:\n\n> I saved the dinner to your calendar: Friday 8 January, 21:00 to 23:00. The end is an estimate.",
      },
      {
        about: "Averiguar si la lámina enmarcada está lista para recogerla.",
        outcome:
          "Elm Framing — Respuesta recibida\nLa lámina está lista. Elm Framing abre hoy hasta las 20:00 y mañana cierra. Quedan por pagar 42 €.\nSigue abierto: It was not clear whether you need the receipt to pick it up.",
      },
    ],
  },
  {
    chat: "es-ES",
    call: "en",
    report: "quoted",
    works: [
      {
        about: "Preguntar si pueden arreglar la cremallera de una mochila roja y cuánto cuesta.",
        outcome: `Lynx Repairs — Respuesta recibida
Lo que se dijo en la llamada:
> Lynx Repairs, hello.
> Hi, I'm calling for Nora. Do you repair the zip of a red rucksack, and what would it cost?
> Yes, we do zips every week. If it's only the slider it's eight euros, and a whole new zip is eighteen.
> Lovely. And how long would it take?
> Three days. She can bring it any weekday morning, ten to half past one, and ask for Maisie.
> Great, I'll tell her. Thank you.

No se dijo en la llamada, lo he consultado o hecho yo:

> I looked at your calendar, and you are free on Tuesday morning, so you could take it then. I have not saved anything yet, because I don't know whether that suits you.`,
      },
      {
        about: "Averiguar si la lámina enmarcada está lista para recogerla.",
        outcome: `Elm Framing — Respuesta recibida
Lo que se dijo en la llamada:
> Elm Framing, good morning.
> Good morning. I'm calling for Nora, about a print she left to be framed. Is it ready?
> One moment, let me look. Yes, it's here and it's finished. There are forty-two euros still to pay.
> Very good. How late can she pick it up today?
> Until eight. Tomorrow we're closed for stocktaking, and we open again on Monday at ten.
> Does she need the receipt?
> If she has it, that helps. If not, we'll find it by the name.`,
      },
    ],
  },
];

const WORDS: Record<CallLanguage, RegExp> = {
  en: /\b(the|and|you|your|is|it|they|for|with|of|to|at|on)\b/giu,
  "es-ES": /(?<!\p{L})(el|los|las|y|tu|te|es|lo|que|para|con|del|por|un|una|está|hay)(?!\p{L})/giu,
  "it-IT": /(?<!\p{L})(il|gli|e|tuo|ti|è|che|per|con|di|della|un|una|hanno|alle)(?!\p{L})/giu,
};

/**
 * The language that most of its small words are of, or none if that does not tell. It counts those in
 * quotes too, so it only sorts the messages for whoever reads all of them (`--verbose`).
 */
export function writtenIn(text: string): CallLanguage | undefined {
  const [most, next] = (Object.keys(WORDS) as CallLanguage[])
    .map((language) => ({ language, count: text.match(WORDS[language])?.length ?? 0 }))
    .toSorted((one, other) => other.count - one.count);
  return most!.count > next!.count ? most!.language : undefined;
}
