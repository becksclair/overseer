import { serializeEditableMarkdownTable, type EditableMarkdownTable } from "@overseer/protocol";
import { useMemo, useState } from "react";

export interface EditableTableCardProps {
  table: EditableMarkdownTable;
  onSubmit?: (markdown: string, table: EditableMarkdownTable) => void | Promise<void>;
}

function cloneTable(table: EditableMarkdownTable): EditableMarkdownTable {
  return {
    ...(table.title !== undefined ? { title: table.title } : {}),
    headers: [...table.headers],
    alignments: [...table.alignments],
    rows: table.rows.map((row) => [...row]),
  };
}

export function EditableTableCard({ table, onSubmit }: EditableTableCardProps) {
  const [initial] = useState(() => cloneTable(table));
  const [draft, setDraft] = useState<EditableMarkdownTable>(() => cloneTable(table));
  const [submitting, setSubmitting] = useState(false);
  const [submitted, setSubmitted] = useState(false);
  const [error, setError] = useState("");
  const [copyState, setCopyState] = useState<"idle" | "copied" | "failed">("idle");
  const markdown = useMemo(() => serializeEditableMarkdownTable(draft), [draft]);
  const dirty = useMemo(
    () => markdown !== serializeEditableMarkdownTable(initial),
    [markdown, initial],
  );

  function update(next: EditableMarkdownTable) {
    setDraft(next);
    setSubmitted(false);
    setError("");
    setCopyState("idle");
  }

  function updateHeader(column: number, value: string) {
    const headers = [...draft.headers];
    headers[column] = value;
    update({ ...draft, headers });
  }

  function updateCell(rowIndex: number, column: number, value: string) {
    const rows = draft.rows.map((row, index) => {
      if (index !== rowIndex) return row;
      const next = [...row];
      next[column] = value;
      return next;
    });
    update({ ...draft, rows });
  }

  function addRow() {
    update({
      ...draft,
      rows: [...draft.rows, Array.from({ length: draft.headers.length }, () => "")],
    });
  }

  function removeRow(rowIndex: number) {
    update({ ...draft, rows: draft.rows.filter((_, index) => index !== rowIndex) });
  }

  function reset() {
    setDraft(cloneTable(initial));
    setSubmitted(false);
    setError("");
    setCopyState("idle");
  }

  async function copyMarkdown() {
    try {
      await navigator.clipboard.writeText(markdown);
      setCopyState("copied");
    } catch {
      setCopyState("failed");
    }
  }

  async function submit() {
    if (!onSubmit || submitting) return;
    setSubmitting(true);
    setError("");
    try {
      await onSubmit(markdown, draft);
      setSubmitted(true);
    } catch (failure) {
      setSubmitted(false);
      setError(failure instanceof Error ? failure.message : "Unable to submit the table.");
    } finally {
      setSubmitting(false);
    }
  }

  const title = draft.title?.trim();
  return (
    <section
      className="editable-table-card"
      aria-label={title ? `Editable table: ${title}` : "Editable table"}
    >
      <header className="editable-table-card__header">
        <strong className="editable-table-card__title">{title || "Editable table"}</strong>
        <span className="editable-table-card__hint">Edit cells, then submit the GFM table.</span>
      </header>
      <div className="editable-table-card__scroll">
        <table>
          <thead>
            <tr>
              {draft.headers.map((header, column) => (
                <th key={column}>
                  <input
                    type="text"
                    value={header}
                    disabled={submitting}
                    aria-label={`Column ${column + 1} header`}
                    onChange={(event) => updateHeader(column, event.target.value)}
                  />
                </th>
              ))}
              <th className="editable-table-card__row-actions">
                <span className="editable-table-card__sr-only">Row actions</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {draft.rows.map((row, rowIndex) => (
              <tr key={rowIndex}>
                {draft.headers.map((_, column) => (
                  <td key={column}>
                    <input
                      type="text"
                      value={row[column] ?? ""}
                      disabled={submitting}
                      aria-label={`Row ${rowIndex + 1}, Column ${column + 1}`}
                      onChange={(event) => updateCell(rowIndex, column, event.target.value)}
                    />
                  </td>
                ))}
                <td className="editable-table-card__row-actions">
                  <button
                    type="button"
                    className="editable-table-card__remove"
                    disabled={submitting}
                    aria-label={`Remove row ${rowIndex + 1}`}
                    onClick={() => removeRow(rowIndex)}
                  >
                    Remove
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {draft.rows.length === 0 && (
        <p className="editable-table-card__empty">
          No rows yet. Add one to start filling the table.
        </p>
      )}
      <div className="editable-table-card__actions">
        <div className="editable-table-card__action-group">
          <button type="button" disabled={submitting} onClick={addRow}>
            Add row
          </button>
          <button type="button" disabled={submitting || !dirty} onClick={reset}>
            Reset edits
          </button>
          <button type="button" onClick={() => void copyMarkdown()}>
            {copyState === "copied"
              ? "Copied"
              : copyState === "failed"
                ? "Copy failed"
                : "Copy Markdown"}
          </button>
        </div>
        <div className="editable-table-card__submit-group">
          {submitted && (
            <span className="editable-table-card__status" role="status">
              Submitted
            </span>
          )}
          <button
            type="button"
            className="editable-table-card__submit"
            disabled={submitting || submitted || !onSubmit}
            title={!onSubmit ? "Submitting tables is unavailable here" : undefined}
            onClick={() => void submit()}
          >
            {submitting ? "Submitting…" : submitted ? "Submitted" : "Submit to Kate"}
          </button>
        </div>
      </div>
      {error && (
        <p className="editable-table-card__error" role="alert">
          {error}
        </p>
      )}
    </section>
  );
}
