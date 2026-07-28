import { Capacitor, registerPlugin } from "@capacitor/core";
import {
  defaultSettingsRecordSchema,
  settingsCapabilitiesSchema,
  type DefaultSettingsRecord,
  type SettingsCapabilities,
  type VoiceSettings,
} from "@overseer/protocol";
import "./style.css";

type Defaults = DefaultSettingsRecord;
type SettingsPlugin = {
  getSettingsCapabilities(): Promise<SettingsCapabilities>;
  getDefaultSettings(): Promise<Defaults>;
  patchDefaultSettings(options: {
    expectedRevision: number;
    settings: VoiceSettings;
  }): Promise<Defaults>;
};
type SecureCredentialPlugin = {
  storeCredential(options: { credential: string }): Promise<{ stored: boolean }>;
  status(): Promise<{ present: boolean; decryptable: boolean }>;
  revoke(): Promise<{ revoked: boolean }>;
};
const Settings = registerPlugin<SettingsPlugin>("SecureCredential");
const SecureCredential = Settings as SettingsPlugin & SecureCredentialPlugin;
const platform = document.querySelector<HTMLElement>("#platform")!;
const settingsRoot = document.querySelector<HTMLElement>("#settings")!;
const result = document.querySelector<HTMLElement>("#result")!;
const setResult = (value: unknown) => {
  result.textContent = typeof value === "string" ? value : JSON.stringify(value, null, 2);
};
platform.textContent = `${Capacitor.getPlatform()} / native=${Capacitor.isNativePlatform()}`;

let defaults: Defaults;
let capabilities: SettingsCapabilities;
const labels = (value: string) =>
  value.replaceAll("_", " ").replace(/\b\w/g, (c) => c.toUpperCase());
const field = (label: string, control: HTMLElement, hint?: string) => {
  const wrap = document.createElement("label");
  wrap.className = "field";
  const title = document.createElement("span");
  title.textContent = label;
  wrap.append(title, control);
  if (hint) {
    const small = document.createElement("small");
    small.textContent = hint;
    wrap.append(small);
  }
  return wrap;
};
const select = (values: readonly string[], current: string) => {
  const el = document.createElement("select");
  values.forEach((v) => {
    const o = document.createElement("option");
    o.value = v;
    o.textContent = labels(v);
    o.selected = v === current;
    el.append(o);
  });
  return el;
};
function render() {
  const s = defaults.settings;
  settingsRoot.replaceChildren();
  const form = document.createElement("form");
  form.className = "settings-form";
  const model = select(
    capabilities.realtime.models.filter((m) => m.selectable).map((m) => m.id),
    s.realtime.model,
  );
  form.append(field("OpenAI realtime model", model, "Applies to new sessions."));
  const effort = select(capabilities.operator.thinking_effort, s.operator.thinking_effort);
  form.append(
    field("Operator thinking_effort", effort, "Direct API term; applies to new sessions."),
  );
  const noiseValues = capabilities.realtime.input_noise_reduction.map((v) => v ?? "off");
  const noise = select(noiseValues, s.realtime.audio.input.noise_reduction?.type ?? "off");
  form.append(field("Input noise_reduction", noise, "off, near_field, or far_field."));
  const turnType = select(
    ["server_vad", "semantic_vad"],
    s.realtime.audio.input.turn_detection.type,
  );
  form.append(
    field("Turn detection", turnType, "Choose server_vad threshold or semantic_vad eagerness."),
  );
  const turnValue = document.createElement("div");
  turnValue.className = "inline";
  const threshold = document.createElement("input");
  threshold.type = "number";
  threshold.min = "0";
  threshold.max = "1";
  threshold.step = "0.05";
  threshold.value = String(
    s.realtime.audio.input.turn_detection.type === "server_vad"
      ? s.realtime.audio.input.turn_detection.threshold
      : 0.5,
  );
  const eagerness = select(
    capabilities.realtime.turn_detection.semantic_vad.eagerness,
    s.realtime.audio.input.turn_detection.type === "semantic_vad"
      ? s.realtime.audio.input.turn_detection.eagerness
      : "auto",
  );
  const updateTurn = () => {
    turnValue.replaceChildren();
    turnValue.append(
      turnType.value === "server_vad"
        ? field("threshold", threshold)
        : field("eagerness", eagerness),
    );
  };
  updateTurn();
  turnType.addEventListener("change", updateTurn);
  form.append(turnValue);
  const save = document.createElement("button");
  save.type = "submit";
  save.className = "button--primary";
  save.textContent = "Save defaults";
  form.append(save);
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    save.disabled = true;
    try {
      const noiseValue =
        noise.value === "off" ? null : { type: noise.value as "near_field" | "far_field" };
      const turnDetection =
        turnType.value === "server_vad"
          ? { type: "server_vad" as const, threshold: Number(threshold.value) }
          : {
              type: "semantic_vad" as const,
              eagerness: eagerness.value as "low" | "medium" | "high" | "auto",
            };
      defaults = defaultSettingsRecordSchema.parse(
        await Settings.patchDefaultSettings({
          expectedRevision: defaults.revision,
          settings: {
            ...s,
            realtime: {
              ...s.realtime,
              model: model.value as VoiceSettings["realtime"]["model"],
              audio: { input: { noise_reduction: noiseValue, turn_detection: turnDetection } },
            },
            operator: {
              thinking_effort: effort.value as VoiceSettings["operator"]["thinking_effort"],
            },
          },
        }),
      );
      render();
      setResult("Defaults saved");
    } catch (error) {
      setResult(error instanceof Error ? error.message : String(error));
    } finally {
      save.disabled = false;
    }
  });
  settingsRoot.append(form);
}
async function loadSettings() {
  try {
    capabilities = settingsCapabilitiesSchema.parse(
      await Settings.getSettingsCapabilities(),
    ) as SettingsCapabilities;
    defaults = defaultSettingsRecordSchema.parse(await Settings.getDefaultSettings());
    render();
  } catch {
    settingsRoot.textContent = Capacitor.isNativePlatform()
      ? "Settings unavailable. Start the debug daemon and run adb reverse tcp:8787 tcp:8787."
      : "Settings are available in the Android debug build only.";
  }
}
void loadSettings();

const microphone = document.querySelector<HTMLButtonElement>("#microphone")!;
const secure = document.querySelector<HTMLButtonElement>("#secure")!;
const revoke = document.querySelector<HTMLButtonElement>("#revoke")!;
microphone.addEventListener("click", async () => {
  microphone.disabled = true;
  setResult("Running 10 second capture…");
  let stream: MediaStream | undefined;
  let context: AudioContext | undefined;
  try {
    stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    const track = stream.getAudioTracks()[0];
    if (!track) throw new Error("Microphone track is unavailable");
    context = new AudioContext();
    const analyser = context.createAnalyser();
    analyser.fftSize = 1024;
    context.createMediaStreamSource(stream).connect(analyser);
    const oscillator = context.createOscillator();
    const gain = context.createGain();
    gain.gain.value = 0.03;
    oscillator.frequency.value = 660;
    oscillator.connect(gain).connect(context.destination);
    oscillator.start(context.currentTime + 2);
    oscillator.stop(context.currentTime + 3);
    const samples = new Uint8Array(analyser.fftSize);
    let peak = 0;
    const startedAt = performance.now();
    while (performance.now() - startedAt < 10_000) {
      analyser.getByteTimeDomainData(samples);
      for (const value of samples) peak = Math.max(peak, Math.abs(value - 128));
      await new Promise((r) => setTimeout(r, 100));
    }
    const devices = await navigator.mediaDevices.enumerateDevices();
    setResult({
      pass:
        Boolean(track) && track.readyState === "live" && peak > 0 && context.state === "running",
      captureMs: Math.round(performance.now() - startedAt),
      peak,
      sampleRate: track?.getSettings().sampleRate,
      channelCount: track?.getSettings().channelCount,
      speakerProbe: context.state === "running",
      inputs: devices.filter((d) => d.kind === "audioinput").length,
      outputs: devices.filter((d) => d.kind === "audiooutput").length,
    });
  } catch (error) {
    setResult({ pass: false, error: String(error) });
  } finally {
    stream?.getTracks().forEach((t) => t.stop());
    if (context) await context.close().catch(() => undefined);
    microphone.disabled = false;
  }
});
secure.addEventListener("click", async () => {
  try {
    const before = await SecureCredential.status();
    const stored = before.present
      ? { stored: true }
      : await SecureCredential.storeCredential({ credential: crypto.randomUUID() });
    const verified = await SecureCredential.status();
    setResult({
      pass: stored.stored && verified.present && verified.decryptable,
      recovered: before.present && before.decryptable,
      ...verified,
    });
  } catch (error) {
    setResult({ pass: false, error: String(error) });
  }
});
revoke.addEventListener("click", async () => {
  try {
    const revoked = await SecureCredential.revoke();
    const verified = await SecureCredential.status();
    setResult({
      pass: revoked.revoked && !verified.present,
      ...revoked,
      present: verified.present,
    });
  } catch (error) {
    setResult({ pass: false, error: String(error) });
  }
});
