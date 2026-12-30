import { expect, test } from "bun:test";
import { ErrandPoints } from "./errand-points.ts";

test("the points of an errand are read once, and nobody waits for them", async () => {
  const asked: string[] = [];
  const first = Promise.withResolvers<readonly string[]>();
  const later = Promise.withResolvers<readonly string[]>();
  const answers = [first, later];
  const points = new ErrandPoints(
    (brief) => {
      asked.push(brief);
      return answers.shift()!.promise;
    },
    () => {},
  );
  expect(points.of("errand", "Ask for the hours.")).toBeUndefined();
  expect(points.of("errand", "Ask for the hours.")).toBeUndefined();
  first.resolve(["The hours"]);
  await first.promise;
  expect(points.of("errand", "Ask for the hours.")).toEqual(["The hours"]);
  expect(asked).toEqual(["Ask for the hours."]);

  // The owner wants something else, and what was read for the old errand does not stand for it.
  expect(points.of("errand", "Ask for the price.")).toBeUndefined();
  later.resolve(["The price"]);
  await later.promise;
  expect(points.of("errand", "Ask for the price.")).toEqual(["The price"]);
  expect(asked).toHaveLength(2);
});

test("points that come too late are not those of the errand as it stands by then", async () => {
  const slow = Promise.withResolvers<readonly string[]>();
  const points = new ErrandPoints(
    (brief) => (brief === "Old" ? slow.promise : Promise.resolve(["New"])),
    () => {},
  );
  points.of("errand", "Old");
  points.of("errand", "New");
  slow.resolve(["Old"]);
  await slow.promise;
  expect(points.of("errand", "New")).toEqual(["New"]);
});

test("points that cannot be read are not asked for again and again", async () => {
  const errors: unknown[] = [];
  let asked = 0;
  const points = new ErrandPoints(
    async () => {
      asked += 1;
      throw new Error("No answer.");
    },
    (error) => errors.push(error),
  );
  for (let reading = 0; reading < 3; reading += 1) {
    expect(points.of("errand", "Ask for the hours.")).toBeUndefined();
    await Bun.sleep(0);
  }
  expect(asked).toBe(1);
  expect(errors).toHaveLength(1);

  // The next time it is dialed is another call.
  points.forget("errand");
  points.of("errand", "Ask for the hours.");
  expect(asked).toBe(2);
});
