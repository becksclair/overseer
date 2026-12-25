import { expect, test } from "bun:test";
import { EXCLUDE_CAPTURE, resultDetails, resultSources } from "./source-labels.ts";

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

test("a screen, a password, arbitrary code and someone else's call are kept out whatever they say", () => {
  for (const source of ["sky-cua", "onepassword", "node-repl", "phone_caller", "unknown"]) {
    expect(stored(source)).toBeUndefined();
    expect(stored(source, { sourceLabels: [] })).toBeUndefined();
    expect(resultSources(source, { sourceLabels: [] })).toBeUndefined();
  }
  expect(stored("daemon", { privateContext: true })).toBeUndefined();
  expect(stored("a-new-plugin", { preserveCapture: false })).toBeUndefined();
});

test("a result from before labels is known by its fence, or stays kept out", () => {
  expect(resultSources("google-calendar", EXCLUDE_CAPTURE)).toEqual([{ kind: "calendar" }]);
  expect(resultSources("context_pointer_untrusted", EXCLUDE_CAPTURE)).toBeUndefined();
  expect(resultSources("daemon", EXCLUDE_CAPTURE)).toBeUndefined();
});
