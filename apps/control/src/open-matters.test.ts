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
