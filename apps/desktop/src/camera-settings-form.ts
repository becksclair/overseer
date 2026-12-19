import { type CameraSettings, cameraSettingsSchema } from "@overseer/protocol";

type ControlResponse =
  | { available: true; body: unknown }
  | { available: false; reason: string; code?: string };

export interface CameraSettingsView {
  cameraChecked: boolean;
  cameraDisabled: boolean;
  note: string;
}

export function cameraSettingsView(setting: CameraSettings, busy = false): CameraSettingsView {
  const cameraActive = setting.camera_capable && setting.camera_enabled;
  let note = "Applies immediately to voice calls.";
  if (!setting.camera_capable) {
    note = "Unavailable — remove OVERSEER_CAMERA=0 in daemon.env to enable live camera.";
  } else if (!setting.camera_enabled) {
    note = "Camera is off.";
  }
  return {
    cameraChecked: cameraActive,
    cameraDisabled: busy || !setting.camera_capable,
    note,
  };
}

/** Loads and toggles the daemon's live camera setting immediately on change. */
export function cameraSettingsForm(io: {
  get(): Promise<ControlResponse>;
  put(body: unknown): Promise<ControlResponse>;
  render(view: CameraSettingsView): void;
  note(text: string): void;
  onSync?(setting: CameraSettings): void;
}) {
  let current: CameraSettings | undefined;
  let saving = false;
  let epoch = 0;

  const show = (body: unknown, busy = false): CameraSettings => {
    const setting = cameraSettingsSchema.parse(body);
    current = setting;
    io.render(cameraSettingsView(setting, busy));
    return setting;
  };

  async function loadInternal(allowDuringSave: boolean): Promise<CameraSettings | undefined> {
    const loadEpoch = ++epoch;
    const result = await io.get();
    if (loadEpoch !== epoch || (saving && !allowDuringSave)) return undefined;
    if (!result.available) throw new Error(result.reason);
    const setting = show(result.body, false);
    io.note(cameraSettingsView(setting).note);
    io.onSync?.(setting);
    return setting;
  }

  async function load(): Promise<CameraSettings | undefined> {
    if (saving) return undefined;
    return loadInternal(false);
  }

  async function update(next: { cameraEnabled?: boolean }): Promise<void> {
    if (!current || saving) return;
    const cameraEnabled = next.cameraEnabled ?? current.camera_enabled;
    epoch += 1;
    saving = true;
    io.render(cameraSettingsView(current, true));
    io.note("Saving…");
    try {
      const result = await io.put({
        expectedRevision: current.revision,
        camera_enabled: cameraEnabled,
      });
      if (result.available) {
        const saved = show(result.body, false);
        io.note(`Saved · ${cameraSettingsView(saved).note}`);
        io.onSync?.(saved);
        return;
      }
      if (result.code === "revision_conflict") {
        await loadInternal(true);
        io.note("Changed elsewhere; review the current setting and try again.");
        return;
      }
      io.render(cameraSettingsView(current, false));
      io.note(result.reason);
    } finally {
      saving = false;
      if (current) io.render(cameraSettingsView(current, false));
    }
  }

  return { load, update };
}
