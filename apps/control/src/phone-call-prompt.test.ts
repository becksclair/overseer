import { loadBundledPersonas } from "@overseer/personas";
import { expect, test } from "bun:test";
import {
  buildExternalPublicPhoneInstructions,
  buildPhoneCallContextBlock,
  loadSkyphoneSkills,
} from "./phone-call-prompt.ts";

test.each(["en", "es-ES", "it-IT"] as const)(
  "only a call she placed says a code that was sent for it (%s)",
  (locale) => {
    const { given, kept } = {
      en: { given: "Then say it, or key it in", kept: "stay there" },
      "es-ES": { given: "Después dilo, o márcalo", kept: "no salen de ahí" },
      "it-IT": { given: "Poi dillo, o digitalo", kept: "restano lì" },
    }[locale];
    const context = (callDirection: "inbound" | "outbound", goalCall: boolean) =>
      buildPhoneCallContextBlock({ callDirection, goalCall, locale, allowOwnerEscalation: false });

    for (const goalCall of [false, true]) {
      expect(context("outbound", goalCall)).toContain(given);
      expect(context("outbound", goalCall)).not.toContain(kept);
    }
    expect(context("inbound", false)).toContain(kept);
    expect(context("inbound", false)).not.toContain(given);
  },
);

test.each([
  {
    locale: "en",
    told: [
      "or takes you for her, does not know whom they have reached until you tell them",
      "you can say who you are, that you answer for her and that you can help",
      "you look after the matter for her",
    ],
  },
  {
    locale: "es-ES",
    told: [
      "o te toma por ella, no sabe con quién habla hasta que se lo dices",
      "le puedes decir quién eres, que atiendes por ella y que puedes ayudar",
      "te ocupas del asunto por ella",
    ],
  },
  {
    locale: "it-IT",
    told: [
      "o ti prende per lei, non sa con chi sta parlando finché non glielo dici",
      "puoi dire chi sei, che rispondi per lei e che puoi aiutare tu",
      "te ne occupi per lei",
    ],
  },
] as const)("only on a call that came in she says for whom she answers ($locale)", (one) => {
  const { locale, told } = one;
  const context = (callDirection: "inbound" | "outbound", goalCall = false) =>
    buildPhoneCallContextBlock({ callDirection, goalCall, locale, allowOwnerEscalation: false });
  for (const words of told) {
    expect(context("inbound")).toContain(words);
    for (const goalCall of [false, true])
      expect(context("outbound", goalCall)).not.toContain(words);
  }
});

test.each([
  [
    "en",
    /also where the (errand|brief) does not mention it/,
    "should tell her what stayed unanswered",
  ],
  ["es-ES", /también si el encargo no lo nombra/, "debería decirle qué ha quedado sin respuesta"],
  [
    "it-IT",
    /anche se la commissione non lo nomina/,
    "dovrebbe dirle cosa è rimasto senza risposta",
  ],
] as const)(
  "what they ask on a call she placed is looked up, and else can go to the owner (%s)",
  (locale, lookedUp, passedOn) => {
    const context = (
      callDirection: "inbound" | "outbound",
      other: { goalCall?: boolean; isWithheld?: boolean; allowOwnerEscalation?: boolean } = {},
    ) =>
      buildPhoneCallContextBlock({ callDirection, locale, allowOwnerEscalation: true, ...other });
    expect(context("outbound")).toMatch(lookedUp);
    expect(context("outbound", { goalCall: true })).toMatch(lookedUp);
    expect(context("outbound")).toContain(passedOn);
    // Somebody who rings has their own words for it. A goal writes its own report, and one that is
    // withheld has nothing of what was said.
    expect(context("inbound")).not.toContain(passedOn);
    expect(context("outbound", { goalCall: true })).not.toContain(passedOn);
    expect(context("outbound", { isWithheld: true })).not.toContain(passedOn);
    // A call that only says a decision is waiting takes nothing along and gets no report.
    expect(context("outbound", { allowOwnerEscalation: false })).not.toContain(passedOn);
    expect(context("outbound", { allowOwnerEscalation: false })).not.toMatch(lookedUp);
  },
);

test.each([
  ["en", "to hang up cleanly", "collect every missing answer", "Once is enough"],
  ["es-ES", "para colgar bien", "reúne todas las respuestas", "Con una vez basta"],
  ["it-IT", "per chiudere bene", "tutte le risposte che mancano", "Una volta basta"],
] as const)(
  "the controls of a call and what to do when somebody rings back are in its language (%s)",
  (locale, controls, callback, readBack) => {
    const contextFor = (isForVoice: boolean) =>
      buildPhoneCallContextBlock({
        isForVoice,
        callDirection: "inbound",
        locale,
        allowOwnerEscalation: false,
        inboundCallbackHint: "The hint",
      });
    const context = contextFor(true);
    expect(context).toContain(readBack);
    // The work does not hear whether she has read it back, so it would only ask for it again.
    expect(contextFor(false)).not.toContain(readBack);
    expect(context).toContain(controls);
    expect(context.includes("On a return call")).toBe(locale === "en");
    expect(context.includes("Phone call controls available")).toBe(locale === "en");
    expect(context).toContain(callback);
  },
);

test.each([
  {
    locale: "en",
    persona: "kate-public",
    offers: ["for a parcel too", "take a message for Rebecca", "unless it is written in one of"],
    parcels: "Rebecca's email and notes may show which parcel is expected",
    asks: "you can ask meanwhile",
    leaves: "that they let you choose is hers to choose",
    settles: "The caller knows what happens if nobody chooses now",
  },
  {
    locale: "es-ES",
    persona: "marta-public",
    offers: ["también por un paquete", "tomar un recado para Rebecca", "salvo que esté escrito"],
    parcels: "En el correo y las notas de Rebecca puede estar qué paquete se espera",
    asks: "se lo puedes preguntar mientras tanto",
    leaves: "que te den a elegir le toca elegirlo a ella",
    settles: "Quien llama sabe qué pasa si ahora nadie elige",
  },
  {
    locale: "it-IT",
    persona: "renata-public",
    offers: ["anche per un pacco", "un messaggio per Rebecca", "a meno che non sia scritto"],
    parcels: "Nella posta e nelle note di Rebecca può esserci quale pacco si aspetta",
    asks: "puoi chiederglielo intanto",
    leaves: "che ti fanno scegliere li sceglie lei",
    settles: "Chi chiama sa che cosa succede se adesso nessuno sceglie",
  },
] as const)(
  "whoever rings without a known matter is offered what she can do, and no place that nobody named ($locale)",
  async ({ persona, offers, parcels, asks, leaves, settles }) => {
    const skyphoneSkills = await loadSkyphoneSkills();
    const given = (callDirection: "inbound" | "outbound") =>
      buildExternalPublicPhoneInstructions({
        persona: loadBundledPersonas().get(persona),
        phoneLine: { martaSurname: "", kateSurname: "" },
        callDirection,
        skyphoneSkills,
        allowOwnerEscalation: false,
      }).instructions;
    // What only the caller knows need not wait for the check, and a choice of the owner's stays theirs.
    for (const words of [...offers, asks, leaves, settles]) {
      expect(given("inbound")).toContain(words);
      expect(given("outbound")).not.toContain(words);
    }
    expect(given("inbound")).toContain(parcels);
    // Told that she can offer a porter's lodge, she did, though nobody had said that there is one.
    expect(given("inbound")).not.toMatch(/porter[ií]a|portineria|porter's lodge|concierge/iu);
  },
);

test.each([
  {
    locale: "en",
    persona: "kate-public",
    tells: "such as where a parcel may be left or when Rebecca is in",
    home: "when she is available or at home: that you can say",
    waits: "Only the address and what opens the door wait until",
    asked: "that comes up only if they ask for it",
  },
  {
    locale: "es-ES",
    persona: "marta-public",
    tells: "como dónde se puede dejar un paquete o cuándo está Rebecca en casa",
    home: "es cuándo puede o cuándo está en casa, y eso sí lo puedes decir",
    waits: "Solo la dirección y lo que abre la puerta esperan a que",
    asked: "eso sale solo si lo pide",
  },
  {
    locale: "it-IT",
    persona: "renata-public",
    tells: "come dove si può lasciare un pacco o quando Rebecca è in casa",
    home: "quando può o quando è in casa, e questo puoi dirlo",
    waits: "Solo l'indirizzo e quello che apre il portone aspettano che",
    asked: "se ne parla solo se lo chiede",
  },
] as const)(
  "a courier is told what the delivery needs, and hears of a limit only when it is reached ($locale)",
  async ({ persona, tells, home, waits, asked }) => {
    const skyphoneSkills = await loadSkyphoneSkills();
    for (const courierCheckAvailable of [false, true]) {
      const { instructions } = buildExternalPublicPhoneInstructions({
        persona: loadBundledPersonas().get(persona),
        phoneLine: { martaSurname: "", kateSurname: "" },
        callDirection: "inbound",
        skyphoneSkills,
        allowOwnerEscalation: false,
        courierCheckAvailable,
      });
      // Her persona may not forbid what the rules of the call allow.
      for (const words of [tells, home, waits, asked])
        expect(instructions.split(words)).toHaveLength(2);
    }
  },
);
