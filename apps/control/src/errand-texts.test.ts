import { afterEach, describe, expect, test } from "bun:test";
import { ownClock } from "@overseer/test-support/clock";
import { errandTexts } from "./errand-texts.ts";
import { Ledger } from "./ledger.ts";
import { OutboundErrandOrchestrator } from "./outbound-errand.ts";

ownClock();

const now = new Date("2026-12-22T17:00:00.000Z");
const phone = "+34960000000";

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

/** Every text by the path to it. What stands in for a number or a list only has to be printable. */
function written(texts: object, path = ""): [string, string][] {
  return Object.entries(texts).flatMap(([key, text]): [string, string][] => {
    const at = path + key;
    if (typeof text === "string") return [[at, text]];
    if (typeof text !== "function") return written(text, `${at}.`);
    const isOfList = at === "outcome.and" || at === "outcome.quotes";
    return [[at, isOfList ? text(["uno", "dos", "tres"]) : text("uno", "dos", "tres")]];
  });
}

const given = (text: string) => ["uno", "dos", "tres"].filter((word) => text.includes(word));

test("a Spanish owner reads nothing in English, and nothing that a call gave is lost", () => {
  const english = new Map(written(errandTexts("en")));
  const spanish = written(errandTexts("es-ES"));
  expect(spanish.map(([path]) => path)).toEqual([...english.keys()]);
  for (const [path, text] of spanish) {
    expect(text, path).not.toBe(english.get(path)!);
    expect(given(text), path).toEqual(given(english.get(path)!));
  }
});

test("names what is open one after the other", () => {
  const { and } = errandTexts("es-ES").outcome;
  expect(and([])).toBe("");
  expect(and(["el precio"])).toBe("el precio");
  expect(and(["el precio", "el mínimo", "la antelación"])).toBe(
    "el precio, el mínimo y la antelación",
  );
});

/** One errand of a Spanish and one of an English owner in the same Overseer. */
function owners(errand: Partial<Parameters<Ledger["phoneErrands"]["createErrand"]>[0]>) {
  const ledger = new Ledger(":memory:");
  const chats: { sessionId?: string | undefined; text: string }[] = [];
  const errands = new OutboundErrandOrchestrator({
    store: ledger.phoneErrands,
    now: () => now,
    timeZone: "Europe/Madrid",
    schedulerIntervalMs: 0,
    getPhoneLineSettings: () => ledger.phoneLineSettings(),
    ownerLocale: (sessionId) => (sessionId === "spanish" ? "es-ES" : "en"),
    deliverOwnerChat: async ({ sessionId, text }) => {
      chats.push({ sessionId, text });
      return { delivered: true, persisted: true, liveClients: 1, pushSent: false };
    },
  });
  cleanups.push(() => {
    errands.close();
    ledger.close();
  });
  for (const originatingSessionId of ["spanish", "english"])
    ledger.phoneErrands.createErrand({
      errandId: `errand-${originatingSessionId}`,
      originatingSessionId,
      venueName: "Óptica Sur",
      normalizedPhone: phone,
      goal: "Preguntar por las gafas",
      createdAt: "2026-12-22T10:00:00.000Z",
      state: "awaiting_venue_callback",
      ...errand,
    });
  const item = (of: string) => {
    const items = ledger.phoneErrands
      .listInboxItems({ nowIso: now.toISOString() })
      .filter(({ sessionId }) => sessionId === of);
    expect(items).toHaveLength(1);
    return items[0]!;
  };
  return { errands, chats, item };
}

describe("each owner reads in their own language", () => {
  test("that the venue never rang back", async () => {
    const { errands, chats, item } = owners({
      callbackExpectedUntil: "2026-12-22T12:00:00.000Z",
      retryCount: 1,
      policy: { maxRetryAttempts: 1 },
    });
    await errands.processScheduledWork(now);
    expect(item("spanish")).toMatchObject({
      title: "Óptica Sur — Sin respuesta confirmada",
      summary:
        "No se pudo confirmar ninguna respuesta de Óptica Sur en el plazo esperado para «Preguntar por las gafas». Revísalo.",
      lockScreenSummary: "Sin respuesta confirmada del local",
      openItems: ["Sin respuesta confirmada del local — mira si llamaron o vuelve a preguntar"],
    });
    expect(item("english")).toMatchObject({
      title: "Óptica Sur — No confirmed answer",
      lockScreenSummary: "No confirmed answer from the venue",
    });
    const heading = (of: string) =>
      chats.filter(({ sessionId }) => sessionId === of).map(({ text }) => text.split("\n")[0]);
    expect(heading("spanish")).toEqual(["Sin respuesta confirmada — Óptica Sur (por revisar)"]);
    expect(heading("english")).toEqual(["No confirmed answer — Óptica Sur (Needs review)"]);
  });

  test("that a restart cut off a call", () => {
    const { errands, item } = owners({ state: "active", activePhoneSessionId: "phone" });
    errands.recoverOnStartup();
    expect(item("spanish")).toMatchObject({
      title: "Óptica Sur — Llamada interrumpida",
      summary: errandTexts("es-ES").inbox.cutOffOnCall,
      lockScreenSummary: "Un encargo telefónico se interrumpió",
      actions: [{ id: "open", label: "Abrir" }],
    });
    expect(item("english")).toMatchObject({
      title: "Óptica Sur — Call cut off",
      summary: errandTexts("en").inbox.cutOffOnCall,
      actions: [{ id: "open", label: "Open" }],
    });
  });
});
