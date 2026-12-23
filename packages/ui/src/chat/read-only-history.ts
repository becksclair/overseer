import {
  isVoiceProvider,
  RETIRED_VOICE_PROVIDER_MESSAGE,
  sessionChatMessagesPageSchema,
  type SessionCatalogItem,
} from "@overseer/protocol";

/** Why a saved conversation can be read but not continued. */
export function readOnlyReason(
  item: Pick<SessionCatalogItem, "provider" | "quarantineReason">,
): string | undefined {
  if (item.quarantineReason)
    return `Migration is blocked ${item.quarantineReason}. Start a new chat to continue.`;
  if (!isVoiceProvider(item.provider)) return RETIRED_VOICE_PROVIDER_MESSAGE;
}

export function showReadOnlyHistory(
  item: SessionCatalogItem,
  read: (beforeSequence?: number) => Promise<unknown>,
) {
  const dialog = document.createElement("dialog");
  dialog.className = "read-only-history";
  dialog.setAttribute("aria-label", "Read-only chat history");
  const heading = document.createElement("strong");
  heading.textContent = "Read-only history";
  const close = document.createElement("button");
  close.type = "button";
  close.textContent = "Close";
  close.addEventListener("click", () => dialog.close());
  const note = document.createElement("p");
  note.textContent = readOnlyReason(item) ?? "";
  const transcript = document.createElement("section");
  const earlier = document.createElement("button");
  earlier.type = "button";
  const status = document.createElement("span");
  status.setAttribute("role", "status");
  dialog.append(heading, close, note, earlier, status, transcript);
  dialog.addEventListener("close", () => dialog.remove(), { once: true });
  document.body.append(dialog);
  dialog.showModal();

  let before: number | undefined;
  async function load() {
    earlier.disabled = true;
    earlier.textContent = "Loading…";
    status.textContent = "";
    try {
      const page = sessionChatMessagesPageSchema.parse(await read(before));
      if (!dialog.open) return;
      if (page.sessionId !== item.sessionId) throw new Error("Session changed");
      const lines = page.messages.map((message) => {
        const line = document.createElement("p");
        const author = document.createElement("strong");
        author.textContent = message.role === "user" ? "You" : page.assistantName;
        line.append(author, document.createTextNode(message.text));
        return line;
      });
      transcript.prepend(...lines);
      if (!before) transcript.scrollTop = transcript.scrollHeight;
      if (!lines.length) status.textContent = "No saved messages.";
      before = page.nextBeforeSequence ?? undefined;
      earlier.hidden = !page.hasMore;
      earlier.textContent = "Load earlier messages";
    } catch {
      earlier.textContent = "Retry";
      status.textContent = "Could not load saved messages.";
    } finally {
      earlier.disabled = false;
    }
  }
  earlier.addEventListener("click", () => void load());
  void load();
}
