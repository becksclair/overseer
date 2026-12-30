import { expect, test } from "bun:test";
import { Ledger } from "./ledger.ts";
import { exchange, startSession } from "./main-conversation-fixture.ts";
import { openMatters } from "./open-matters.ts";

test("a call notes on an open goal what it brought, and the goal looks at it", async () => {
  const ledger = new Ledger(":memory:");
  try {
    startSession(ledger, "owner");
    startSession(ledger, "call", { persona: "kate-public", phoneCall: true });
    const asked = exchange(ledger, "owner", "Get the router repaired", "I will.");
    const made = ledger.objectives.create(
      {
        title: "Router",
        goal: "Have the provider repair the router",
        next: { kind: "waiting", for: "event", text: "The provider rings back" },
        seenOpen: [],
      },
      { by: "kate", turn: { sessionId: "owner", id: asked }, sources: [] },
    );
    if (!made.ok) throw new Error(JSON.stringify(made));
    const { id } = made.objective;
    const matters = openMatters(ledger, { sessionId: "call", lane: "work" });
    const note = (goal: string, toolCallId: string) =>
      matters.invoke(
        "note_on_open_goal",
        { id: goal, text: "The provider says that somebody comes on Thursday at ten" },
        { toolCallId },
      );

    expect(await note(id, "1")).toMatchObject({ data: { noted: true } });
    // The same call of the tool, sent again.
    await note(id, "1");
    const goal = ledger.objectives.readable(id)!;
    expect(goal.evidence).toMatchObject([
      {
        text: expect.stringContaining("Thursday at ten"),
        sources: [{ kind: "memory", name: "someone else" }],
      },
    ]);
    expect(Date.parse(goal.nextWakeAt!)).toBeLessThanOrEqual(Date.now());
    expect(goal.goal).toBe("Have the provider repair the router");

    expect(await note("unknown", "2")).toMatchObject({ kind: "denied" });
  } finally {
    ledger.close();
  }
});

test("read_open_matters lists partial and uncertain errands with what each waits for, and hides note_on_open_goal when readOnly", async () => {
  const ledger = new Ledger(":memory:");
  try {
    startSession(ledger, "owner");
    const now = "2026-12-23T18:00:00.000Z";
    ledger.phoneErrands.createErrand({
      errandId: "errand_partial",
      originatingSessionId: "owner",
      venueName: "Bistro Azul",
      normalizedPhone: "+34910000101",
      goal: "Move dinner reservation to Thursday at 18:00",
      state: "partial",
      pendingQuestion: "Confirm whether Thursday at 18:00 works",
      acceptedTerms: { summary: "Wednesday 20:00" },
      brief: {
        goal: "Move dinner reservation to Thursday at 18:00",
        venueName: "Bistro Azul",
        phoneNumber: "+34910000101",
        targetLanguage: "es-ES",
        personaId: "marta-public",
        personaDisplayName: "Marta",
        orderOrDetails: "Table for two",
        officialBusiness: false,
        clientNameForExternalParty: "Rebecca",
        toPutRight: "Wednesday at 20:00 does not work; move to Thursday at 18:00.",
        earlierCommitment: "made",
      },
      policy: {
        allowAlternateVenues: true,
        alternateVenues: [{ venueName: "Casa Verde", phoneNumber: "+34910000102", priority: 1 }],
      },
      createdAt: now,
      updatedAt: now,
    });
    const card = ledger.phoneErrands.createDecisionCard({
      errandId: "errand_partial",
      sessionId: "owner",
      title: "Decision needed — Bistro Azul",
      question: "Only 19:00 is free on Thursday. Take it?",
      lockScreenPrompt: "Phone errand needs decision",
      urgency: "high",
      options: [
        { id: "yes", label: "Yes, proceed", kind: "yes" },
        { id: "no", label: "No, cancel", kind: "no" },
      ],
      allowFreeText: true,
      createdAt: now,
    });
    ledger.phoneErrands.createErrand({
      errandId: "errand_uncertain",
      originatingSessionId: "owner",
      venueName: "Optica Sol",
      normalizedPhone: "+34910000103",
      goal: "Book eye check",
      state: "uncertain",
      brief: {
        goal: "Book eye check",
        venueName: "Optica Sol",
        phoneNumber: "+34910000103",
        targetLanguage: "es-ES",
        personaId: "marta-public",
        personaDisplayName: "Marta",
        orderOrDetails: "Eye check",
        officialBusiness: false,
        clientNameForExternalParty: "Rebecca",
        checkStatusFirst: true,
        earlierCommitment: "possible",
      },
      createdAt: now,
      updatedAt: now,
    });
    ledger.phoneErrands.createErrand({
      errandId: "errand_done",
      originatingSessionId: "owner",
      venueName: "Cafe Luna",
      normalizedPhone: "+34910000104",
      goal: "Check opening hours",
      state: "confirmed",
      createdAt: now,
      updatedAt: now,
    });

    const ownerMatters = openMatters(
      ledger,
      { sessionId: "owner", lane: "work" },
      { readOnly: true },
    );
    expect(ownerMatters.tools.map((t) => t.name)).toEqual(["read_open_matters"]);
    expect(
      await ownerMatters.invoke(
        "note_on_open_goal",
        { id: "x", text: "y" },
        { toolCallId: "deny-note" },
      ),
    ).toMatchObject({ kind: "denied" });

    const listed = (await ownerMatters.invoke("read_open_matters", {}, { toolCallId: "list" })) as {
      data: { errands: Record<string, unknown>[] };
    };
    expect(listed.data.errands.map((e) => e.id).toSorted()).toEqual([
      "errand_partial",
      "errand_uncertain",
    ]);
    expect(listed.data.errands.find((e) => e.id === "errand_partial")).toMatchObject({
      venueName: "Bistro Azul",
      state: "partial",
      pendingQuestion: "Confirm whether Thursday at 18:00 works",
      toPutRight: "Wednesday at 20:00 does not work; move to Thursday at 18:00.",
      acceptedTerms: "Wednesday 20:00",
      pendingCard: {
        cardId: card.cardId,
        question: "Only 19:00 is free on Thursday. Take it?",
      },
      alternateVenuesLeft: ["Casa Verde"],
    });
    expect(listed.data.errands.find((e) => e.id === "errand_uncertain")).toMatchObject({
      venueName: "Optica Sol",
      state: "uncertain",
      checkStatusFirst: true,
    });

    const detail = (await ownerMatters.invoke(
      "read_open_matters",
      { id: "errand_partial" },
      { toolCallId: "detail" },
    )) as { data: { errand: { errandId: string }; pendingCard?: { cardId: string } } };
    expect(detail.data.errand.errandId).toBe("errand_partial");
    expect(detail.data.pendingCard?.cardId).toBe(card.cardId);

    const finished = (await ownerMatters.invoke(
      "read_open_matters",
      { which: "finished" },
      { toolCallId: "fin" },
    )) as { data: { errands: { id: string }[] } };
    expect(finished.data.errands.map((e) => e.id)).toEqual(["errand_done"]);
  } finally {
    ledger.close();
  }
});
