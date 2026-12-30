import { describe, expect, spyOn, test } from "bun:test";
import { DEFAULT_VOICE_SETTINGS, type VoiceLocale } from "@overseer/protocol";
import { cardLanguage, ownerLanguage } from "./card-language.ts";
import type { Ledger } from "./ledger.ts";
import { epochOf, startSession, WITHOUT_VOICE } from "./main-conversation-fixture.ts";
import { type PhoneAuthSecurityAlert, SECURITY_ALERT } from "./phone-auth-throttle.ts";
import { clock, on, SESSION, useRequests, world } from "./requests-fixture.ts";
import { T3WatchNews } from "./t3-watch-news.ts";
import type { WatchEventRecord } from "./watch-rules.ts";
import { recordWhatsApp, whatsappFailure, whatsappText } from "./whatsapp-awareness.ts";
import { saveCodingEnd, saveCodingQuestion } from "./worker-jobs.ts";

useRequests();

const PERSONA: Record<VoiceLocale, string> = { en: "sky", "es-ES": "marta", "it-IT": "renata" };

/** The owner last used a conversation in this language. */
function used(language: VoiceLocale) {
  const made = world();
  startSession(made.ledger, "chat", { persona: PERSONA[language] });
  say(made, "chat", 5);
  return { ...made, items: () => made.ledger.phoneErrands.getInboxSnapshot().items };
}

function say({ ledger }: { ledger: Ledger }, sessionId: string, minute: number) {
  clock(minute);
  ledger.appendEvent(sessionId, epochOf(ledger, sessionId), {
    eventId: crypto.randomUUID(),
    source: "desktop",
    type: "UserTurnFinal",
    ingestionPolicy: "eligible",
    payload: { turnId: crypto.randomUUID(), text: "Lemons" },
  });
}

test("what belongs to no conversation is in the language of the one that they used last", () => {
  const made = used("es-ES");
  expect(ownerLanguage(made.ledger)).toBe("es-ES");
  say(made, SESSION, 10);
  expect(ownerLanguage(made.ledger)).toBe("en");
});

test("what belongs to one is in its language for as long as it can go there", () => {
  const { ledger } = used("es-ES");
  expect(ownerLanguage(ledger, SESSION)).toBe("en");
  expect(ownerLanguage(ledger, "never seen")).toBe("es-ES");
  ledger.database.run("UPDATE conversation_legs SET withheld = 1 WHERE session_id = ?", [SESSION]);
  expect(ownerLanguage(ledger, SESSION)).toBe("es-ES");
});

/** The owner used the English chat after the Spanish one, and a call is under way. */
function onCall(originatingSessionId: string) {
  const made = used("es-ES");
  const { ledger } = made;
  startSession(ledger, "call", { persona: "marta-public", phoneCall: true });
  ledger.conversation.leave("call");
  say(made, SESSION, 10);
  const errand = ledger.phoneErrands.createErrand({
    errandId: "errand",
    originatingSessionId,
    venueName: "Óptica Sur",
    normalizedPhone: "+34960000000",
    goal: "Glasses",
    state: "active",
    activePhoneSessionId: "call",
  });
  return { ledger, errand };
}

describe("what is read in a chat is in its language", () => {
  test("although they have used another one since, and also once it left memory", () => {
    const { ledger } = onCall("chat");
    expect(ownerLanguage(ledger)).toBe("en");
    expect(cardLanguage(ledger, "chat")).toBe("es-ES");
    expect(cardLanguage(ledger, SESSION)).toBe("en");
    ledger.conversation.withhold("chat");
    expect(cardLanguage(ledger, "chat")).toBe("es-ES");
  });

  test("and so is what a call asks or reports to the chat that wanted it", () => {
    expect(cardLanguage(onCall("chat").ledger, "call")).toBe("es-ES");
    expect(cardLanguage(onCall(SESSION).ledger, "call")).toBe("en");
  });

  test("while any other call belongs to the chat that they used last, whatever is spoken on it", () => {
    const { ledger, errand } = onCall("chat");
    ledger.phoneErrands.updateErrand(errand.errandId, {
      state: "confirmed",
      activePhoneSessionId: null,
      updatedAt: new Date().toISOString(),
    });
    expect(cardLanguage(ledger, "call")).toBe("en");
    say({ ledger }, "chat", 15);
    expect(cardLanguage(ledger, "call")).toBe("es-ES");
  });

  test("and what a deleted chat asked for is in that of the one that is left", () => {
    const { ledger } = onCall("chat");
    ledger.conversation.leave("chat");
    expect(cardLanguage(ledger, "chat")).toBe("en");
    expect(cardLanguage(ledger, "call")).toBe("en");
  });
});

test("one that left memory tells it only if there is no other", () => {
  const { ledger } = used("es-ES");
  ledger.conversation.withhold("chat");
  expect(ownerLanguage(ledger)).toBe("en");
  ledger.conversation.withhold(SESSION);
  expect(ownerLanguage(ledger)).toBe("es-ES");
});

test("or of the voice for new conversations, before there is one", () => {
  const { ledger, database } = world();
  database.run("DELETE FROM conversation_legs");
  expect(ownerLanguage(ledger)).toBe("en");
  const { revision } = ledger.defaultSettings();
  ledger.updateDefaultSettings(revision, { ...DEFAULT_VOICE_SETTINGS, persona_id: "marta" });
  expect(ownerLanguage(ledger)).toBe("es-ES");
});

test.each(WITHOUT_VOICE)("and in English where nothing tells it: %s", (_, without) => {
  const { ledger, database } = world();
  database.run("DELETE FROM conversation_legs");
  database.run(without);
  expect(ownerLanguage(ledger)).toBe("en");
  recordWhatsApp(ledger, whatsappFailure("draft", new Date().toISOString()), true);
  expect(ledger.phoneErrands.getInboxSnapshot().items).toMatchObject([
    { title: "WhatsApp send failed" },
  ]);
});

const alert: PhoneAuthSecurityAlert = {
  kind: "repeated_failed_attempts",
  scopeKey: "owner",
  callId: "call",
  maskedCallerId: "***0111",
  failedAttemptsInWindow: 3,
  rollingWindowMs: 15 * 60_000,
  cooldownUntil: null,
  cooldownMs: 0,
  totalLockouts: 0,
  occurredAt: "2027-05-03T12:00:00.000Z",
};

test.each([
  [
    alert,
    "3 failed owner phone auth attempts detected within 15m for ***0111.",
    "3 intentos fallidos de verificación por teléfono en 15 min con el número ***0111.",
  ],
  [
    { ...alert, kind: "cooldown_activated", failedAttemptsInWindow: 5, cooldownMs: 2 * 3_600_000 },
    "Owner phone auth cooldown (2h) activated after 5 failed attempts for ***0111.",
    "La verificación por teléfono queda bloqueada durante 2 h tras 5 intentos fallidos con el número ***0111.",
  ],
  [
    { ...alert, kind: "cooldown_activated", failedAttemptsInWindow: 1, cooldownMs: 30_000 },
    "Owner phone auth cooldown (30s) activated after 1 failed attempts for ***0111.",
    "La verificación por teléfono queda bloqueada durante 30 s tras 1 intento fallido con el número ***0111.",
  ],
  [
    { ...alert, kind: "cooldown_blocked_call", maskedCallerId: undefined, cooldownMs: 61_000 },
    "Incoming call claiming enrolled number was routed to public mode while owner phone auth cooldown is active (2m remaining).",
    "Ha entrado una llamada que decía venir de uno de tus números. Se ha atendido como la de cualquier desconocido porque la verificación por teléfono está bloqueada (tiempo restante: 2 min).",
  ],
  [
    { ...alert, kind: "cooldown_blocked_call", cooldownMs: 61_000 },
    "Incoming call claiming ***0111 was routed to public mode while owner phone auth cooldown is active (2m remaining).",
    "Ha entrado una llamada que decía venir del número ***0111. Se ha atendido como la de cualquier desconocido porque la verificación por teléfono está bloqueada (tiempo restante: 2 min).",
  ],
] as [PhoneAuthSecurityAlert, string, string][])(
  "a security alert gives the same facts in each language (%#)",
  (given, english, spanish) => {
    expect(SECURITY_ALERT.en.summary(given)).toBe(english);
    expect(SECURITY_ALERT["es-ES"].summary(given)).toBe(spanish);
    // A locked screen says neither who called nor how often.
    expect(SECURITY_ALERT.en.lockScreen).toBe("Open Overseer to review a security alert.");
    expect(SECURITY_ALERT["es-ES"].lockScreen).toBe(
      "Abre Overseer para ver un aviso de seguridad.",
    );
  },
);

test.each([
  ["en", "A device needs your attention."],
  ["es-ES", "Un dispositivo necesita tu atención."],
] as const)("a device that reports something about itself (%s)", (language, lockScreenSummary) => {
  const { ledger, items } = used(language);
  const said = {
    title: "Battery low",
    summary: "Charge it.",
    expiresAt: "2027-05-04T12:00:00.000Z",
  };
  ledger.phoneErrands.reportDeviceHealth({ key: "battery", alert: said }, ownerLanguage(ledger));
  expect(items()).toMatchObject([{ ...said, lockScreenSummary }]);
});

test.each([
  [
    "en",
    "WhatsApp send failed",
    "A message could not be sent. Check the draft before retrying.",
    "Open Overseer to review a WhatsApp update.",
  ],
  [
    "es-ES",
    "WhatsApp · No se ha podido enviar",
    "No se ha podido enviar un mensaje. Revisa el borrador antes de volver a intentarlo.",
    "Abre Overseer para ver una novedad de WhatsApp.",
  ],
] as const)(
  "a WhatsApp message that was not sent (%s), while the model reads the same as ever",
  (language, title, summary, lockScreenSummary) => {
    const { ledger, items } = used(language);
    const update = whatsappFailure("draft", new Date().toISOString());
    recordWhatsApp(ledger, update, true);
    expect(items()).toMatchObject([{ title, summary, lockScreenSummary }]);
    expect(whatsappText(update)).toStartWith("WhatsApp send failed · A message could not be sent.");

    // What somebody wrote stays as it is.
    const words = { title: "WhatsApp · Nora", summary: "Are the lemons ripe?" };
    recordWhatsApp(ledger, { ...update, ...words, key: "nora", failed: false }, true);
    expect(items()).toContainEqual(expect.objectContaining({ ...words, lockScreenSummary }));
  },
);

test.each([
  ["en", "A coding job", "A coding job has a question", "The coding job failed."],
  [
    "es-ES",
    "Un trabajo de programación",
    "Un trabajo de programación tiene una pregunta",
    "El trabajo de programación ha fallado.",
  ],
] as const)(
  "a coding job (%s), whose record for the model stays the same",
  (language, title, question, failed) => {
    const { ledger, database, items } = used(language);
    const made = on(ledger, "chat");
    made.code("codes", made.ask());
    const job = database
      .query<Parameters<typeof saveCodingEnd>[1], []>("SELECT * FROM coding_worker_jobs")
      .get()!;
    saveCodingQuestion(ledger, job, { requestId: "which", prompt: "Blue or green?" });
    expect(items()).toMatchObject([{ title: question, summary: "Blue or green?" }]);

    database.run("DELETE FROM work_sources");
    saveCodingEnd(ledger, job, { status: "failed", latest: "The build broke." });
    expect(items()).toContainEqual(
      expect.objectContaining({ title, summary: `${failed}\n\nThe build broke.` }),
    );
    expect(
      database
        .query("SELECT content ->> '$.text' AS text FROM request_events WHERE type = 'end'")
        .all(),
    ).toEqual([{ text: "The coding job failed.\n\nThe build broke." }]);
  },
);

test.each([
  ["en", "A thread in T3 Code"],
  ["es-ES", "Un hilo de T3 Code"],
] as const)("a watched thread without a title (%s)", (language, title) => {
  const { ledger, items } = used(language);
  const event: WatchEventRecord = {
    eventId: "thread:run:completed:1",
    source: "t3",
    kind: "completed",
    title: "",
    summary: "Finished.",
    observedAt: new Date().toISOString(),
    delivery: "nudge",
  };
  let unread = [event];
  new T3WatchNews({
    ledger,
    rules: { unheardOfThreads: () => unread, acknowledgeUnread: () => void (unread = []) },
    openRequests: () => [],
    isOnCall: () => false,
    readHeard: async () => ({ standing: "open", asksThem: false }),
    onSaved() {},
  }).update();
  expect(items()).toMatchObject([{ title, summary: "Finished." }]);
});

test("a look at the watched threads that found nothing new searches no conversation", () => {
  const { ledger } = used("en");
  const news = new T3WatchNews({
    ledger,
    rules: { unheardOfThreads: () => [], acknowledgeUnread() {} },
    openRequests: () => [],
    isOnCall: () => false,
    readHeard: async () => ({ standing: "open", asksThem: false }),
    onSaved() {},
  });
  using queries = spyOn(ledger.database, "query");
  news.update();
  expect(queries).not.toHaveBeenCalled();
});
