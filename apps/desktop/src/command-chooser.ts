type Entry = { label: string; id: string };
type View = { status: string } | { choices: Entry[] } | { label: string; text: string };

// The same bytes shown for review become an editable draft. This has no dispatch capability.
export function commandChooser(io: {
  api: Window["overseer"]["commands"];
  scope(): string | undefined;
  render(view: View): void;
  close(): void;
  insert(text: string): void;
}) {
  let request = 0;
  let scope: string | undefined;
  let reviewed: string | undefined;
  function cancel() {
    request++;
    scope = reviewed = undefined;
    io.close();
  }
  function current() {
    if (scope === undefined) return false;
    if (io.scope() === scope) return true;
    cancel();
    return false;
  }
  async function load(entry?: Entry) {
    if (!entry) scope = io.scope();
    if (!current()) return;
    const pending = ++request;
    reviewed = undefined;
    io.render({ status: entry ? "Checking draft…" : "Looking for commands and skills…" });
    try {
      if (entry) {
        const text = await io.api.preview(entry.id);
        if (request !== pending || !current()) return;
        if (!text) throw new Error();
        reviewed = text;
        io.render({ label: entry.label, text });
      } else {
        const choices = await io.api.list();
        if (request !== pending || !current()) return;
        if (!choices) throw new Error();
        io.render(
          choices.length
            ? { choices }
            : {
                status:
                  "No drafts yet. Import a plugin with --desktop-commands or --desktop-skill.",
              },
        );
      }
    } catch {
      if (pending === request && current())
        io.render({ status: "Could not verify this import. Check your import and try again." });
    }
  }
  function insert() {
    if (!current() || !reviewed) return;
    const text = reviewed;
    cancel();
    io.insert(text);
  }
  return { load, insert, cancel, current };
}
