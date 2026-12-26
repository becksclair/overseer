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
