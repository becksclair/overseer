import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readArchivedText, writeArchive } from "./conversation-archive.ts";
import { Ledger } from "./ledger.ts";
import { exchange, startSession } from "./main-conversation-fixture.ts";

let directory: string;
let ledger: Ledger;
beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "archived-words-"));
  ledger = new Ledger(join(directory, "ledger.sqlite"));
});
afterEach(() => {
  ledger.close();
  rmSync(directory, { recursive: true, force: true });
});

const ANSWER =
  "The Airbnb PIN is 4821. WiFi password: blue heron 77. Your verification code 882211. IBAN ES9121000418450200051332.";

/** As it is once a newer conversation has taken its place. */
function archive() {
  startSession(ledger, "rental");
  exchange(ledger, "rental", "How do we get in?", `${ANSWER} The key is sk-live-abcdefgh1234.`);
  ledger.database.run("UPDATE conversation_legs SET archived_through_sequence = ?", [
    ledger.sessionEventSequence("rental"),
  ]);
  writeArchive(ledger.database, "rental");
}
const stored = () => {
  const pointer = ledger.contextPointers.getByRef("rental", "archived_session", "rental")!;
  const [text] = ledger.database.query("SELECT text FROM archived_transcripts").values().flat();
  return { summary: pointer.summary, text: String(text) };
};
/** The sessions in which a search finds these words. */
const found = (words: string) =>
  ledger.database
    .query("SELECT session_id FROM archived_transcripts WHERE archived_transcripts MATCH ?")
    .values(`"${words}"`)
    .flat();

test("an older conversation is read and found with its codes and numbers, and without an access key", () => {
  archive();
  for (const text of [readArchivedText(ledger.database, "rental")!, stored().text]) {
    expect(text).toContain(ANSWER);
    expect(text).not.toContain("abcdefgh1234");
  }
  expect(stored().summary).toContain("The Airbnb PIN is 4821.");
  expect(found("4821")).toEqual(["rental"]);
});

test("one that an earlier version stored with words left out is whole after the next start", () => {
  archive();
  const whole = stored();
  ledger.database.run(`UPDATE archived_transcripts SET text = replace(text, '4821', '[REDACTED]')`);
  ledger.database.run(
    `UPDATE context_pointers SET summary = replace(summary, '4821', '[REDACTED]')`,
  );
  expect(found("4821")).toEqual([]);
  ledger.close();
  ledger = new Ledger(join(directory, "ledger.sqlite"));
  expect(stored()).toEqual(whole);
  expect(found("4821")).toEqual(["rental"]);
});
