import { ownWritingSchema, type OwnWriting, type OwnWritingUpdate } from "@overseer/protocol";
import { useEffect, useState } from "react";

export type OwnWritingApi = {
  get(): Promise<unknown>;
  put(update: OwnWritingUpdate): Promise<unknown>;
};

const read = async (api: OwnWritingApi) => ownWritingSchema.parse(await api.get());

/** The owner's choice for all of their devices, so another one can have changed it meanwhile. */
export function OwnWritingSetting({ api }: { api: OwnWritingApi }) {
  const [setting, setSetting] = useState<OwnWriting>();
  const [busy, setBusy] = useState(false);
  /** What the owner chose and could not save. */
  const [unsaved, setUnsaved] = useState<boolean>();

  /** Another device, or a save whose answer was lost, can bring what the owner chose after all. */
  function show(saved: OwnWriting) {
    setSetting(saved);
    setUnsaved((wanted) => (wanted === saved.enabled ? undefined : wanted));
  }

  useEffect(() => {
    if (busy) return;
    let active = true;
    let asked = 0;
    let shown = 0;
    const root = document.documentElement;
    const visible = () => !document.hidden && root.dataset.settingsPage === "chat";
    async function refresh() {
      if (!visible()) return;
      const turn = ++asked;
      try {
        const saved = await read(api);
        // A slow read must not bring back what a later one has replaced.
        if (!active || turn < shown) return;
        shown = turn;
        show(saved);
      } catch {
        // The last known choice stays. Without one there is nothing to show, as on an older daemon.
      }
    }
    let timer: ReturnType<typeof setInterval> | undefined;
    function sync() {
      clearInterval(timer);
      if (!visible()) return;
      void refresh();
      timer = setInterval(refresh, 10_000);
    }
    const observer = new MutationObserver(sync);
    observer.observe(root, { attributeFilter: ["data-settings-page"] });
    document.addEventListener("visibilitychange", sync);
    sync();
    return () => {
      active = false;
      observer.disconnect();
      clearInterval(timer);
      document.removeEventListener("visibilitychange", sync);
    };
  }, [api, busy]);

  async function save(enabled: boolean) {
    if (!setting || busy) return;
    setBusy(true);
    setUnsaved(undefined);
    try {
      show(ownWritingSchema.parse(await api.put({ expectedRevision: setting.revision, enabled })));
    } catch {
      const saved = await read(api).catch(() => undefined);
      setUnsaved(enabled);
      if (saved) show(saved);
    } finally {
      setBusy(false);
    }
  }

  if (!setting) return null;
  return (
    <fieldset className="chat-preferences">
      <legend>Messages without being asked</legend>
      <label>
        <span>Your assistant may write to you first</span>
        <input
          type="checkbox"
          role="switch"
          aria-describedby="own-writing-note"
          checked={setting.enabled}
          // Not `disabled`, which would take the keyboard focus away.
          aria-disabled={busy}
          onChange={(event) => void save(event.currentTarget.checked)}
        />
      </label>
      <p className="chat-preferences-note" id="own-writing-note">
        Applies to all your devices. Outside a call, your assistant can tell you when work ends or
        suggest something useful when a direct WhatsApp message arrives. The message or result, your
        conversation and relevant context such as your calendar and lists go to the provider of the
        model handling it. If this is off, you still get work results as they came in.
      </p>
      {unsaved !== undefined && (
        <p className="chat-preferences-note" role="alert">
          This could not be saved. Check the switch and try again.
        </p>
      )}
    </fieldset>
  );
}
