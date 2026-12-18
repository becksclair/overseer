import { describe, expect, test } from "bun:test";
import {
  parseEditableMarkdownTable,
  serializeEditableMarkdownTable,
  type EditableMarkdownTable,
} from "./editable-table.ts";

describe("editable Markdown table codec", () => {
  test("parses a plain GFM table with alignments and escaped pipes", () => {
    const table = parseEditableMarkdownTable(
      [
        "| Task | Owner | Status |",
        "| :--- | :---: | ---: |",
        "| Draft \\| review | Kit | Ready |",
        "| Ship | 王 | Done |",
      ].join("\n"),
    );
    expect(table).toEqual({
      headers: ["Task", "Owner", "Status"],
      alignments: ["left", "center", "right"],
      rows: [
        ["Draft | review", "Kit", "Ready"],
        ["Ship", "王", "Done"],
      ],
    });
  });

  test("accepts optional title lines and YAML-like header metadata", () => {
    expect(
      parseEditableMarkdownTable(
        ["# Launch checklist", "", "| Step | Done |", "| --- | --- |", "| Test | yes |"].join("\n"),
      ),
    ).toEqual({
      title: "Launch checklist",
      headers: ["Step", "Done"],
      alignments: ["none", "none"],
      rows: [["Test", "yes"]],
    });
    expect(
      parseEditableMarkdownTable(
        [
          "---",
          'title: "Trip plan"',
          "---",
          "",
          "| Item | Cost |",
          "| :---: | --- |",
          "| Train | 40 |",
        ].join("\n"),
      ),
    ).toEqual({
      title: "Trip plan",
      headers: ["Item", "Cost"],
      alignments: ["center", "none"],
      rows: [["Train", "40"]],
    });
    expect(
      parseEditableMarkdownTable(
        ["title: Plain title", "", "| A | B |", "| --- | --- |", "| 1 | 2 |"].join("\n"),
      ),
    ).toEqual({
      title: "Plain title",
      headers: ["A", "B"],
      alignments: ["none", "none"],
      rows: [["1", "2"]],
    });
  });

  test("accepts tables without outer pipes and zero body rows", () => {
    expect(
      parseEditableMarkdownTable(["Name | Role", "--- | :---:", "Ada | Lead"].join("\n")),
    ).toEqual({
      headers: ["Name", "Role"],
      alignments: ["none", "center"],
      rows: [["Ada", "Lead"]],
    });
    expect(parseEditableMarkdownTable("| Only |\n| --- |")).toEqual({
      headers: ["Only"],
      alignments: ["none"],
      rows: [],
    });
  });

  test("accepts GFM empty header cells and normalizes ragged body row widths", () => {
    expect(
      parseEditableMarkdownTable(
        [
          "|  | Item | Notes |",
          "| --- | --- | --- |",
          "| 1 | Apples |",
          "| 2 | Pears | Fresh | Extra |",
        ].join("\n"),
      ),
    ).toEqual({
      headers: ["", "Item", "Notes"],
      alignments: ["none", "none", "none"],
      rows: [
        ["1", "Apples", ""],
        ["2", "Pears", "Fresh"],
      ],
    });
  });

  test("rejects malformed or non-table documents strictly", () => {
    const invalid = [
      "",
      "just prose",
      "| A | B |",
      "| A | B |\n| --- |",
      "| A | B |\n| --- | x |\n| 1 | 2 |",
      "| A | B |\n| --- | --- |\n| 1 | 2 |\n\ntrailing prose",
      "---\nno closing fence\n| A |\n| --- |",
      "Intro line\nSecond prose line\n| A |\n| --- |\n| 1 |",
    ];
    for (const source of invalid) expect(parseEditableMarkdownTable(source)).toBeNull();
  });

  test("serializes valid GFM and round-trips title, alignments, escapes and newlines", () => {
    const table: EditableMarkdownTable = {
      title: "Shared plan",
      headers: ["Task", "Notes", "Check"],
      alignments: ["left", "center", "right"],
      rows: [
        ["A | B", "line one\nline two\r\nline three", ""],
        ["Back\\slash", "  padded  ", "done"],
      ],
    };
    const markdown = serializeEditableMarkdownTable(table);
    expect(markdown).toBe(
      [
        "Shared plan",
        "",
        "| Task | Notes | Check |",
        "| :--- | :---: | ---: |",
        "| A \\| B | line one line two line three |  |",
        "| Back\\slash | padded | done |",
      ].join("\n"),
    );
    expect(parseEditableMarkdownTable(markdown)).toEqual({
      title: "Shared plan",
      headers: ["Task", "Notes", "Check"],
      alignments: ["left", "center", "right"],
      rows: [
        ["A | B", "line one line two line three", ""],
        ["Back\\slash", "padded", "done"],
      ],
    });
    expect(serializeEditableMarkdownTable({ headers: [], alignments: [], rows: [] })).toBe("");
  });
});
