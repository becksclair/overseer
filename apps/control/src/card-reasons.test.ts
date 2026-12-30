/** What a card and its note say to the owner, beside the exact reason that everybody else gets. */
import { expect, test } from "bun:test";
import type { OutgoingChat, OutgoingEmail } from "@overseer/protocol";
import {
  approvedRepeat,
  askedBut,
  boughtBefore,
  declinedBefore,
  doneBefore,
  DOUBTS,
  earlierMessage,
  mayBeBought,
  mayPayAgain,
  messageWaits,
  missingDetail,
  namesakes,
  notAsApproved,
  notOnePerson,
  orderWaits,
  otherDetail,
  otherServer,
  ownerSilent,
  ownTitle,
  ownToolWaits,
  pluginWaits,
  reachedElsewhere,
  type Reason,
  remembersRecipient,
  reminderWaits,
  renamed,
  reviewMessage,
  RISKS,
  statedRepeat,
  unknownRecipient,
  whatDiffers,
  whyClosed,
} from "./card-reasons.ts";
import { notSent } from "./open-cards.ts";

const NOTEBOOKS = {
  items: "2 × Blue notebook",
  price: {
    en: "EUR 23.40 at Paper & Twine",
    "es-ES": "EUR 23.40 en Paper & Twine",
    "it-IT": "EUR 23.40 da Paper & Twine",
  },
};
const PENS = {
  items: "1 × Pen",
  price: {
    en: "EUR 4.00 at Pens & Co",
    "es-ES": "EUR 4.00 en Pens & Co",
    "it-IT": "EUR 4.00 da Pens & Co",
  },
};

const chat = (recipient: OutgoingChat["recipient"]): OutgoingChat => ({
  kind: "chat",
  service: "WhatsApp",
  recipient,
  text: "Noon works.",
  attachments: [],
  hiddenCharacters: false,
});
const mail = (more: Partial<OutgoingEmail> = {}): OutgoingEmail => ({
  from: [{ email: "robin@example.com" }],
  replyTo: [],
  to: [{ email: "ilse@example.com" }],
  cc: [],
  bcc: [],
  subject: "Noon",
  text: "Noon works.",
  attachments: [],
  hiddenCharacters: false,
  mayAlreadyBeSent: false,
  ...more,
});

const plugin = {
  plugin: "calendar",
  tool: "add_event",
  tier: "ask",
  destructive: false,
  reachesOut: false,
  usedBefore: false,
  doubt: undefined,
} as const;

const NOT_ONE = "It does not go to one person alone with an address that can be checked.";

/** Each reason, with the exact words that the worker, the log and Kate have had for it. */
const REASONS: [Reason, string][] = [
  [reviewMessage, "Review this message before sending."],
  [
    orderWaits(NOTEBOOKS.price),
    "An order is about to be placed: EUR 23.40 at Paper & Twine. If you approve, the last button is clicked once. If you do not, nothing is bought.",
  ],
  [ownToolWaits(false), "This needs your approval."],
  [ownToolWaits(true), "This needs your approval. It can change or remove something for good."],
  [pluginWaits(plugin), 'Plugin "calendar" wants to run "add_event" (permission tier: ask).'],
  [
    pluginWaits({ ...plugin, tier: "allow_low_risk", reachesOut: true }),
    'Plugin "calendar" wants to run "add_event" (permission tier: allow_low_risk).',
  ],
  [
    pluginWaits({ ...plugin, tier: "full_access" }),
    'Plugin "calendar" wants to run "add_event" (permission tier: full_access).',
  ],
  [
    pluginWaits({ ...plugin, tier: "full_access", usedBefore: true }),
    'Plugin "calendar" wants to run "add_event" (permission tier: full_access).',
  ],
  [
    pluginWaits({ ...plugin, destructive: true }),
    'Plugin "calendar" wants to run destructive action "add_event" (permission tier: ask).',
  ],
  [askedBut(RISKS.pays), "You asked for this, but it needs your look: It can cost money."],
  [declinedBefore, "You declined exactly this before, in the same request."],
  [doneBefore, "The same request already did exactly this once."],
  [
    boughtBefore([NOTEBOOKS.price, PENS.price]),
    "You already approved EUR 23.40 at Paper & Twine and EUR 4.00 at Pens & Co in the same request. If that went through, this is another order.",
  ],
  [ownerSilent, "This comes from a check after the last reply. You have not said anything since."],
  [remembersRecipient("Mum"), 'Sending saves this address for "Mum".'],
  [statedRepeat(true, true), "This message has already been sent to this person."],
  [statedRepeat(true, false), "This message may already have been sent to this person."],
  [statedRepeat(false, true), "The same has been done before."],
  [statedRepeat(false, false), "The same may have been done before."],
  [approvedRepeat(true), "You approved the same before, and it has been done."],
  [approvedRepeat(false), "You approved the same before, and it may have worked."],
  [earlierMessage("Mum"), 'An earlier message to "Mum" may have gone out.'],
  [earlierMessage(undefined), "An earlier message to one of these recipients may have gone out."],
  [
    mayPayAgain,
    "You approved a purchase in the same request, and nobody can tell whether this would pay again.",
  ],
  [
    mayBeBought([NOTEBOOKS], undefined),
    "An earlier purchase in this request may have gone through, and its outcome is not known: 2 × Blue notebook for EUR 23.40 at Paper & Twine. This step could pay for it again.",
  ],
  [
    mayBeBought([NOTEBOOKS, PENS], "browser"),
    'Earlier purchases in this request may have gone through, and their outcome is not known: 2 × Blue notebook for EUR 23.40 at Paper & Twine; 1 × Pen for EUR 4.00 at Pens & Co. This step could pay for one of them again. If you approve, the same job goes on with "browser" for the rest of this request without asking at each step.',
  ],
  [RISKS.destroys, "It can take something away for good."],
  [RISKS.pays, "It can cost money."],
  [RISKS.reachesOthers, "It can reach other people."],
  [DOUBTS.pluginDestroys, "The plugin says that it can take something away for good."],
  [DOUBTS.hasAdded, "You have added something since."],
  [DOUBTS.isPrivate, "This draft may contain private material."],
  [DOUBTS.nobodyCompared, "Nobody could check that you asked for it."],
  [DOUBTS.anotherWent, "Another message went to them meanwhile."],
  [DOUBTS.requestOver, "That request is over."],
  [DOUBTS.doAgain, "Check whether you want this done again."],
  [DOUBTS.sendAgain, "Check whether you want to send this again."],
  [DOUBTS.saidNo, "You said no to this before, in the same request."],
  [DOUBTS.triedOnce, "What you asked for was done or tried once already in this request."],
  [DOUBTS.unusualRecipient, "The recipient's address cannot be checked."],
  [DOUBTS.otherWords, "The text is not word for word what you said."],
  [DOUBTS.unclearWhich, "It is not clear which of the things that you asked for this is."],
  [DOUBTS.hasFile, "It has a file attached."],
  [DOUBTS.hasHidden, "It has characters in it that cannot be seen."],
  [DOUBTS.answersOne, "It answers one particular message."],
  [DOUBTS.otherSubject, "The subject is not one that you agreed."],
  [DOUBTS.otherPlainText, "Its plain version says something else."],
  [DOUBTS.mayBeSent, "It may have been sent already."],
  [DOUBTS.otherAddress, "This is a different address from the one you gave."],
  [DOUBTS.fullName, "I couldn't confirm the full name from your request."],
  [DOUBTS.ownWords, "I couldn't confirm this message from your own words."],
  [DOUBTS.thisToo, "I couldn't confirm that you want to send them this as well."],
  [DOUBTS.lookedUp, "I couldn't confirm what was looked up for it from your own words."],
  [DOUBTS.readOthers, "Kate had read something before that is not from you."],
  [
    DOUBTS.unrecorded,
    "Overseer needs a record of this before it is done, and could not write one just now.",
  ],
  [DOUBTS.conversationGone, "That conversation is gone."],
  [DOUBTS.wantedToSee, "You wanted to see this message first."],
  [DOUBTS.approvedOne, "You approved an earlier card of this work."],
  [DOUBTS.sentOrRefused, "This request has already sent it, tried to, or had your no."],
  [DOUBTS.triedToWrite, "This request already tried to send them a message."],
  [DOUBTS.earlierUnclear, "It is not certain that an earlier message to them came through."],
  [notOnePerson(chat({ kind: "group", name: "Choir" })), NOT_ONE],
  [notOnePerson(chat({ kind: "self" })), NOT_ONE],
  [notOnePerson(chat({ kind: "person", name: "Ilse" })), NOT_ONE],
  [notOnePerson(mail({ cc: [{ email: "oskar@example.com" }] })), NOT_ONE],
  [notOnePerson(mail({ to: [], bcc: [{ email: "oskar@example.com" }] })), NOT_ONE],
  [notOnePerson(mail({ replyTo: [{ email: "oskar@example.com" }] })), NOT_ONE],
  [namesakes("Mum"), 'More than one person matches "Mum".'],
  [
    reachedElsewhere("Mum", ["+49 30 5550101", "+49 30 5550102"]),
    'Until now, "Mum" was +49 30 5550101 or +49 30 5550102.',
  ],
  [renamed("Mum"), 'The name of "Mum" has changed there.'],
  [unknownRecipient("Mum"), 'Nothing shows that this is "Mum".'],
  [otherServer("team"), 'It was not said that "team" should do it.'],
  [otherDetail("guests"), '"guests" is not what you asked for.'],
  [missingDetail("guests"), '"guests" is missing.'],
];

test("the exact reasons are the ones that the worker, the log and Kate had before", () => {
  for (const [{ exact }, before] of REASONS) expect(exact).toBe(before);
  // A doubt that is new here needs its line above.
  const covered = new Set(REASONS.map(([one]) => one));
  for (const one of Object.values({ ...DOUBTS, ...RISKS })) expect(covered).toContain(one);
});

test("no text for the owner has a term that only the makers of Overseer know", () => {
  const internal = {
    en: /\b(address|checked|dispatch|operator|plugin|tier|worker|server|draft|destructive|MCP|T3)\b/iu,
    "es-ES":
      /\b(dirección|dirigid\w*|operador|plugin|nivel|servidor|borrador|destructiv\w*|MCP|T3)\b/iu,
  };
  const notes = [messageWaits("Ilse"), messageWaits(""), reminderWaits("Call Ilse")];
  for (const one of [...REASONS.map(([says]) => says), ...notes])
    for (const language of ["en", "es-ES"] as const) {
      expect(one[language]).not.toMatch(internal[language]);
      expect(one.en).not.toBe(one["es-ES"]);
    }
});

test("each doubt fits a phone, and is whole sentences", () => {
  for (const { en, "es-ES": es } of Object.values({ ...DOUBTS, ...RISKS }))
    for (const text of [en, es]) {
      expect(text.length).toBeLessThanOrEqual(130);
      expect(text).toMatch(/^\p{Lu}.*\.$/u);
    }
});

const whoGets = (message: OutgoingChat | OutgoingEmail) => notOnePerson(message).en;

test("who gets a message is said as it is", () => {
  expect(whoGets(chat({ kind: "group", name: "Choir" }))).toContain("goes to a group");
  expect(whoGets(chat({ kind: "self" }))).toContain("your own chat");
  expect(whoGets(chat({ kind: "person", name: "Ilse" }))).toContain("no number");
  expect(whoGets(mail({ cc: [{ email: "oskar@example.com" }] }))).toContain("more than one person");
  expect(whoGets(mail({ to: [], bcc: [{ email: "oskar@example.com" }] }))).toContain(
    "main recipient",
  );
  expect(whoGets(mail({ replyTo: [{ email: "oskar@example.com" }] }))).toContain("someone else");
});

test("a Spanish text names a purchase in Spanish throughout", () => {
  for (const { "es-ES": text } of [
    orderWaits(NOTEBOOKS.price),
    boughtBefore([NOTEBOOKS.price, PENS.price]),
    mayBeBought([NOTEBOOKS], undefined),
    mayBeBought([NOTEBOOKS, PENS], "browser"),
  ]) {
    expect(text).toContain("EUR 23.40 en Paper & Twine");
    expect(text).not.toContain(" at ");
  }
});

const saysOf = (more: Partial<Parameters<typeof pluginWaits>[0]>) =>
  pluginWaits({ ...plugin, ...more }).en;

test("a plugin's call says why it asks, and says a danger once", () => {
  const ready = 'Kate is ready to use "add_event" in "calendar".';
  expect(saysOf({})).toBe(`${ready} You chose to be asked before each change in "calendar".`);
  expect(saysOf({ tier: "allow_low_risk", reachesOut: true })).toContain("may reach beyond");
  // A follow-up of Overseer's own is limited further, whatever the call can do.
  expect(saysOf({ tier: "allow_low_risk" })).toBe(`${ready} It needs your OK this time.`);
  // With full access that it reaches out is no reason, but an earlier use in a follow-up is.
  const full = { tier: "full_access", reachesOut: true } as const;
  expect(saysOf(full)).toBe(`${ready} It needs your OK this time.`);
  expect(saysOf({ ...full, usedBefore: true })).toBe(
    `${ready} It was already used for the same request, so it needs your OK this time.`,
  );
  expect(saysOf({ destructive: true })).toContain("may change or delete something for good");
  expect(saysOf({ destructive: true, doubt: DOUBTS.hasAdded })).toContain("for good");
  for (const doubt of [RISKS.destroys, DOUBTS.pluginDestroys])
    expect(saysOf({ destructive: true, doubt })).toBe(ready);
});

test("the note names each of Overseer's own cards in the owner's language", () => {
  for (const mcpTool of [
    "ask_to_buy",
    "place_outbound_phone_errand",
    "js",
    "delete_reminder",
    "update_standing_instruction",
    "delete_standing_instruction",
    "something_new",
  ]) {
    const args = { plugin: "Overseer", mcpTool };
    expect(ownTitle(args, "en")).toEndWith("?");
    expect(ownTitle(args, "es-ES")).toStartWith("¿");
  }
  expect(ownTitle({ plugin: "calendar", mcpTool: "js" }, "es-ES")).toBeUndefined();
});

test("a closed card speaks of a message only if it was one", () => {
  for (const closed of ["changed", "unused", "withdrawn", "replaced"] as const)
    for (const language of ["en", "es-ES"] as const) {
      const about = /message|draft|sent|mensaje|borrador|envi/;
      expect(whyClosed(closed, true)[language]).toMatch(about);
      expect(whyClosed(closed, false)[language]).not.toMatch(about);
      if (closed === "withdrawn") continue;
      const asked = notSent(language, { closed, sendsMessage: false });
      expect(asked).toContain(language === "en" ? "nothing was done" : "no se hizo nada");
      expect(asked).not.toMatch(about);
    }
});

test("a card says in what another action differs from the one that was approved", () => {
  const now = notAsApproved("Entry: Dentist\nWhen: Friday", "Entry: Dentist\nWhen: Monday");
  expect(now.en).toContain("What is different: the details (before: When: Friday). This is how");
  expect(now["es-ES"]).toContain("Lo que ha cambiado: los detalles (antes: When: Friday). Así");
  expect(now["it-IT"]).toContain("Cosa è cambiato: i dettagli (prima: When: Friday)");
  const differs = whatDiffers("When: Friday", "When: Monday");
  expect(notSent("it-IT", { closed: "changed", sendsMessage: false, differs })).toContain(
    "non è stato fatto nulla. Cosa è cambiato: i dettagli (prima: When: Friday). Serve una nuova scheda",
  );
  expect(whyClosed("changed", false)["it-IT"]).toContain("L’azione");
  expect(whyClosed("changed", true)["it-IT"]).toContain("Il messaggio");
  expect(notAsApproved(undefined, "Entry: Dentist").en).not.toContain("What is different");
  expect(notAsApproved("Same", "Same\nand more").en).toContain("nothing that was on the card");
});

test("a card says in what a message differs from the one that was approved", () => {
  const nora = { kind: "person", name: "Nora", number: "+12025550101" } as const;
  const toNora: OutgoingChat = {
    kind: "chat",
    service: "Messenger",
    recipient: nora,
    text: "See you at eight",
    attachments: [{ name: "map.png", size: 4, preview: "image" }],
    hiddenCharacters: false,
  };
  const chatNow = (change: Partial<OutgoingChat>) =>
    notAsApproved(toNora, { ...toNora, ...change });
  const recipient = { ...nora, number: "+12025550102" };
  const moved = chatNow({ recipient });
  expect(moved.en).toContain("What is different: who it goes to (before: Nora, +12025550101).");
  expect(moved["es-ES"]).toContain("Lo que ha cambiado: a quién va (antes: Nora, +12025550101).");
  const differs = whatDiffers(toNora, { ...toNora, recipient });
  for (const locale of ["en", "es-ES", "it-IT"] as const) {
    const record = notSent(locale, {
      closed: "changed",
      sendsMessage: true,
      isAskedAnew: true,
      differs,
    });
    expect(record).toContain('"Nora, +12025550101"');
    expect(record).toContain('"Nora, +12025550102"');
  }
  expect(moved.exact).toContain('the recipient, from "Nora, +12025550101" to "Nora, +12025550102"');
  expect(chatNow({ text: "See you at nine", attachments: [] }).en).toContain(
    "What is different: the words, the attachments.",
  );
  expect(chatNow({ disappearsAfterSeconds: 60 }).en).toContain("different: how it is sent");
  // Neither a preview that is gone after a restart nor a warning of the card is part of the message.
  const attachments = [{ name: "map.png", size: 4 }];
  expect(chatNow({ attachments, mayAlreadyBeSent: true }).en).toContain("nothing you can see");

  const written: OutgoingEmail = {
    from: [{ email: "kim@example.com" }],
    replyTo: [],
    to: [{ email: "nora@example.com" }],
    cc: [],
    bcc: [],
    subject: "Tonight",
    text: "See you at eight",
    attachments: [],
    hiddenCharacters: false,
    mayAlreadyBeSent: false,
  };
  const copied = notAsApproved(written, { ...written, bcc: [{ email: "lee@example.com" }] });
  expect(copied.en).toContain("different: who it goes to (before: nora@example.com).");
});

const address = { email: "team@example.com" };
test.each([
  [
    "email role",
    mail({ to: [address] }),
    mail({ to: [], cc: [address] }),
    ["To: team@example.com", "Cc: team@example.com"],
    ["Para: team@example.com", "Cc: team@example.com"],
    ["A: team@example.com", "Cc: team@example.com"],
  ],
  [
    "email name",
    mail({ to: [{ ...address, name: "Blue" }] }),
    mail({ to: [{ ...address, name: "Green" }] }),
    ["Blue", "Green"],
    ["Blue", "Green"],
    ["Blue", "Green"],
  ],
  [
    "chat kind",
    chat({ kind: "person", name: "Team" }),
    chat({ kind: "group", name: "Team" }),
    ["person", "group"],
    ["persona", "grupo"],
    ["persona", "gruppo"],
  ],
  [
    "details without a visible difference",
    chat({ kind: "person", name: "123" }),
    chat({ kind: "person", number: "123" }),
    ["the recipient details"],
    ["los datos del destinatario"],
    ["i dati del destinatario"],
  ],
] as const)(
  "only the record explains a change of %s behind identical labels",
  (_, before, after, en, es, it) => {
    const differs = whatDiffers(before, after);
    const card = notAsApproved(before, after);
    for (const [locale, expected, heading] of [
      ["en", en, "who it goes to (before:"],
      ["es-ES", es, "a quién va (antes:"],
      ["it-IT", it, "i destinatari (prima:"],
    ] as const) {
      if (expected.length === 1) expect(differs[locale]).toBe(expected[0]);
      else {
        expect(differs[locale]).toContain(expected[0]);
        expect(differs[locale].indexOf(expected[1])).toBeGreaterThan(
          differs[locale].indexOf(expected[0]),
        );
      }
      expect(card[locale]).toContain(heading);
    }
    expect(card.exact).toContain(differs.en);
  },
);
