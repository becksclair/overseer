import { expect, test } from "bun:test";
import {
  CONTACT_LOOKUP_INSTRUCTION,
  DRIVE_LOOKUP_INSTRUCTION,
  WINDOW_LOOKUP_INSTRUCTION,
  parseCommandEnvelope,
} from "@overseer/protocol";
import { desktopLookup, desktopWindowLookup, lookupCommand } from "./personal-lookup.ts";

test("only /contact opens a local selection, never an inline name or a file", () => {
  for (const draft of ["Find Ada", "/contacts", "Show /contact Ada", "call:contacts_find_name {}"])
    expect(lookupCommand(draft, true, false)).toBeUndefined();
  expect(lookupCommand("/contact", true, false)).toBe("/contact");
  expect(() => lookupCommand("/contact Ada", true, false)).toThrow("separately");
  expect(() => lookupCommand("/contact", false, false)).toThrow("local");
  expect(() => lookupCommand("/contact", true, true)).toThrow("attachments");
});

test("only the separate field supplies an exact one-use prefix for the original connection", () => {
  const owner = { sessionId: "fixture", connectionEpoch: 1, provider: "openai" as const };
  const select = desktopLookup(owner, "/contact");
  expect(() => select("  ", owner, "task")).toThrow("prefix");
  const command = select("Áda", owner, "task");
  expect(parseCommandEnvelope(command)).toMatchObject({
    source: "desktop",
    type: "TaskSteer",
    ingestionPolicy: "exclude",
    payload: { instruction: CONTACT_LOOKUP_INSTRUCTION, contactNamePrefix: "Áda" },
  });
  expect(CONTACT_LOOKUP_INSTRUCTION).not.toContain("Áda");
  expect(() => select("Grace", owner, "task")).toThrow("changed");
  for (const changed of [
    undefined,
    { ...owner, connectionEpoch: 2, provider: "openai" as const },
    { ...owner, sessionId: "other" },
  ])
    expect(() => desktopLookup(owner, "/contact")("Ada", changed, "task")).toThrow("changed");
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
  const owner = { sessionId: "fixture", connectionEpoch: 1, provider: "openai" as const };
  const select = desktopLookup(owner, "/drive");
  const parsed = parseCommandEnvelope(select("ignored", owner, "task"));
  expect(parsed).toMatchObject({
    type: "TaskSteer",
    source: "desktop",
    ingestionPolicy: "exclude",
  });
  expect(parsed.payload).toEqual({ instruction: DRIVE_LOOKUP_INSTRUCTION, driveLookup: true });
  expect(() => select("", owner, "task")).toThrow("changed");
  for (const changed of [
    undefined,
    { ...owner },
    { ...owner, sessionId: "other" },
    { ...owner, connectionEpoch: 2, provider: "openai" as const },
  ])
    expect(() => desktopLookup(owner, "/drive")("", changed, "task")).toThrow("changed");
});

test("only /look opens a local window picker, with no inline arguments or attachments", () => {
  for (const draft of [
    "Look at my screen",
    "/looking",
    "Try /look",
    WINDOW_LOOKUP_INSTRUCTION,
    "call:sky_cua_observe {}",
  ])
    expect(lookupCommand(draft, true, false)).toBeUndefined();
  expect(lookupCommand("/look", true, false)).toBe("/look");
  expect(() => lookupCommand("/look Safari", true, false)).toThrow("itself");
  expect(() => lookupCommand("/look\n123", true, false)).toThrow("itself");
  expect(() => lookupCommand("/look", false, false)).toThrow("local");
  expect(() => lookupCommand("/look", true, true)).toThrow("attachments");
});

test("window lookup confirmation sends fixed instruction and strict target without title, once on this connection", () => {
  const owner = { sessionId: "fixture", connectionEpoch: 1, provider: "openai" as const };
  const target = { pid: 512, windowId: 4096, bundleId: "com.apple.TextEdit" };
  const select = desktopWindowLookup(owner);
  expect(() => select(undefined, owner, "task")).toThrow("eligible window");
  expect(() =>
    select({ ...target, title: "Secret" } as unknown as typeof target, owner, "task"),
  ).toThrow("eligible window");
  const parsed = parseCommandEnvelope(select(target, owner, "task"));
  expect(parsed).toMatchObject({
    type: "TaskSteer",
    source: "desktop",
    ingestionPolicy: "eligible",
  });
  expect(parsed.payload).toEqual({
    instruction: WINDOW_LOOKUP_INSTRUCTION,
    windowLookup: target,
  });
  expect(parsed.type).toBe("TaskSteer");
  if (parsed.type === "TaskSteer") {
    expect("title" in (parsed.payload.windowLookup ?? {})).toBe(false);
  }
  expect(() => select(target, owner, "task")).toThrow("changed");
  for (const changed of [
    undefined,
    { ...owner },
    { ...owner, sessionId: "other" },
    { ...owner, connectionEpoch: 2, provider: "openai" as const },
  ])
    expect(() => desktopWindowLookup(owner)(target, changed, "task")).toThrow("changed");
});
