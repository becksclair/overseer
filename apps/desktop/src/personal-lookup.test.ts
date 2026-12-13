import { expect, test } from "bun:test";
import {
  CONTACT_LOOKUP_INSTRUCTION,
  DRIVE_LOOKUP_INSTRUCTION,
  parseCommandEnvelope,
} from "@overseer/protocol";
import { desktopLookup, lookupCommand } from "./personal-lookup.ts";

test("only /contact opens a local selection, never an inline name or a file", () => {
  for (const draft of ["Find Ada", "/contacts", "Show /contact Ada", "call:contacts_find_name {}"])
    expect(lookupCommand(draft, true, false)).toBeUndefined();
  expect(lookupCommand("/contact", true, false)).toBe("/contact");
  expect(() => lookupCommand("/contact Ada", true, false)).toThrow("separately");
  expect(() => lookupCommand("/contact", false, false)).toThrow("local");
  expect(() => lookupCommand("/contact", true, true)).toThrow("attachments");
});

test("only the separate field supplies an exact one-use prefix for the original connection", () => {
  const owner = { sessionId: "fixture", connectionEpoch: 1 };
  const select = desktopLookup(owner, "/contact");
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
    expect(() => desktopLookup(owner, "/contact")("Ada", changed, "task", "openai")).toThrow(
      "changed",
    );
});

test("only /drive opens a local confirmation, with no inline file or name", () => {
  for (const draft of ["Check my doc", "/drives", "Try /drive", DRIVE_LOOKUP_INSTRUCTION])
    expect(lookupCommand(draft, true, false)).toBeUndefined();
  expect(lookupCommand("/drive", true, false)).toBe("/drive");
  expect(() => lookupCommand("/drive other-doc", true, false)).toThrow("itself");
  expect(() => lookupCommand("/drive", false, false)).toThrow("local");
  expect(() => lookupCommand("/drive", true, true)).toThrow("attachments");
});

test("Drive confirmation sends only the fixed prompt and flag, once on this connection", () => {
  const owner = { sessionId: "fixture", connectionEpoch: 1 };
  const select = desktopLookup(owner, "/drive");
  const parsed = parseCommandEnvelope(select("ignored", owner, "task", "openai"));
  expect(parsed).toMatchObject({
    type: "TaskSteer",
    source: "desktop",
    ingestionPolicy: "exclude",
  });
  expect(parsed.payload).toEqual({ instruction: DRIVE_LOOKUP_INSTRUCTION, driveLookup: true });
  expect(() => select("", owner, "task", "openai")).toThrow("changed");
  for (const changed of [
    undefined,
    { ...owner },
    { ...owner, sessionId: "other" },
    { ...owner, connectionEpoch: 2 },
  ])
    expect(() => desktopLookup(owner, "/drive")("", changed, "task", "openai")).toThrow("changed");
});
