import { expect, test } from "bun:test";
import { createSceneJudge, followScene, HANG_UP_AFTER_MS } from "./scene-end.ts";

const her = (at: number, transcript: string) => ({
  at,
  type: "session.output_transcript.delta",
  transcript,
});
const them = (at: number, transcript: string) => ({
  ...her(at, transcript),
  type: "partner.session.output_transcript.delta",
});
const goodbye = [her(1_000, "Bye then."), them(2_000, "Bye!")];

test("hangs up once a finished call has been quiet for long enough to do it herself", async () => {
  let asked = 0;
  const follow = followScene(async () => {
    asked += 1;
    return true;
  });
  expect(await follow(goodbye, 5_000, false)).toMatchObject({ both: true, hangUp: false });
  expect(asked).toBe(0);
  const later = 2_000 + HANG_UP_AFTER_MS;
  expect(await follow(goodbye, later, false)).toMatchObject({ over: true, hangUp: false });
  expect(await follow(goodbye, later + 250, false)).toMatchObject({ over: true, hangUp: true });
  expect(asked).toBe(1);
});

test("somebody who speaks up while the model is asked keeps the call", async () => {
  const follow = followScene(async () => true);
  expect(await follow(goodbye, 20_000, false)).toMatchObject({ hangUp: false });
  const more = [...goodbye, them(20_100, "Oh wait, one more thing.")];
  expect(await follow(more, 20_250, false)).toMatchObject({ over: false, hangUp: false });
});

test("work that outlasts the goodbye leaves her time to say what came of it", async () => {
  const follow = followScene(async () => true);
  await follow(goodbye, 30_000, true);
  for (const now of [30_250, 35_000, 41_000])
    expect(await follow(goodbye, now, false)).toMatchObject({ waiting: false, hangUp: false });
  expect(await follow(goodbye, 42_000, false)).toMatchObject({ hangUp: true });
});

test("a quiet call that is not over stays up, and is asked about once for each silence", async () => {
  let asked = 0;
  const follow = followScene(async () => {
    asked += 1;
    return false;
  });
  for (const now of [20_000, 21_000, 60_000])
    expect(await follow(goodbye, now, false)).toMatchObject({ hangUp: false });
  expect(asked).toBe(1);
  await follow([...goodbye, them(61_000, "Oh, one more thing.")], 80_000, false);
  expect(asked).toBe(2);
});

test("never hangs up on work in progress, or before both sides have spoken", async () => {
  const follow = followScene(async () => true);
  expect(await follow(goodbye, 60_000, true)).toMatchObject({ hangUp: false });
  expect(await follow([her(1_000, "Hello?")], 60_000, false)).toMatchObject({
    both: false,
    hangUp: false,
  });
});

test("somebody who said goodbye is known to be gone before a hold would be resumed", async () => {
  const follow = followScene(async () => true, 6_000);
  // Not before the model was asked, nor while she still saves something.
  expect(await follow(goodbye, 7_000, false)).toMatchObject({ waiting: false });
  expect(await follow(goodbye, 8_500, true)).toMatchObject({ over: true, waiting: false });
  expect(await follow(goodbye, 9_000, false)).toMatchObject({ waiting: false, hangUp: false });
});

test("a call on hold is waiting, also while she works", async () => {
  const follow = followScene(async () => false, 6_000);
  const hold = [her(1_000, "Do you have it?"), them(2_000, "Hold on, I'll look.")];
  expect(await follow(hold, 8_500, true)).toMatchObject({ waiting: true, hangUp: false });
});

const answering = (answer: unknown, status = 200) =>
  createSceneJudge({
    apiKey: "test",
    fetch: (async () =>
      Response.json({ answers: [answer] }, { status })) as unknown as typeof fetch,
  })([{ at: 0, role: "user", text: "Bye!" }]);

test("only a confident answer ends a call, and a failed request does not", async () => {
  expect(await answering({ choice: "over", confidence: 0.95 })).toBe(true);
  expect(await answering({ choice: "over", confidence: 0.5 })).toBe(false);
  expect(await answering({ choice: "open", confidence: 0.95 })).toBe(false);
  expect(await answering({ choice: "over", confidence: 0.95 }, 500)).toBe(false);
});
