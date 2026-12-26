import { expect, test } from "bun:test";
import { NothingDoneError } from "@overseer/operator-contract";
import { ANSWER_LOST, mayHaveActed, NO_SUCH_TOOL, toolFailure } from "./tool-failure.ts";

const NOT_KNOWN = "It is not known whether it did anything.";
/** An error whose own words must go nowhere. */
const failed = (kind: { code?: unknown; name?: string }) =>
  Object.assign(new Error("Bearer sk-invented at /home/ada/ledger.sqlite"), kind);

test("a failure says why in fixed words, and that its effect is not known", () => {
  const reasons = [
    [{ name: "TimeoutError" }, "it took too long"],
    [{ code: "ETIMEDOUT" }, "it took too long"],
    [{ code: "SQLITE_FULL" }, "the disk is full"],
    [{ code: "ENOSPC" }, "the disk is full"],
    [{ code: "SQLITE_BUSY_SNAPSHOT" }, "Overseer's records were in use just then"],
    [{ code: "SQLITE_IOERR_WRITE" }, "Overseer's records could not be read or written"],
    [{ code: "ECONNREFUSED" }, "the service could not be reached"],
    [{ code: "ECONNRESET" }, "the connection broke off"],
  ] as const;
  for (const [kind, reason] of reasons)
    expect(toolFailure(failed(kind))).toBe(`The tool failed: ${reason}. ${NOT_KNOWN}`);

  const unknown = `The tool failed for an unknown reason. ${NOT_KNOWN}`;
  for (const error of [
    failed({}),
    failed({ code: "sk-invented" }),
    failed({ code: 7 }),
    "sk",
    null,
  ])
    expect(toolFailure(error)).toBe(unknown);
  expect(toolFailure(failed({}), true)).toBe(`The tool failed: it was stopped. ${NOT_KNOWN}`);
});

test("only a host that knows it lets a failure say that nothing was done", () => {
  expect(toolFailure(new NothingDoneError(failed({ code: "SQLITE_FULL" })))).toBe(
    "The tool failed: the disk is full. Nothing was saved, sent or changed.",
  );
  expect(toolFailure(new NothingDoneError(failed({})))).toBe(
    "The tool failed for an unknown reason. Nothing was saved, sent or changed.",
  );
});

test("a record tells which failures may have had an effect", () => {
  // The first is all that records from before said.
  for (const told of ["The tool failed", toolFailure(), toolFailure(failed({}), true)])
    expect(mayHaveActed(told)).toBe(true);
  for (const told of [toolFailure(new NothingDoneError(failed({}))), NO_SUCH_TOOL, ANSWER_LOST, ""])
    expect(mayHaveActed(told)).toBe(false);
});
