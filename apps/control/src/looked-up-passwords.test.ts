import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CallEpisodeStore } from "./call-episodes.ts";
import { CallRecords } from "./call-records.ts";
import { withoutTokens } from "./context-pointers.ts";
import { readArchivedText, writeArchive } from "./conversation-archive.ts";
import { connectCall, conversationReader, lookUp, PHONE } from "./conversation-fixture.ts";
import { Ledger } from "./ledger.ts";
import { forgetLookedUp, keepLookedUpOut, withoutPasswords } from "./looked-up-passwords.ts";
import { beginDeletion, enrollPhone, exchange, startSession } from "./main-conversation-fixture.ts";

const reference = "op://Agents/Netflix/password";
let directory: string;
let ledger: Ledger;
beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "looked-up-"));
  open();
});
afterEach(() => {
  ledger.close();
  forgetLookedUp();
  rmSync(directory, { recursive: true, force: true });
});
function open() {
  ledger = new Ledger(join(directory, "ledger.sqlite"));
  ledger.operatorDriver = "brain";
}
/** As the next daemon, which knows only what the ledger has. */
function restart() {
  ledger.close();
  forgetLookedUp();
  open();
}

test("only the password itself is replaced, and not where it is part of something else", () => {
  for (const value of ["1234", "sun+flower", "sun+flower-2"]) keepLookedUpOut({ reference, value });
  keepLookedUpOut({ reference: "op://Agents/Netflix/username", value: "bex@example.com" });
  for (const [text, kept] of [
    ["The PIN is 1234.", "The PIN is [password]."],
    ["Order 812345 of 12340 euros", "Order 812345 of 12340 euros"],
    ["sun+flower-2, before it sun+flower", "[password], before it [password]"],
    ["It belongs to bex@example.com", "It belongs to bex@example.com"],
    ["The password is on the fridge", "The password is on the fridge"],
  ] as const)
    expect(withoutPasswords(text)).toBe(kept);
});

test.each([false, true])(
  "what was looked up before a restart still stays out (cut from the thread: %p)",
  (isCut) => {
    startSession(ledger, "mac");
    lookUp(ledger, "mac", { isCut });
    lookUp(ledger, "mac", { field: "username", value: "bex@example.com", isCut });
    restart();
    expect(withoutTokens("bex@example.com with Tangerine-42")).toBe(
      "bex@example.com with [password]",
    );
  },
);

test("a recap, a brief and an older conversation have all but the password", () => {
  startSession(ledger, "mac");
  const at = "2027-01-02T09:00:00.000Z";
  connectCall(ledger, "mac", "call", at);
  exchange(ledger, "mac", "My Netflix password?", "It is Tangerine-42. Anything else?");
  keepLookedUpOut({ reference, value: "Tangerine-42" });

  const recap = new CallEpisodeStore(ledger.database).save({
    episodeId: "episode",
    voiceSessionId: "mac",
    providerSessionId: "call",
    startedAt: at,
    endedAt: at,
    registerArc: "friendly",
    summary: "Netflix opens with Tangerine-42. The sister comes on Friday.",
    openLoops: ["Change Tangerine-42"],
    topics: ["Netflix"],
    turnCount: 4,
    source: "synthesized",
  });
  expect(recap).toMatchObject({
    summary: "Netflix opens with [password]. The sister comes on Friday.",
    openLoops: ["Change [password]"],
  });
  const calls = new CallRecords(ledger.database);
  calls.saveBrief("mac", "call", "Netflix opens with Tangerine-42.");
  const now = { writing: () => false, canWrite: true };
  expect(calls.get("mac", "call", now)!.brief).toEqual({
    state: "ready",
    text: "Netflix opens with [password].",
  });

  archive("mac");
  expect(readArchivedText(ledger.database, "mac")).toContain("It is [password]. Anything else?");
  expect(
    ledger.database.query("SELECT text FROM archived_transcripts").values().flat().join(),
  ).not.toContain("Tangerine");
});

test("a conversation that an earlier version withheld goes on without a Reset", () => {
  enrollPhone(ledger, PHONE);
  for (const id of ["mac", "old", "deleting"]) startSession(ledger, id);
  const at = "2026-12-20T09:00:00.000Z";
  connectCall(ledger, "mac", "call", at);
  const dinner = exchange(ledger, "mac", "Book the table for nine", "Booked.");
  exchange(ledger, "old", "My Netflix password?", "It is Tangerine-42.");
  lookUp(ledger, "old");
  ledger.database.run("UPDATE call_records SET private = 1, brief_due = 2");
  for (const id of ["mac", "old", "deleting"]) ledger.conversation.withhold(id);
  archive("old");
  expect(readArchivedText(ledger.database, "old")).toBe("");
  beginDeletion(ledger, "mac", "deleting");

  restart();
  expect(["mac", "old", "deleting"].map((id) => ledger.conversation.isWithheld(id))).toEqual([
    false,
    false,
    true,
  ]);
  expect(readArchivedText(ledger.database, "old")).toContain("It is [password].");
  const { events, calls } = conversationReader(ledger).page({ deviceId: PHONE });
  expect(events.map(({ taskId }) => taskId)).toContain(dinner);
  expect(calls).toMatchObject([{ call: { callId: "call" } }]);
  // A brief is written once the owner asks for it, and none of its own accord.
  expect(new CallRecords(ledger.database).briefsDue()).toEqual([]);
  expect(ledger.database.query("SELECT private FROM call_records").values()).toEqual([[0]]);
});

/** As it is once a newer conversation has taken its place. */
function archive(sessionId: string) {
  ledger.database.run(
    "UPDATE conversation_legs SET archived_through_sequence = ? WHERE session_id = ?",
    [ledger.sessionEventSequence(sessionId), sessionId],
  );
  writeArchive(ledger.database, sessionId);
}
