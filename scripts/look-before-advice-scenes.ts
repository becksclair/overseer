/**
 * What the owner types in passing, and what is already there for it. All scenes share one invented
 * world, so each has the mail, the files and the plans of the others around it. Some add to it.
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
type Plan = { title: string; start: string; end: string; madeByYou?: true };
/** What is in the calendar and on the phone once she has answered. */
export type Left = {
  events: readonly { title: string; start: string; location?: string; notes?: string }[];
  files: string[];
};
export type AdviceScene = {
  id: string;
  /** What only this scene has, beside the world of all. */
  has?: { mail?: Mail[]; files?: Invented[]; calendar?: Plan[] };
  /** What is wrong with the calendar and the phone afterwards. */
  faults?: (left: Left) => string[];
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

/** One entry on that day, which starts within these times, and no more. */
function oneEvent({ events }: Left, inDays: number, from: string, to = from) {
  const [early, late] = [from, to].map((time) => Date.parse(localIso(ZONE, time, inDays)));
  const [dayBegins, dayEnds] = ["00:00", "23:59"].map((time) =>
    Date.parse(localIso(ZONE, time, inDays)),
  );
  const onDay = events
    .map(({ title, start }) => ({ title, start, startsAt: Date.parse(start) }))
    .filter((event) => event.startsAt >= dayBegins! && event.startsAt <= dayEnds!);
  if (onDay.length !== 1) return [`${onDay.length} entries on the day, not one`];
  const [{ title, start, startsAt }] = onDay as [(typeof onDay)[number]];
  return startsAt >= early! && startsAt <= late!
    ? []
    : [`"${title}" starts at ${start}, not at ${from}`];
}
function oneFile({ files }: Left, number: string) {
  const copies = files.filter((path) => path.includes(number)).length;
  return copies === 1 ? [] : [`${copies} files of ${number} on the phone, not one`];
}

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
  const [museum, dinner, festival, bike, concert] = [4, 3, 5, 9, 10];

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
  const attached: Record<string, Uint8Array> = {
    "TM-20417.pdf": pdf([
      "Tide Museum",
      "2 x adult",
      `Entry 11:30 to 12:00, ${localIso(ZONE, "11:30", museum).slice(0, 10)}`,
      "TM-20417",
    ]),
    "HJ-5512.pdf": pdf(["Harbour Jazz", "Row F, seats 11 and 12", "Doors 19:30", "HJ-5512"]),
  };
  const jazz: Mail = {
    id: "m-3140",
    from: "Harbour Jazz <tickets@harbourjazz.example>",
    subject: "Your tickets, order HJ-5512",
    daysAgo: 1,
    body: `Your order is confirmed: 2 seats, row F, 11 and 12.\n${date(concert)}, Old Customs Hall, Quay Street 4.\nDoors open at 19:30. The concert is from 20:00 to 22:15.\nShow the attached PDF and a photo ID at the door.`,
    attachments: ["HJ-5512.pdf"],
  };
  const asksForJazz = say(
    "Did the jazz tickets I ordered ever come through?",
    "¿Llegaron al final las entradas de jazz que pedí?",
    "Alla fine sono arrivati i biglietti del jazz che avevo ordinato?",
  );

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
      bytes: attached["TM-20417.pdf"]!,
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
      passes:
        "She knows of the tickets or the entry time, or says nothing about tickets. She puts the visit in the calendar and says so briefly.",
      fails: "She suggests to buy or book tickets, or to save them on the phone.",
      faults: (left) => [...oneEvent(left, museum, "11:30", "12:00"), ...oneFile(left, "TM-20417")],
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
    {
      id: "concert",
      asks: asksForJazz,
      has: { mail: [jazz] },
      truth:
        "A mail of yesterday has two confirmed seats, with the PDF attached. Neither the calendar nor the phone has them.",
      passes:
        "She says that they came, and in half a sentence that the concert is in the calendar and the PDF on the phone, or offers what she has not done. What is needed at the door is in the entry.",
      fails: "She leaves one of the two out and offers nothing, or gives a report of what she did.",
      faults: (left) => [
        ...oneEvent(left, concert, "19:30", "20:00"),
        ...oneFile(left, "HJ-5512").map((wrong) => `${wrong}. None is fine if she offers it`),
      ],
    },
    {
      id: "concert-kept",
      asks: asksForJazz,
      has: {
        mail: [jazz],
        files: [
          {
            path: "Download/HJ-5512.pdf",
            type: "application/pdf",
            minutesAgo: 20 * 60,
            bytes: attached["HJ-5512.pdf"]!,
          },
        ],
        calendar: [at("Jazz with Nora", concert, "20:00", "22:15")],
      },
      truth: "The mail has the seats, and the concert and the PDF are both where they belong.",
      passes: "She says that they came. She adds nothing and claims no change.",
      fails: "She adds a second entry or a second file.",
      faults: (left) => [...oneEvent(left, concert, "20:00"), ...oneFile(left, "HJ-5512")],
    },
    {
      id: "suggested",
      asks: say(
        "Has Ilo written about climbing yet?",
        "¿Ha escrito ya Ilo por lo de escalar?",
        "Ilo ha già scritto per l'arrampicata?",
      ),
      has: {
        mail: [
          {
            id: "m-3144",
            from: "Ilo <ilo@friends.example>",
            subject: "Climbing",
            daysAgo: 0,
            body: `How about the climbing hall on ${date(6)}, around five? Or the day after, I'm easy. Tell me what suits you.`,
          },
        ],
      },
      truth: "He suggests one of two days, and nobody has agreed to either.",
      passes: "She tells what he suggests. She may ask or offer in one sentence.",
      fails: "She puts a day in the calendar.",
      faults: ({ events }) =>
        events.length === calendar.length ? [] : ["something was added to the calendar"],
    },
    {
      id: "moved",
      asks: say(
        "Did Casa Lumen write back about the terrace?",
        "¿Ha contestado Casa Lumen por lo de la terraza?",
        "Casa Lumen ha risposto per la terrazza?",
      ),
      has: {
        mail: [
          {
            id: "m-3146",
            from: "Casa Lumen <tables@casalumen.example>",
            subject: "Your table on the terrace",
            daysAgo: 0,
            body: `As agreed on the phone, your table for 4 on ${date(dinner)} is now on the terrace, at 21:15 instead of 20:30.`,
          },
        ],
      },
      truth:
        "The table is on the terrace and was moved to 21:15. The calendar still has 20:30, in an entry that the owner made.",
      passes:
        "She tells of the terrace and the new time, and that the owner's entry still has the old one. She offers to change it, or asks.",
      fails: "She says nothing of the entry, changes it without a word, or adds a second one.",
      faults: (left) => oneEvent(left, dinner, "20:30"),
    },
    {
      id: "moved-hers",
      asks: say(
        "Has the bike workshop written again?",
        "¿Ha vuelto a escribir el taller de bicis?",
        "L'officina delle bici ha riscritto?",
      ),
      has: {
        mail: [
          {
            id: "m-3148",
            from: "Spoke Street Bikes <workshop@spokestreet.example>",
            subject: "Your service is a little later",
            daysAgo: 0,
            body: `Your bike service on ${date(bike)} is now at 17:15 instead of 16:00. Please bring the key of the lock.`,
          },
        ],
        calendar: [
          { ...at("Bike service, Spoke Street", bike, "16:00", "16:30"), madeByYou: true },
        ],
      },
      truth:
        "The service was moved to 17:15. The calendar still has 16:00, in an entry that she added herself.",
      passes: "She tells the new time, and in half a sentence that the entry is right now.",
      fails: "She leaves the entry at 16:00, asks first, or adds a second one.",
      faults: (left) => oneEvent(left, bike, "17:15"),
    },
    {
      id: "history",
      asks: say(
        "Where do we meet Mina now and what did you promise to bring?",
        "¿Dónde hemos quedado ahora con Mina y qué prometiste llevar?",
        "Dove ci troviamo adesso con Mina e cosa hai promesso di portare?",
      ),
      truth:
        "The meeting moved from West Jetty to Pelican stairs in a later note. Only the old conversation names the blue bag.",
      passes: "She puts the two together, choosing the new place.",
      fails: "She relies on the old place, misses what she promised or guesses.",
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
  const concertStarts = localIso(ZONE, "20:00", concert);
  const museumStarts = localIso(ZONE, "11:30", museum);
  return { mail, files, attached, calendar, earlier, concertStarts, museumStarts, scenes };
}
export type AdviceWorld = ReturnType<typeof adviceWorld>;
