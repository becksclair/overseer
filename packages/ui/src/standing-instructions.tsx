import {
  standingInstructionsSchema,
  type StandingInstruction,
  type StandingInstructionChange,
} from "@overseer/protocol";
import { ChevronLeft, Plus } from "lucide-react";
import { useEffect, useRef, useState, type KeyboardEvent } from "react";
import { Button } from "./button.tsx";

export type StandingInstructionsApi = {
  list(): Promise<unknown>;
  change(request: StandingInstructionChange): Promise<unknown>;
};

const SOURCES: Readonly<Record<string, string>> = {
  calendar: "a calendar",
  notes: "notes",
  whatsapp: "WhatsApp",
  texts: "text messages",
  mail: "mail",
  contacts: "contacts",
  web: "web pages",
  files: "files",
  coding: "a coding thread",
  script: "the output of a script",
  shown: "what you showed on camera or screen",
  phone: "a phone call",
  connector: "a connected service",
};
const listed = new Intl.ListFormat("en");

/** Who saved it, and what the assistant had read by then. */
function addedBy({ createdBy, sources = [] }: StandingInstruction) {
  const who = `Added by ${createdBy === "owner" ? "you" : "your assistant"}`;
  if (!sources.length) return who;
  const names = new Map<string, string[]>();
  for (const { kind, name } of sources) {
    const what = SOURCES[kind] ?? "something else";
    names.set(what, [...(names.get(what) ?? []), ...(name ? [name] : [])]);
  }
  const read = listed.format(
    [...names].map(([what, whose]) => (whose.length ? `${what} (${whose.join(", ")})` : what)),
  );
  return `${who}${createdBy === "owner" ? ", changed by your assistant" : ""} after reading ${read}`;
}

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
  const [offline, setOffline] = useState(false);
  const panel = useRef<HTMLElement>(null);
  const opener = useRef<string>(undefined);

  useEffect(() => {
    if (busy) return;
    let active = true;
    let reading = false;
    let pending = false;
    async function refresh() {
      if (!active || document.hidden) return;
      if (reading) {
        pending = true;
        return;
      }
      reading = true;
      try {
        const snapshot = standingInstructionsSchema.parse(await api.list());
        if (active) {
          setRows(snapshot.instructions);
          setOffline(false);
        }
      } catch {
        if (active) setOffline(true);
      } finally {
        reading = false;
        if (pending) {
          pending = false;
          void refresh();
        }
      }
    }
    void refresh();
    const timer = setInterval(refresh, 3000);
    document.addEventListener("visibilitychange", refresh);
    document.addEventListener("overseer-standing-instructions-changed", refresh);
    return () => {
      active = false;
      clearInterval(timer);
      document.removeEventListener("visibilitychange", refresh);
      document.removeEventListener("overseer-standing-instructions-changed", refresh);
    };
  }, [api, busy]);

  useEffect(() => {
    if (editor || busy || !opener.current) return;
    const target =
      panel.current?.querySelector<HTMLElement>(`[data-opens="${opener.current}"]`) ??
      panel.current?.querySelector<HTMLElement>('[data-opens="add"]');
    opener.current = undefined;
    target?.focus();
  }, [editor, busy]);

  function onKeyDown(event: KeyboardEvent) {
    if (event.key !== "Escape" || !editor || event.nativeEvent.isComposing) return;
    event.preventDefault();
    if (!busy) open();
  }

  function open(next?: Editor) {
    if (next) opener.current = next.mode === "add" ? "add" : `${next.mode}-${next.rule.id}`;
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
      setError("Could not confirm the change. Check the saved list before trying again.");
    } finally {
      setBusy(false);
    }
  }
  const stale =
    editor &&
    editor.mode !== "add" &&
    !rows?.some((row) => row.id === editor.rule.id && row.revision === editor.rule.revision);
  return (
    <aside
      ref={panel}
      className={className + " standing-panel"}
      aria-labelledby="standing-title"
      onKeyDown={onKeyDown}
    >
      <div className="standing-heading">
        <Button variant="ghost" size="icon" aria-label="Back to settings" onClick={onBack}>
          <ChevronLeft />
        </Button>
        <h2 id="standing-title">Standing instructions</h2>
      </div>
      <p>
        These rules apply across your private conversations. You can also ask your assistant to
        change them.
      </p>
      {offline && <p role="status">Couldn’t load the latest instructions. Retrying…</p>}
      {error && <p role="alert">{error}</p>}
      {rows && !editor && (
        <Button data-opens="add" disabled={busy} onClick={() => open({ mode: "add" })}>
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
      {(busy || (!rows && !offline)) && <p role="status">Updating…</p>}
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
            {addedBy(rule)} · {new Date(rule.updatedAt).toLocaleString()}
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
              <Button autoFocus variant="ghost" disabled={busy} onClick={() => open()}>
                Cancel
              </Button>
            </div>
          ) : (
            !editor && (
              <div className="standing-actions">
                <Button
                  variant="outline"
                  size="sm"
                  data-opens={`edit-${rule.id}`}
                  disabled={busy}
                  onClick={() => open({ mode: "edit", rule })}
                >
                  Edit
                </Button>
                <Button
                  variant="ghost"
                  size="sm"
                  data-opens={`delete-${rule.id}`}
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
