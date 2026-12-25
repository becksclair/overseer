import { serializeEditableMarkdownTable, type EditableMarkdownTable } from "@overseer/protocol";
import { useCallback, useMemo, useState, useSyncExternalStore } from "react";
import { createTableEdits, type TableEdits, type TablePlace } from "./table-edits.ts";

export interface EditableTableCardProps {
  table: EditableMarkdownTable;
  onSubmit?: (markdown: string) => void | Promise<void>;
  /** Keeps what is edited when the card goes. */
  edits?: TableEdits;
  place?: TablePlace;
}

const ANYWHERE: TablePlace = { key: "" };

export function EditableTableCard({
  table,
  onSubmit,
  edits: kept,
  place = ANYWHERE,
}: EditableTableCardProps) {
  const [ownEdits] = useState(createTableEdits);
  const edits = kept ?? ownEdits;
  const { key } = place;
  const watch = useCallback((show: () => void) => edits.watch(key, show), [edits, key]);
  const read = () => edits.get(key);
  const edit = useSyncExternalStore(watch, read, read);
  const draft = edit?.draft ?? table;
  const submitting = edit?.state === "submitting";
  const submitted = edit?.state === "submitted";
  const error = edit?.error;
  const [copyState, setCopyState] = useState<"idle" | "copied" | "failed">("idle");
  const markdown = useMemo(() => serializeEditableMarkdownTable(draft), [draft]);
  const dirty = useMemo(
    () => markdown !== serializeEditableMarkdownTable(table),
    [markdown, table],
  );

  function update(next: EditableMarkdownTable) {
    edits.edit(place, next);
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
    edits.reset(key);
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
            onClick={() => onSubmit && void edits.submit(place, draft, onSubmit)}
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
