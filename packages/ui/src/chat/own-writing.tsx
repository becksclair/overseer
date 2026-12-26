import { ownWritingSchema, type OwnWriting, type OwnWritingUpdate } from "@overseer/protocol";
import { useEffect, useState } from "react";

export type OwnWritingApi = {
  get(): Promise<unknown>;
  put(update: OwnWritingUpdate): Promise<unknown>;
};

/** The owner's choice for all of their devices, so another one can have changed it meanwhile. */
export function OwnWritingSetting({ api }: { api: OwnWritingApi }) {
  const [setting, setSetting] = useState<OwnWriting>();
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState("");

  useEffect(() => {
    if (busy) return;
    let active = true;
    async function refresh() {
      if (document.hidden) return;
      try {
        const saved = ownWritingSchema.parse(await api.get());
        if (active) setSetting(saved);
      } catch {
        // The last known choice stays. Without one the switch cannot be used.
      }
    }
    void refresh();
    const timer = setInterval(refresh, 10_000);
    document.addEventListener("visibilitychange", refresh);
    return () => {
      active = false;
      clearInterval(timer);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, [api, busy]);

  async function save(enabled: boolean) {
    if (!setting || busy) return;
    setBusy(true);
    setProblem("");
    try {
      setSetting(
        ownWritingSchema.parse(await api.put({ expectedRevision: setting.revision, enabled })),
      );
    } catch {
      setProblem("This could not be saved. Check the switch and try again.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <fieldset className="chat-preferences">
      <legend>Messages without being asked</legend>
      <label>
        <span>Your assistant may write to you first</span>
        <input
          type="checkbox"
          role="switch"
          aria-describedby="own-writing-note"
          checked={setting?.enabled ?? false}
          disabled={!setting || busy}
          onChange={(event) => void save(event.currentTarget.checked)}
        />
      </label>
      <p className="chat-preferences-note" id="own-writing-note">
        If work ends while you are not on a call, your assistant can tell you in the chat. For that,
        the result and your conversation go to the provider of your main model. If this is off, you
        get the result as it came in. This applies to all your devices.
      </p>
      {problem && (
        <p className="chat-preferences-note" role="alert">
          {problem}
        </p>
      )}
    </fieldset>
  );
}
