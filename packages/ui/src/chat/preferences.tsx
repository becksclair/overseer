import { useMemo, useSyncExternalStore } from "react";
import { createRoot } from "react-dom/client";
import { CopyButton } from "./copy-button.tsx";
import { TimeDividerRow, WorkStatus } from "./parts.tsx";

import {
  key,
  parse,
  read,
  subscribe,
  type Preferences,
  type Preference,
} from "./preference-store.ts";
export { readChatPreferences } from "./preference-store.ts";

const labels = {
  copy: "Message copy buttons",
  timestamps: "Call and gap timestamps",
  thinking: "Thinking animation",
} satisfies Record<Preference, string>;
const sampleText = "Find me a ferry to Cádiz tomorrow.";

export function useChatPreferences() {
  const raw = useSyncExternalStore(subscribe, read, () => null);
  return useMemo(() => parse(raw), [raw]);
}

/** Sample lines drawn with the timeline's own parts, so every switch shows its effect at once. */
export function ChatSample({ preferences }: { preferences: Preferences }) {
  const startedAt = new Date().setHours(19, 8, 0, 0);
  return (
    <div className="chat-sample" role="group" aria-label="Preview">
      <span className="chat-sample-heading" aria-hidden="true">
        Preview
      </span>
      {preferences.timestamps && (
        <TimeDividerRow
          divider={{ kind: "time", id: "sample", at: startedAt, callStarted: true, newDay: false }}
        />
      )}
      <article
        className="chat-row chat-row--user"
        aria-label="You"
        data-copyable={preferences.copy || undefined}
      >
        <div className="chat-bubble">
          <div className="chat-prose">{sampleText}</div>
        </div>
        {preferences.copy && (
          <div className="chat-message-meta">
            <CopyButton label="Copy sample message" value={() => sampleText} />
          </div>
        )}
      </article>
      <WorkStatus label="Thinking" animate={preferences.thinking} announce={false} />
    </div>
  );
}

function PreferencesForm() {
  const preferences = useChatPreferences();
  return (
    <fieldset className="chat-preferences">
      <legend>Chat appearance</legend>
      <p className="chat-preferences-note">These choices apply immediately on this device.</p>
      {(Object.keys(labels) as Preference[]).map((name) => (
        <label key={name}>
          <span>{labels[name]}</span>
          <input
            type="checkbox"
            role="switch"
            checked={preferences[name]}
            onChange={(event) => {
              window.localStorage.setItem(
                key,
                JSON.stringify({ ...parse(read()), [name]: event.currentTarget.checked }),
              );
              window.dispatchEvent(new Event(key));
            }}
          />
        </label>
      ))}
      <ChatSample preferences={preferences} />
    </fieldset>
  );
}

export function mountChatPreferences(container: HTMLElement) {
  const root = createRoot(container);
  root.render(<PreferencesForm />);
  return () => root.unmount();
}
