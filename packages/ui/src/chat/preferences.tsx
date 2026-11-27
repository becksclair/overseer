import { useMemo, useSyncExternalStore } from "react";
import { createRoot } from "react-dom/client";

const key = "overseer.chatPreferences";
const labels = {
  copy: "Message copy buttons",
  timestamps: "Message timestamps",
  thinking: "Thinking indicator",
} as const;
type Preference = keyof typeof labels;
type Preferences = Record<Preference, boolean>;

function read(): string | null {
  return window.localStorage.getItem(key);
}

function subscribe(notify: () => void) {
  const onStorage = (event: StorageEvent) => {
    if (event.key === key || event.key === null) notify();
  };
  window.addEventListener("storage", onStorage);
  window.addEventListener(key, notify);
  return () => {
    window.removeEventListener("storage", onStorage);
    window.removeEventListener(key, notify);
  };
}

function parse(raw: string | null): Preferences {
  let value;
  try {
    value = JSON.parse(raw ?? "{}");
  } catch {
    value = {};
  }
  return {
    copy: value?.copy !== false,
    timestamps: value?.timestamps !== false,
    thinking: value?.thinking !== false,
  };
}

export function useChatPreferences() {
  const raw = useSyncExternalStore(subscribe, read, () => null);
  return useMemo(() => parse(raw), [raw]);
}

function PreferencesForm() {
  const preferences = useChatPreferences();
  return (
    <fieldset className="chat-preferences">
      <legend>Chat appearance</legend>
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
    </fieldset>
  );
}

export function mountChatPreferences(container: HTMLElement) {
  const root = createRoot(container);
  root.render(<PreferencesForm />);
  return () => root.unmount();
}
