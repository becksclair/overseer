import {
  standingInstructionsSchema,
  type StandingInstruction,
  type StandingInstructionChange,
} from "@overseer/protocol";
import { ChevronLeft, Plus, RefreshCw } from "lucide-react";
import { useEffect, useState } from "react";
import { Button } from "./button.tsx";

export type StandingInstructionsApi = {
  list(): Promise<unknown>;
  change(request: StandingInstructionChange): Promise<unknown>;
};

type Editor = { mode: "add" } | { mode: "edit" | "delete"; rule: StandingInstruction };

export function StandingInstructionsPanel({
  api,
  onBack,
  className,
}: {
  api: StandingInstructionsApi;
  onBack: () => void;
  className: string;
}) {
  const [rows, setRows] = useState<StandingInstruction[]>();
  const [editor, setEditor] = useState<Editor>();
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [refresh, setRefresh] = useState(0);

  useEffect(() => {
    let current = true;
    setBusy(true);
    setError("");
    void api
      .list()
      .then((value) => standingInstructionsSchema.parse(value))
      .then((snapshot) => {
        if (current) setRows(snapshot.instructions);
      })
      .catch(() => {
        if (current)
          setError("Could not load instructions. Check the service connection and refresh.");
      })
      .finally(() => {
        if (current) setBusy(false);
      });
    return () => {
      current = false;
    };
  }, [api, refresh]);

  function open(next?: Editor) {
    setError("");
    setEditor(next);
    setText(next?.mode === "edit" ? next.rule.text : "");
  }

  async function save(change: StandingInstructionChange) {
    setBusy(true);
    setError("");
    try {
      const result = standingInstructionsSchema.parse(await api.change(change));
      setRows(result.instructions);
      if (result.conflict === "stale") {
        setError(
          "This instruction changed elsewhere. Review the current list before editing again.",
        );
      } else if (result.conflict === "duplicate") {
        setError("That instruction is already saved.");
      } else open();
    } catch {
      setError("Could not confirm the change. Refresh to check the saved list.");
    } finally {
      setBusy(false);
    }
  }
  const stale =
    editor &&
    editor.mode !== "add" &&
    !rows?.some((row) => row.id === editor.rule.id && row.revision === editor.rule.revision);
  return (
    <aside className={className + " standing-panel"} aria-labelledby="standing-title">
      <div className="standing-heading">
        <Button variant="ghost" size="icon" aria-label="Back to settings" onClick={onBack}>
          <ChevronLeft />
        </Button>
        <h2 id="standing-title">Standing instructions</h2>
        <Button
          variant="ghost"
          size="icon"
          aria-label="Refresh instructions"
          disabled={busy}
          onClick={() => setRefresh((n) => n + 1)}
        >
          <RefreshCw />
        </Button>
      </div>
      <p>
        These rules apply across your private conversations. You can also ask your assistant to
        change them.
      </p>
      {error && <p role="alert">{error}</p>}
      {rows && !editor && (
        <Button disabled={busy} onClick={() => open({ mode: "add" })}>
          <Plus /> Add instruction
        </Button>
      )}
      {editor && editor.mode !== "delete" && (
        <form
          onSubmit={(event) => {
            event.preventDefault();
            if (!text.trim() || busy || stale) return;
            void save(
              editor.mode === "add"
                ? { action: "add", text }
                : { action: "update", id: editor.rule.id, revision: editor.rule.revision, text },
            );
          }}
        >
          <label>
            {editor.mode === "add" ? "New instruction" : "Edit instruction"}
            <textarea
              autoFocus
              value={text}
              disabled={busy}
              onChange={(event) => setText(event.target.value)}
              rows={4}
              required
            />
          </label>
          <div className="standing-actions">
            <Button type="submit" disabled={busy || !text.trim() || stale}>
              Save
            </Button>
            <Button type="button" variant="ghost" disabled={busy} onClick={() => open()}>
              Cancel
            </Button>
          </div>
        </form>
      )}
      {busy && <p role="status">Updating…</p>}
      {!rows?.length && rows && !editor && <p>No standing instructions yet.</p>}
      {stale && (
        <p role="status">
          The saved version has changed.{" "}
          <Button variant="outline" size="sm" onClick={() => open()}>
            Close editor
          </Button>
        </p>
      )}
      {rows?.map((rule) => (
        <article key={rule.id}>
          <small>
            Added by {rule.createdBy === "owner" ? "you" : "your assistant"} ·{" "}
            {new Date(rule.updatedAt).toLocaleString()}
          </small>
          <p>{rule.text}</p>
          {editor?.mode === "delete" && editor.rule.id === rule.id && !stale ? (
            <div className="standing-actions">
              <Button
                variant="destructive"
                disabled={busy}
                onClick={() =>
                  void save({ action: "delete", id: rule.id, revision: rule.revision })
                }
              >
                Confirm deletion
              </Button>
              <Button variant="ghost" disabled={busy} onClick={() => open()}>
                Cancel
              </Button>
            </div>
          ) : (
            !editor && (
              <div className="standing-actions">
                <Button
                  variant="outline"
                  size="sm"
                  disabled={busy}
                  onClick={() => open({ mode: "edit", rule })}
                >
                  Edit
                </Button>
                <Button
                  variant="ghost"
                  size="sm"
                  disabled={busy}
                  onClick={() => open({ mode: "delete", rule })}
                >
                  Delete
                </Button>
              </div>
            )
          )}
        </article>
      ))}
    </aside>
  );
}
