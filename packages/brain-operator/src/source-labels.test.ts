import { expect, test } from "bun:test";
import { sourcesBeforeLabels } from "./index.ts";
import { EXCLUDE_CAPTURE, resultDetails, resultSources, SHOWN_RECEIPT } from "./source-labels.ts";

/** What a tool result comes from once it has been stored. */
const stored = (source: string, result: object = {}) =>
  resultSources(source, resultDetails(source, result));

test("a tool's own label is more exact than the name in its fence", () => {
  const label = { kind: "notes", ref: "vault", name: "Garden" } as const;
  expect(stored("obsidian")).toEqual([{ kind: "notes" }]);
  expect(stored("obsidian", { sourceLabels: [label] })).toEqual([label]);
  expect(stored("daemon")).toEqual([]);
  expect(stored("daemon", { sourceLabels: [{ kind: "mail" }] })).toEqual([{ kind: "mail" }]);
  expect(stored("a-new-plugin")).toEqual([{ kind: "connector", ref: "a-new-plugin" }]);
});

test("what was found from before sources were recorded does not stand for a secret", () => {
  expect(stored("daemon", { sourceLabels: "unknown" })).toEqual([{ kind: "outside" }]);
  expect(stored("daemon", { sourceLabels: "kept-out" })).toBe("kept-out");
});

test("only new observation receipts identify a look, and excluded tools cannot claim it", () => {
  expect(resultSources("sky-cua", SHOWN_RECEIPT)).toEqual([{ kind: "shown" }]);
  expect(resultSources("sky-cua", EXCLUDE_CAPTURE)).toBe("kept-out");
  for (const source of ["sky-cua", "phone_caller", "unknown"]) {
    expect(stored(source)).toBe("kept-out");
    expect(stored(source, { sourceLabels: [] })).toBe("kept-out");
    expect(resultSources(source, { sourceLabels: [] })).toBe("kept-out");
  }
  expect(stored("daemon", { privateContext: true })).toBe("kept-out");
  expect(stored("a-new-plugin", { preserveCapture: false })).toBe("kept-out");
});

test("a password lookup does not end what memory keeps, also one that an earlier version marked", () => {
  const sources = [{ kind: "connector" as const, ref: "onepassword" }];
  expect(stored("onepassword")).toEqual(sources);
  expect(resultSources("onepassword", EXCLUDE_CAPTURE)).toEqual(sources);
});

test("a stored memory with the name of its author is their words", () => {
  const sourceLabels = [{ kind: "memory" }, { kind: "memory", name: "Morgan" }];
  expect(resultSources("hindsight", { sourceLabels })).toEqual([
    { kind: "memory" },
    { kind: "outside", name: "Morgan" },
  ]);
  // So is what a cut left of the message that had read it.
  const payload = JSON.stringify({ removed: { labels: sourceLabels } });
  const drawnOn = sourcesBeforeLabels([{ sequence: 1, kind: "message", payload }]);
  expect(drawnOn(2)).toContainEqual({ kind: "outside", name: "Morgan" });
});

test("a result from before labels is known by its fence, or stays kept out", () => {
  expect(resultSources("google-calendar", EXCLUDE_CAPTURE)).toEqual([{ kind: "calendar" }]);
  expect(resultSources("node-repl", EXCLUDE_CAPTURE)).toEqual([{ kind: "script" }]);
  expect(resultSources("context_pointer_untrusted", EXCLUDE_CAPTURE)).toBe("kept-out");
  expect(resultSources("daemon", EXCLUDE_CAPTURE)).toBe("kept-out");
  // Every plugin had this fence then, also one that looks through a camera.
  expect(resultSources("portable-mcp", undefined)).toBe("unknown");
});
