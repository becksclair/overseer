import { expect, test } from "bun:test";
import { parseEditableMarkdownTable } from "@overseer/protocol";
import { settle } from "./component-fixture.ts";
import { createTableEdits, type TablePlace } from "./table-edits.ts";

const table = (plan: string) =>
  parseEditableMarkdownTable(`| Day | Plan |\n| --- | --- |\n| Mon | ${plan} |`)!;
const place: TablePlace = { key: "row:0", rowId: "row", sessionId: "phone", at: 1 };

function setup() {
  const lost: string[][] = [];
  const edits = createTableEdits({ onLost: (...what) => lost.push(what) });
  return { edits, lost };
}

const refuseGone = () => Promise.reject(new Error("That part of the chat is gone."));

test("an edit outlives its card, and a card that comes back sees how sending it went", async () => {
  const { edits, lost } = setup();
  const leave = edits.watch("row:0", () => {});
  edits.edit(place, table("Ferry"));
  leave();
  expect(edits.get("row:0")!.draft).toEqual(table("Ferry"));

  let arrive!: () => void;
  const sent: string[] = [];
  const send = (markdown: string) => {
    sent.push(markdown);
    return new Promise<void>((resolve) => (arrive = resolve));
  };
  void edits.submit(place, table("Ferry"), send);
  void edits.submit(place, table("Ferry"), send);
  expect(sent).toHaveLength(1);
  // Reading the chat anew neither ends it nor allows a second one.
  edits.release(() => true);
  expect(edits.get("row:0")!.state).toBe("submitting");
  arrive();
  await settle();
  expect(edits.get("row:0")!.state).toBe("submitted");
  expect(lost).toEqual([]);
});

test("what cannot be sent is said on its card, or comes back if there is none", async () => {
  const { edits, lost } = setup();
  const leave = edits.watch("row:0", () => {});
  await edits.submit(place, table("Ferry"), refuseGone);
  expect(edits.get("row:0")).toMatchObject({
    state: "editing",
    error: "That part of the chat is gone.",
  });
  expect(lost).toEqual([]);

  leave();
  await edits.submit(place, table("Ferry"), refuseGone);
  expect(edits.get("row:0")).toBeUndefined();
  expect(lost).toHaveLength(1);
  expect(lost[0]![0]).toContain("| Mon | Ferry |");
  expect(lost[0]![1]).toStartWith("That part of the chat is gone.");
});

test("an edit comes back once its message is gone, and not after the device was signed out", async () => {
  const { edits, lost } = setup();
  edits.edit(place, table("Ferry"));
  edits.release(({ sessionId }) => sessionId !== "phone");
  expect(lost).toEqual([]);
  edits.release(({ rowId }) => rowId === "row");
  expect(lost.map(([markdown]) => markdown)).toEqual([expect.stringContaining("Ferry")]);

  let refuse!: () => void;
  void edits.submit(
    place,
    table("Private"),
    () => new Promise((_, reject) => (refuse = () => reject(new Error("Gone")))),
  );
  edits.clear();
  refuse();
  await settle();
  expect(lost).toHaveLength(1);
  expect(edits.get("row:0")).toBeUndefined();
});
