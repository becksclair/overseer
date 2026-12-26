import { useMemo, useSyncExternalStore } from "react";
import { createRoot } from "react-dom/client";
import { CopyButton } from "./copy-button.tsx";
import { OwnWritingSetting, type OwnWritingApi } from "./own-writing.tsx";
import { MessageTime, TimeDividerRow, WorkStatus } from "./parts.tsx";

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
  timestamps: "Days and times",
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
  const hasMeta = preferences.copy || preferences.timestamps;
  return (
    <div className="chat-sample" role="group" aria-label="Preview">
      <span className="chat-sample-heading" aria-hidden="true">
        Preview
      </span>
      {preferences.timestamps && (
        <TimeDividerRow divider={{ kind: "time", id: "sample", at: startedAt, newDay: true }} />
      )}
      <article
        className="chat-row chat-row--user"
        aria-label="You"
        data-meta={hasMeta || undefined}
      >
        <div className="chat-bubble">
          <div className="chat-prose">{sampleText}</div>
        </div>
        {hasMeta && (
          <div className="chat-message-meta">
            {preferences.copy && (
              <CopyButton label="Copy sample message" value={() => sampleText} />
            )}
            {preferences.timestamps && <MessageTime at={startedAt} />}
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

export function mountChatPreferences(container: HTMLElement, ownWriting: OwnWritingApi) {
  const root = createRoot(container);
  root.render(
    <>
      <PreferencesForm />
      <OwnWritingSetting api={ownWriting} />
    </>,
  );
  return () => root.unmount();
}
