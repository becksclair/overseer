import { expect, test } from "bun:test";
import { ownClock } from "@overseer/test-support/clock";
import { AndroidScreenCapture } from "./android-screen.ts";

ownClock();

test("an offer lasts until the phone withdraws it or it is used, not for a time of its own", async () => {
  const sent: string[] = [];
  const socket = {
    send(message: string) {
      sent.push(JSON.parse(message).type);
      return 1;
    },
  };
  const capture = new AndroidScreenCapture("voice-1", 1, "capture-1", socket as never, () => {});
  await Bun.sleep(10 * 60_000);
  expect(capture.signal.aborted).toBeFalse();
  expect(sent).toEqual([]);
  capture.finish();
  expect(capture.signal.aborted).toBeTrue();
  expect(sent).toEqual(["android.screen.consumed"]);
});

test("the phone is asked for its text once, and it is kept only while it is on offer", async () => {
  const sent: { type: string; requestId?: string }[] = [];
  const socket = { send: (message: string) => sent.push(JSON.parse(message)) };
  const capture = new AndroidScreenCapture("voice-1", 1, "capture-1", socket as never, () => {});
  const first = capture.read();
  capture.receive(sent[0]!.requestId, "Free until 16 January");
  expect(await first).toBe("Free until 16 January");
  expect(await capture.read()).toBe("Free until 16 January");
  expect(sent.map(({ type }) => type)).toEqual(["android.screen.read"]);
  capture.finish();
  expect(await capture.read()).toBe("");
});
