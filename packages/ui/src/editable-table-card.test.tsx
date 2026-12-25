import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { parseEditableMarkdownTable } from "@overseer/protocol";
import { mountComponent, settle } from "./component-fixture.ts";
import { EditableTableCard } from "./editable-table-card.tsx";
import { createTableEdits } from "./table-edits.ts";

const table = parseEditableMarkdownTable(
  [
    "Trip plan",
    "",
    "| Item | Owner |",
    "| :--- | ---: |",
    "| Book | Kate |",
    "| Pack | You |",
  ].join("\n"),
)!;

test("renders an editable table card with inline inputs, row actions, reset, copy and submit", () => {
  const html = renderToStaticMarkup(<EditableTableCard table={table} onSubmit={async () => {}} />);
  expect(html).toContain('class="editable-table-card"');
  expect(html).toContain('aria-label="Editable table: Trip plan"');
  expect(html).toContain('aria-label="Column 1 header"');
  expect(html).toContain('aria-label="Row 1, Column 1"');
  expect(html).toContain('aria-label="Row 2, Column 2"');
  expect(html).toContain('aria-label="Remove row 1"');
  expect(html).toContain('aria-label="Remove row 2"');
  expect(html).toContain('value="Book"');
  expect(html).toContain('value="Kate"');
  expect(html).toContain(">Add row</button>");
  expect(html).toContain(">Reset edits</button>");
  expect(html).toContain(">Copy Markdown</button>");
  expect(html).toContain(">Submit to Kate</button>");
  expect(html).not.toContain("Submitted</span>");
});

test("disables submitting when the host did not wire a callback and shows accessible empty state", () => {
  const html = renderToStaticMarkup(
    <EditableTableCard
      table={{ headers: ["Only"], alignments: ["none"], rows: [] }}
      onSubmit={undefined}
    />,
  );
  expect(html).toContain("No rows yet. Add one to start filling the table.");
  expect(html).toMatch(
    /<button[^>]*title="Submitting tables is unavailable here"[^>]*>Submit to Kate<\/button>/,
  );
});

test("what is edited is there again on a new card, and can be reset and submitted", async () => {
  const sent: string[] = [];
  const props = {
    table,
    edits: createTableEdits(),
    place: { key: "row:0" },
    onSubmit: (markdown: string) => void sent.push(markdown),
  };
  const first = mountComponent(EditableTableCard, props);
  first.element("editable-table-card__remove").props.onClick();
  const second = mountComponent(EditableTableCard, props);
  expect(second.markup()).not.toContain('value="Book"');
  expect(second.markup()).toContain('value="Pack"');
  second.fire("editable-table-card__submit", "onClick");
  await settle();
  second.render();
  expect(sent).toEqual([expect.stringContaining("| Pack |")]);
  expect(sent[0]).not.toContain("Book");
  expect(second.markup()).toContain("Submitted</span>");
  props.edits.reset("row:0");
  second.render();
  expect(second.markup()).toContain('value="Book"');
});

test("editable table card CSS is theme-aware with no hardcoded colors", async () => {
  const css = await Bun.file(new URL("./editable-table-card.css", import.meta.url)).text();
  expect(css).toContain("var(--t3-foreground)");
  expect(css).toContain("var(--t3-input)");
  expect(css).toContain("var(--t3-input-border)");
  expect(css).toContain("var(--t3-focus)");
  expect(css).toContain("var(--t3-danger)");
  expect(css).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
  expect(css).not.toMatch(/\brgba?\(/);
});
