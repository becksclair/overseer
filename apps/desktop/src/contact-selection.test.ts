import { expect, test } from "bun:test";
import { CONTACT_LOOKUP_INSTRUCTION, parseCommandEnvelope } from "@overseer/protocol";
import { contactSelection, opensContactDialog } from "./contact-selection.ts";

test("only /contact opens a local selection, never an inline name or a file", () => {
  for (const draft of ["Find Ada", "/contacts", "Show /contact Ada", "call:contacts_find_name {}"])
    expect(opensContactDialog(draft, true, false)).toBe(false);
  expect(opensContactDialog("/contact", true, false)).toBe(true);
  expect(() => opensContactDialog("/contact Ada", true, false)).toThrow("separately");
  expect(() => opensContactDialog("/contact", false, false)).toThrow("local");
  expect(() => opensContactDialog("/contact", true, true)).toThrow("attachments");
});

test("only the separate field supplies an exact one-use prefix for the original connection", () => {
  const owner = { sessionId: "fixture", connectionEpoch: 1 };
  const select = contactSelection(owner);
  expect(() => select("  ", owner, "task", "openai")).toThrow("prefix");
  const command = select("Áda", owner, "task", "openai");
  expect(parseCommandEnvelope(command)).toMatchObject({
    source: "desktop",
    type: "TaskSteer",
    ingestionPolicy: "exclude",
    payload: { instruction: CONTACT_LOOKUP_INSTRUCTION, contactNamePrefix: "Áda" },
  });
  expect(CONTACT_LOOKUP_INSTRUCTION).not.toContain("Áda");
  expect(() => select("Grace", owner, "task", "openai")).toThrow("changed");
  for (const changed of [
    undefined,
    { ...owner, connectionEpoch: 2 },
    { ...owner, sessionId: "other" },
  ])
    expect(() => contactSelection(owner)("Ada", changed, "task", "openai")).toThrow("changed");
});
