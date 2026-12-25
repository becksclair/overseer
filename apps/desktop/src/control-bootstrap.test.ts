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
  expect(frame(bootstrap)).toEqual(goesOn);
  expect(frame({ ...bootstrap, visit: true })).toEqual({ ...goesOn, visit: true });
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
