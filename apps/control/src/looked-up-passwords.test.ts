import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Sources } from "@overseer/protocol";
import { AttachmentStore } from "./attachments.ts";
import { CallEpisodeStore } from "./call-episodes.ts";
import { CallRecords } from "./call-records.ts";
import { withoutTokens } from "./context-pointers.ts";
import { readArchivedText, writeArchive } from "./conversation-archive.ts";
import { connectCall, conversationReader, lookUp, PHONE } from "./conversation-fixture.ts";
import { Ledger } from "./ledger.ts";
import { recordSources } from "./source-labels.ts";
import { forgetLookedUp, keepLookedUpOut, withoutPasswordsAndKeys } from "./looked-up-passwords.ts";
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
  for (const value of ["12-34", "sun+flower", "sun+flower-2"])
    keepLookedUpOut({ reference, value });
  keepLookedUpOut({ reference: "op://Agents/Netflix/username", value: "bex@example.com" });
  for (const [text, kept] of [
    ["The PIN is 12-34.", "The PIN is [password]."],
    ["Order 812-345 of 12-340 euros", "Order 812-345 of 12-340 euros"],
    ["sun+flower-2, before it sun+flower", "[password], before it [password]"],
    ["It belongs to bex@example.com", "It belongs to bex@example.com"],
    ["The password is on the fridge", "The password is on the fridge"],
  ] as const)
    expect(withoutPasswordsAndKeys(text)).toBe(kept);
});

test("an address from any field stays readable, and one with a login in it does not", () => {
  const field = (name: string, value: string) =>
    keepLookedUpOut({ reference: `op://Agents/Library/${name}`, value });
  field("email", "bex@example.com");
  field("website", "https://library.example.com/login");
  field("endpoint", "https://bex:sunflower@db.example/one");
  field("password", "kiln@Marigold.fern");
  const kept = withoutPasswordsAndKeys(
    "bex@example.com reads at https://library.example.com/login with kiln@Marigold.fern",
  );
  expect(kept).toBe("bex@example.com reads at https://library.example.com/login with [password]");
  expect(withoutPasswordsAndKeys("See https://bex:sunflower@db.example/one")).toBe(
    "See [password]",
  );
});

test("a looked-up number stays out of its answer, and the same number everywhere else stays", () => {
  const lookup = { kind: "connector", ref: "onepassword" } as const;
  for (const id of ["mac", "other"]) startSession(ledger, id);
  const reply = (sessionId: string, text: string, sources: Sources) =>
    recordSources(ledger.database, sessionId, exchange(ledger, sessionId, "Well?", text), sources);
  reply("mac", "The alarm PIN is 2027.", [lookup]);
  lookUp(ledger, "mac", { field: "PIN", value: "2027" });
  reply("mac", "In 2027 it costs 2027 euros.", [{ ...lookup, isCarried: true }]);
  reply("other", "Holidays in 2027.", []);
  restart();
  const archived = ["mac", "other"].map((id) => {
    archive(id);
    return readArchivedText(ledger.database, id);
  });
  expect(archived[0]).toContain("The alarm PIN is [password].");
  expect(archived[0]).toContain("In 2027 it costs 2027 euros.");
  expect(archived[1]).toContain("Holidays in 2027.");
  expect(withoutPasswordsAndKeys("PIN 2027 in 2027")).toBe("PIN 2027 in 2027");
});

test("every access key stays out, and codes, numbers, a WiFi password and a link do not", () => {
  const long = "aB3dE5fG7hJ9kL1mN3pQ";
  for (const key of [
    `github_pat_${long}`,
    `AKIA${long.slice(0, 16).toUpperCase()}`,
    `ya29.${long}x`,
    `glpat-${long}`,
    `ops_${long}`,
    `AWS_SECRET_ACCESS_KEY=${long}`,
    `API key: ${long}`,
    `postgres://bex:${long}@db.example`,
    `-----BEGIN PRIVATE KEY-----\n${long}\n-----END PRIVATE KEY-----`,
  ])
    expect(withoutPasswordsAndKeys(`Keep ${key} safe`)).not.toContain(long.slice(0, 16));
  const whole =
    "WiFi password: blue heron 77. Token: 482913. PIN 4821. ID 12345678Z. IBAN ES9121000418450200051332. https://table.example/cancel?token=aB3dE5fG7hJ9kL1mN3pQ";
  expect(withoutPasswordsAndKeys(whole)).toBe(whole);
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

test("a conversation that an earlier version withheld goes on without a Reset", async () => {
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
  // Pictures that one part of the conversation made can be saved from another.
  const attachments = new AttachmentStore(join(directory, "files"), ledger);
  await attachments.close();
  expect(attachments.sharesPictures("mac", "old")).toBe(true);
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
