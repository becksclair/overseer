import { expect, test } from "bun:test";
import {
  draftCardControlMessageSchema,
  draftEditPayloadSchema,
  draftMessageSchema,
  type DraftMessage,
} from "./draft-card.ts";

const recipient = { name: "Díaz,  Ana", address: "fixture@example.invalid" };
const message = { recipient, subject: "Gate  B", body: "  First\r\n\tSecond\n\nLast  " };
const edit = { draftId: "daemon:draft:fixture", baseRevision: 1, revisionHash: "a".repeat(64) };
const card = {
  type: "draft.card",
  sessionId: "session",
  connectionEpoch: 1,
  draft: {
    state: "pending",
    draftId: edit.draftId,
    taskId: "task",
    revision: 2,
    revisionHash: "b".repeat(64),
    expiresAt: 123,
    channel: "Team  chat",
    ...message,
  },
} as const;

function expectRejectedMessage(fields: Partial<DraftMessage>) {
  expect(draftMessageSchema.safeParse({ ...message, ...fields }).success).toBe(false);
  const draft = { ...card.draft, ...fields };
  expect(draftCardControlMessageSchema.safeParse({ ...card, draft }).success).toBe(false);
}

test("single-line fields reject padding, line breaks and hidden formatting on every revision", () => {
  for (const text of [
    " padded",
    "padded ",
    "  ",
    "\u200D\uFE0F",
    "a\tb",
    "a\rb",
    "a\nb",
    "a\u0085b",
    "a\u2028b",
    "a\u2029b",
    "a\u202Eb",
    "a\u2066b",
    "a\u200Bb",
    "a\u00ADb",
    "a\u0000b",
    "a\u034Fb",
    "a\u3164b",
    "a\uD800b",
  ]) {
    expectRejectedMessage({ recipient: { ...recipient, name: text } });
    expectRejectedMessage({ recipient: { ...recipient, address: text } });
    expectRejectedMessage({ subject: text });
    expect(
      draftEditPayloadSchema.safeParse({ ...edit, subject: text, body: message.body }).success,
    ).toBe(false);
    const draft = { ...card.draft, channel: text };
    expect(draftCardControlMessageSchema.safeParse({ ...card, draft }).success).toBe(false);
  }
});

test("only the address rejects recipient list separators", () => {
  for (const address of ["a,b", "a; b"]) {
    expectRejectedMessage({ recipient: { ...recipient, address } });
  }
  for (const address of ["@team", "#general", "U012ABC", "+1 (555) 010 1234", recipient.address]) {
    const value = { ...message, recipient: { ...recipient, address }, subject: "確認,  明日; 👩‍⚕️" };
    expect(draftMessageSchema.parse(value)).toEqual(value);
  }
});

test("proposals, edits and cards keep multilingual prose and multiline spacing verbatim", () => {
  const body = message.body + "\nمی\u200Cروم 👨‍👩‍👧  ❤️";
  const value = { recipient: { ...recipient, name: "ليلى  王" }, body };
  expect(draftMessageSchema.parse(value)).toEqual(value);
  expect(draftEditPayloadSchema.parse({ ...edit, body })).toEqual({ ...edit, body });
  const revised = { ...card, draft: { ...card.draft, ...value } };
  expect(draftCardControlMessageSchema.parse(revised)).toEqual(revised);
});

test("a body must contain visible text and no hidden controls, even after edits", () => {
  for (const body of [
    " \n\t",
    "\u200D\uFE0F",
    "a\0b",
    "a\u202Eb",
    "a\u2069b",
    "a\u200Bb",
    "a\uD800b",
  ]) {
    expectRejectedMessage({ body });
    expect(draftEditPayloadSchema.safeParse({ ...edit, body }).success).toBe(false);
  }
});
