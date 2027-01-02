import {
  pictureSettingsSchema,
  pictureChangeSchema,
  googleSize,
  pictureQuality,
  type PictureChange,
  type PictureSettings,
} from "@overseer/protocol";
import { ChevronLeft } from "lucide-react";
import { useEffect, useState } from "react";
import { Button } from "./button.tsx";

export type PicturesApi = {
  read(): Promise<unknown>;
  save(change: PictureChange): Promise<unknown>;
};

export function PicturesPanel({
  api,
  className,
  onBack,
}: {
  api: PicturesApi;
  className: string;
  onBack: () => void;
}) {
  const [settings, setSettings] = useState<PictureSettings>();
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  useEffect(() => {
    void api
      .read()
      .then((data) => setSettings(pictureSettingsSchema.parse(data)))
      .catch(() => setMessage("Couldn’t load picture settings."));
  }, [api]);
  async function save(form: HTMLFormElement) {
    if (!settings) return;
    const values = Object.fromEntries(new FormData(form));
    const { reset, remove, ...fields } = values;
    for (const provider of ["openai", "google"]) {
      const field = provider + "Key";
      if (!fields[field]) delete fields[field];
    }
    const change = pictureChangeSchema.safeParse({
      ...fields,
      revision: settings.revision,
      ...(reset ? { openaiKey: null } : {}),
      ...(remove ? { googleKey: null } : {}),
    });
    if (!change.success) {
      setMessage("Check the API keys and use width x height without spaces, or auto.");
      return;
    }
    setBusy(true);
    try {
      setSettings(pictureSettingsSchema.parse(await api.save(change.data)));
      setMessage("Saved.");
    } catch {
      setMessage("Couldn’t save. Reopen Pictures to check the current settings.");
    } finally {
      setBusy(false);
    }
  }
  return (
    <aside
      className={className + " standing-panel worker-panel pictures-panel"}
      aria-labelledby="picture-title"
    >
      <div className="standing-heading">
        <Button variant="ghost" size="icon" aria-label="Back to settings" onClick={onBack}>
          <ChevronLeft />
        </Button>
        <h2 id="picture-title">Pictures</h2>
      </div>
      <p>
        Size defaults apply to new pictures. Edits follow the photo’s shape. You can ask for a
        different model, quality or size in chat.
      </p>
      {settings && (
        <form
          key={settings.revision}
          onChange={() => setMessage("")}
          onSubmit={(event) => {
            event.preventDefault();
            void save(event.currentTarget);
          }}
        >
          <fieldset disabled={busy}>
            <legend>Defaults</legend>
            {(["create", "edit"] as const).map((field) => (
              <label key={field}>
                {field === "create" ? "Create with" : "Edit with"}
                <select name={field} defaultValue={settings[field]}>
                  <option value="openai">OpenAI · GPT Image</option>
                  <option value="google">Google · Nano Banana</option>
                </select>
              </label>
            ))}
            <label>
              Quality
              <select name="quality" defaultValue={settings.quality}>
                {pictureQuality.options.map((v) => (
                  <option key={v}>{v}</option>
                ))}
              </select>
            </label>
            <small>
              Google uses thinking effort for quality. High, xhigh and max all use high effort.
            </small>
            <label>
              Your retouching style
              <textarea
                name="retouchStyle"
                rows={3}
                defaultValue={settings.retouchStyle}
                placeholder="What should change or stay the same?"
              />
            </label>
          </fieldset>
          <fieldset disabled={busy}>
            <legend>OpenAI</legend>
            <label>
              Size
              <input
                name="openaiSize"
                defaultValue={settings.openaiSize}
                list="picture-sizes"
                required
              />
            </label>
            <datalist id="picture-sizes">
              {[
                "auto",
                "1024x1024",
                "1536x1024",
                "1024x1536",
                "3840x2160",
                "2160x3840",
                "2880x2880",
              ].map((v) => (
                <option key={v} value={v} />
              ))}
            </datalist>
            <small>
              Use auto or dimensions in multiples of 16, up to 3840 × 2160 or 2880 × 2880.
            </small>
            <label>
              API key
              <input
                name="openaiKey"
                type="password"
                autoComplete="new-password"
                placeholder={
                  settings.openai === "shared" ? "Using Overseer’s key" : "Replace picture key"
                }
              />
            </label>
            {settings.openai === "custom" && (
              <label className="worker-fast">
                <input name="reset" type="checkbox" />
                Use Overseer’s key again
              </label>
            )}
          </fieldset>
          <fieldset disabled={busy}>
            <legend>Google</legend>
            <label>
              Size
              <select name="googleSize" defaultValue={settings.googleSize}>
                {googleSize.options.map((v) => (
                  <option key={v}>{v}</option>
                ))}
              </select>
            </label>
            <label>
              Gemini API key
              <input
                name="googleKey"
                type="password"
                autoComplete="new-password"
                placeholder={settings.google ? "Replace saved key" : "Add key"}
              />
            </label>
            {settings.google && (
              <label className="worker-fast">
                <input name="remove" type="checkbox" />
                Remove saved key
              </label>
            )}
          </fieldset>
          <Button type="submit" disabled={busy}>
            {busy ? "Saving…" : "Save settings"}
          </Button>
        </form>
      )}
      <p role="status">{message}</p>
    </aside>
  );
}
