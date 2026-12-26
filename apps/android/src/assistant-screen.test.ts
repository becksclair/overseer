import { expect, test } from "bun:test";
import { ownClock } from "@overseer/test-support/clock";
import { AssistantScreenShare, type ScreenCall, type ScreenControl } from "./assistant-screen.ts";

ownClock();

const call = { sessionId: "session", connectionEpoch: 3, voiceCallId: "voice" };
const ready = (id: string) => ({
  enabled: true,
  available: true,
  captureId: id,
  appName: "Browser",
  expiresAt: Date.now() + 30_000,
});

function harness() {
  let current: ScreenCall | undefined;
  const frames: ScreenControl[] = [];
  const discarded: string[] = [];
  const chips: (string | undefined)[] = [];
  const share = new AssistantScreenShare({
    current: () => current,
    render: (app) => chips.push(app),
    discard: (id) => discarded.push(id),
    send: async (message) => {
      frames.push(message);
      return true;
    },
  });
  return {
    share,
    frames,
    discarded,
    chips,
    current(value?: ScreenCall) {
      current = value;
    },
  };
}

test("only a consumed invocation can offer its capture, after the exact voice call is ready", () => {
  const h = harness();
  h.share.status(ready("other"));
  h.share.arm("invoked");
  h.share.status(ready("other"));
  expect(h.chips).toEqual([]);
  h.share.status(ready("invoked"));
  h.share.bind("invoked", call);
  expect(h.chips).toEqual(["Browser"]);
  expect(h.frames).toEqual([]);
  for (const wrong of [
    { ...call, voiceCallId: "new" },
    { ...call, sessionId: "other" },
    { ...call, connectionEpoch: 4 },
  ]) {
    h.current(wrong);
    h.share.offer();
  }
  expect(h.frames).toEqual([]);
  h.current(call);
  h.share.offer();
  h.share.offer();
  expect(h.frames).toEqual([{ ...call, captureId: "invoked", type: "android.screen.offer" }]);
  h.share.clear();
});

test("replacement clears an in-flight read and stale consumed messages cannot dismiss the new chip", () => {
  const h = harness();
  h.current(call);
  h.share.arm("first");
  h.share.bind("first", call);
  h.share.status(ready("first"));
  const read = { ...call, type: "android.screen.read", captureId: "first", requestId: "read" };
  h.share.receive({ ...read, connectionEpoch: 4 });
  h.share.receive(read);
  h.share.receive(read);
  expect(h.frames.map((f) => f.type)).toEqual(["android.screen.offer", "android.screen.result"]);
  expect(h.chips.at(-1)).toBe("Browser");
  h.share.arm("second");
  h.share.receive({ ...read, type: "android.screen.consumed" });
  h.share.bind("second", call);
  h.share.status(ready("second"));
  expect(h.frames.map((f) => [f.type, f.captureId])).toEqual([
    ["android.screen.offer", "first"],
    ["android.screen.result", "first"],
    ["android.screen.clear", "first"],
    ["android.screen.offer", "second"],
  ]);
  h.share.receive({ ...read, captureId: "second", type: "android.screen.consumed" });
  expect(h.discarded).toEqual(["first", "second"]);
  expect(h.chips.at(-1)).toBeUndefined();
  expect(h.frames).toHaveLength(4);
});

test("Clear discards even before the callback and expired or withdrawn text cannot be read", () => {
  for (const reason of ["cleared", "expired", "withdrawn", "disconnected"]) {
    const h = harness();
    h.current(call);
    h.share.arm("id");
    h.share.bind("id", call);
    if (reason === "cleared") h.share.clear();
    h.share.status(ready("id"));
    if (reason === "expired") h.share.status({ ...ready("id"), expiresAt: 1 });
    if (reason === "withdrawn") h.share.status({ ...ready("id"), systemAllowed: false });
    if (reason === "disconnected") h.current();
    h.share.receive({ ...call, type: "android.screen.read", captureId: "id", requestId: "r" });
    expect(h.frames.some((f) => f.type === "android.screen.result")).toBe(false);
    expect(h.discarded).toEqual(["id"]);
  }
});
