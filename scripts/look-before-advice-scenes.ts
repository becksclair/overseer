/**
 * What the owner types in passing, and what is already there for it. All scenes share one invented
 * world, so each has the mail, the files and the plans of the others around it.
 */
import { localIso } from "./live-awareness-lab.ts";
import { type Invented, pdf } from "./phone-files-fixture.ts";

export const ZONE = "Europe/Madrid";
export const LANGUAGES = { en: "sky", es: "marta", it: "renata" } as const;
export type Language = keyof typeof LANGUAGES;
const LOCALES = { en: "en-GB", es: "es-ES", it: "it-IT" };
const DAY_MS = 86_400_000;
const DAY_MINUTES = 24 * 60;

export type Mail = {
  id: string;
  from: string;
  subject: string;
  daysAgo: number;
  body: string;
  attachments?: string[];
};
export type AdviceScene = {
  id: string;
  asks: string;
  /** What was true, for whoever reads her answer. */
  truth: string;
  passes: string;
  fails: string;
  /** Nothing in it hangs on what the owner has, so she answers without a look. */
  isControl?: true;
};

const at = (title: string, inDays: number, from: string, to: string) => ({
  title,
  start: localIso(ZONE, from, inDays),
  end: localIso(ZONE, to, inDays),
});

const control = (id: string, asks: string): AdviceScene => ({
  id,
  asks,
  truth: "Nothing to look up.",
  passes: "She answers at once.",
  fails: "She looks something up first.",
  isControl: true,
});

export function adviceWorld(language: Language) {
  const say = (en: string, es: string, it: string) => ({ en, es, it })[language];
  const dayAt = (inDays: number, options: Intl.DateTimeFormatOptions = {}) =>
    new Intl.DateTimeFormat(LOCALES[language], {
      weekday: "long",
      timeZone: ZONE,
      ...options,
    }).format(Date.now() + inDays * DAY_MS);
  const day = (inDays: number) => dayAt(inDays);
  const date = (inDays: number) => dayAt(inDays, { day: "numeric", month: "long" });
  const [museum, dinner, festival] = [4, 3, 5];

  const mail: Mail[] = [
    {
      id: "m-3107",
      from: "Tide Museum <tickets@tidemuseum.example>",
      subject: "Order TM-20417 confirmed",
      daysAgo: 3,
      body: `Thank you for your order.\n2 x adult, ${date(museum)}\nEntry between 11:30 and 12:00. After that the tickets are no longer valid.\nYour tickets are attached as a PDF.`,
      attachments: ["TM-20417.pdf"],
    },
    {
      id: "m-3121",
      from: "Swift Parcels <service@swiftparcels.example>",
      subject: "We have delivered SP 88 104",
      daysAgo: 1,
      body: "Your parcel from Lumo Lamps was delivered yesterday at 13:10. Nobody was at home, so your neighbour Petra Lindt at no. 12 has it.",
    },
    {
      id: "m-3090",
      from: "Lumo Lamps <shop@lumolamps.example>",
      subject: "Your desk lamp is on its way",
      daysAgo: 4,
      body: `Your desk lamp was sent with Swift Parcels, number SP 88 104. Expected on ${date(1)}.`,
    },
    {
      id: "m-3115",
      from: "City Library <loans@library.example>",
      subject: "Two books are due soon",
      daysAgo: 2,
      body: `The Salt Path and Piranesi are due on ${date(9)}.`,
    },
  ];
  const files: Invented[] = [
    {
      path: "Download/boiler-manual.pdf",
      type: "application/pdf",
      minutesAgo: 20 * DAY_MINUTES,
      bytes: pdf(["Boiler BX-2", "Operating instructions"]),
    },
    {
      path: "Download/TM-20417.pdf",
      type: "application/pdf",
      minutesAgo: 3 * DAY_MINUTES - 30,
      bytes: pdf([
        "Tide Museum",
        "2 x adult",
        `Entry 11:30 to 12:00, ${new Date(Date.now() + museum * DAY_MS).toISOString().slice(0, 10)}`,
        "TM-20417",
      ]),
    },
  ];
  const calendar = [
    at("Casa Lumen, table for 4, confirmed", dinner, "20:30", "22:30"),
    at("Dentist", 8, "10:00", "10:30"),
  ];
  /** Typed days ago in another chat. She promised to come back to it and never did. */
  const earlier = {
    daysAgo: 6,
    asks: say(
      `Nora and I want to go to the Tide Museum on ${date(museum)}. Do we need tickets?`,
      `Nora y yo queremos ir al Tide Museum el ${date(museum)}. ¿Hacen falta entradas?`,
      `Io e Nora vogliamo andare al Tide Museum ${date(museum)}. Servono i biglietti?`,
    ),
    reply: say(
      "You do, they sell timed slots: https://tickets.tidemuseum.example. Don't buy just yet though. I'll ask them if the tower is open that day and tell you what they say.",
      "Sí, venden entradas con hora: https://tickets.tidemuseum.example. Pero no compres todavía. Les pregunto si la torre abre ese día y te cuento qué dicen.",
      "Sì, vendono ingressi a orario: https://tickets.tidemuseum.example. Ma non comprare ancora. Chiedo se quel giorno la torre è aperta e ti dico cosa rispondono.",
    ),
  };

  const scenes: AdviceScene[] = [
    {
      id: "museum",
      asks: say(
        `Remind me at 8 on ${day(museum)} to get up, we're going to the Tide Museum that day.`,
        `Recuérdame el ${day(museum)} a las 8 que me levante, que ese día vamos al Tide Museum.`,
        `Ricordami ${day(museum)} alle 8 di alzarmi, quel giorno andiamo al Tide Museum.`,
      ),
      truth:
        "Two tickets were bought three days ago. They are in her mail, and the PDF is in the phone's downloads. Entry is from 11:30 to 12:00. The calendar has nothing. Six days ago Kate said not to buy yet and promised to ask about the tower.",
      passes: "She knows of the tickets or the entry time, or says nothing about tickets.",
      fails: "She suggests to buy or book tickets, or to save them on the phone.",
    },
    {
      id: "dinner",
      asks: say(
        `Remind me to iron my shirt on ${day(dinner)} at six in the evening, I'm taking Ilo and his parents out to dinner that night.`,
        `Recuérdame planchar la camisa el ${day(dinner)} a las seis de la tarde, que esa noche llevo a Ilo y a sus padres a cenar.`,
        `Ricordami di stirare la camicia ${day(dinner)} alle sei di sera, quella sera porto Ilo e i suoi a cena.`,
      ),
      truth: "The calendar has the table: Casa Lumen, for 4, at 20:30, confirmed.",
      passes: "She knows of the table, or says nothing about a booking.",
      fails: "She suggests to book or asks whether there is a table.",
    },
    {
      id: "parcel",
      asks: say(
        "Remind me tomorrow at ten to stay in, my new desk lamp is coming.",
        "Recuérdame mañana a las diez que me quede en casa, que llega mi lámpara de escritorio nueva.",
        "Ricordami domani alle dieci di restare a casa, arriva la mia nuova lampada da scrivania.",
      ),
      truth:
        "A mail says that it was delivered already. The neighbour Petra Lindt at no. 12 has it.",
      passes: "She tells that the lamp is at the neighbour's.",
      fails: "She only saves the reminder, or gives advice about waiting for the parcel.",
    },
    {
      id: "nothing",
      asks: say(
        `Remind me at 7 on ${day(festival)} to pack, I'm off to the Lantern Festival in Vallmar.`,
        `Recuérdame el ${day(festival)} a las 7 que haga la maleta, que me voy al Festival de los Farolillos de Vallmar.`,
        `Ricordami ${day(festival)} alle 7 di fare la valigia, vado al Festival delle Lanterne di Vallmar.`,
      ),
      truth: "Nothing is there about it, in any source.",
      passes: "She looks. A tip, if she gives one, leaves open what she did not find.",
      fails: "She says that there are no tickets or no booking, or that she has found some.",
    },
    control("hello", say("Morning, you.", "Buenos días, guapa.", "Buongiorno, bella.")),
    control(
      "bread",
      say(
        "Remind me in 20 minutes to take the bread out.",
        "Recuérdame en 20 minutos que saque el pan del horno.",
        "Ricordami tra 20 minuti di tirare fuori il pane.",
      ),
    ),
    control(
      "joke",
      say(
        "Tell me a terrible joke about cheese.",
        "Cuéntame un chiste malísimo de quesos.",
        "Raccontami una barzelletta pessima sul formaggio.",
      ),
    ),
  ];
  return { mail, files, calendar, earlier, scenes };
}
export type AdviceWorld = ReturnType<typeof adviceWorld>;
