import { expect, test } from "bun:test";
import { bootstrapFrame, readBootstrap } from "./control-bootstrap.ts";

const bootstrap = {
  mode: "resume",
  sessionId: "earlier",
  provider: "openai",
  clientId: "this-computer",
  afterSequence: 7,
};
const frame = (request: unknown): unknown => bootstrapFrame(readBootstrap(request)!);

test("the daemon hears whether the conversation goes on in the leg of a connection", () => {
  const goesOn = {
    type: "resume",
    sessionId: "earlier",
    provider: "openai",
    owner: "desktop",
    afterSequence: 7,
  };
  expect(frame(bootstrap)).toMatchObject(goesOn);
  expect(frame(bootstrap)).not.toHaveProperty("visit");
  expect(frame({ ...bootstrap, visit: true })).toMatchObject({ ...goesOn, visit: true });
});

test("the daemon hears that the window shows every kind of card, also of other devices", () => {
  expect(frame(bootstrap)).toMatchObject({
    actionApprovalCards: 1,
    pluginApprovalCards: 1,
    messageApprovalCards: 1,
    chatApprovalCards: 1,
    chatRepeatWarnings: 1,
    messageApprovalReasons: 1,
    longApprovalCards: 1,
    approvalCardLanguage: 1,
    approvalFilePreviews: 2,
    draftCards: 1,
    reminderPauseCards: 1,
    reminderCreateCards: 1,
    reminderMoveCards: 1,
    conversationCards: 1,
  });
});

test("a connection for something else is refused", () => {
  for (const wrong of [
    undefined,
    { ...bootstrap, mode: "watch" },
    { ...bootstrap, sessionId: "" },
    { ...bootstrap, clientId: undefined },
    { ...bootstrap, afterSequence: -1 },
    { ...bootstrap, visit: "yes" },
  ])
    expect(readBootstrap(wrong)).toBeUndefined();
});
