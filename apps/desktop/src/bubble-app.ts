import "@fontsource-variable/inter";
import "@overseer/ui/theme.css";
import "./bubble-app.css";
import "./analysis-mode-ui.css";
import "@overseer/ui/voice-orb.css";
import { renderWorkLabel } from "@overseer/ui/chat-events";
import { VoiceOrb } from "@overseer/ui";
import { collectBubbleHitRegions } from "./voice-bubble-regions.ts";

const text = document.querySelector<HTMLElement>("#bubble-text");
const snapButton = document.querySelector<HTMLButtonElement>("#bubble-snap");
const hideButton = document.querySelector<HTMLButtonElement>("#bubble-hide");
const endButton = document.querySelector<HTMLButtonElement>("#bubble-end");
const snapshotPill = document.querySelector<HTMLElement>("#bubble-snapshot-pill");
const snapshotLabel = document.querySelector<HTMLElement>("#bubble-snapshot-label");
const snapshotClearButton = document.querySelector<HTMLButtonElement>("#bubble-snapshot-clear");
const cameraPill = document.querySelector<HTMLElement>("#bubble-camera-pill");
const cameraStopButton = document.querySelector<HTMLButtonElement>("#bubble-camera-stop");
const analysisPill = document.querySelector<HTMLElement>("#bubble-analysis-pill");
const orbHost = document.querySelector<HTMLElement>("#orb-host");
if (
  !text ||
  !snapButton ||
  !hideButton ||
  !endButton ||
  !snapshotPill ||
  !snapshotLabel ||
  !snapshotClearButton ||
  !cameraPill ||
  !cameraStopButton ||
  !analysisPill ||
  !orbHost
)
  throw new Error("Bubble DOM is incomplete");

const orb = new VoiceOrb({ size: 240, label: "Overseer voice activity" }).mount(orbHost);
let active = false;
let regionTask = Promise.resolve();

async function publishRegions() {
  if (!active) return;
  const controls = [
    ...document.querySelectorAll<HTMLElement>("[data-bubble-hit-region='true']"),
  ].filter((el) => !el.hidden);
  const result = await window.overseerBubble.regions(collectBubbleHitRegions(controls));
  if (!result.available) throw new Error(result.reason ?? "Bubble input regions failed");
  document.documentElement.dataset.regionGeneration = String(result.generation ?? 0);
}

function scheduleRegions() {
  if (!active) return;
  regionTask = regionTask.then(publishRegions).catch(async () => {
    await window.overseerBubble.hide();
  });
}

window.overseerBubble.onPresentation((presentation) => {
  const needsRegions = presentation.active && !active;
  active = presentation.active;
  const nextLayout = presentation.compact ? "compact" : "default";
  const standby = presentation.activity === "standby";
  const working = !!presentation.working && !standby;
  const label = standby ? "Standby" : presentation.text;
  // Without a message, only the buttons take clicks.
  const pillRegion = String(!working && !!label);
  const pill = text.parentElement!;
  const layoutChanged =
    document.documentElement.dataset.layout !== nextLayout ||
    pill.dataset.bubbleHitRegion !== pillRegion;
  document.documentElement.dataset.layout = nextLayout;
  if (layoutChanged) {
    pill.dataset.bubbleHitRegion = pillRegion;
    snapButton.parentElement!.dataset.bubbleHitRegion = String(pillRegion === "false");
  }
  renderWorkLabel(text, label, working);
  const showAnalysis = Boolean(presentation.analysisMode);
  orb.setAudioBands(presentation.audio);
  orb.setState({
    phase: active ? "active" : "inactive",
    activity: presentation.activity,
    analysisMode: showAnalysis,
  });
  const snap = presentation.snapshot;
  const showSnap = Boolean(snap && (snap.active || snap.message));
  const visibilityChanged = snapshotPill.hidden === showSnap;
  snapshotPill.hidden = !showSnap;
  if (showSnap && snap) {
    snapshotLabel.textContent =
      snap.message ??
      (snap.active ? `Looking at ${snap.appName || "window"}` : "Snapshot unavailable");
    snapshotClearButton.hidden = !snap.active;
  }
  const showCamera = Boolean(presentation.camera?.active);
  const cameraChanged = cameraPill.hidden === showCamera;
  cameraPill.hidden = !showCamera;
  const analysisChanged = analysisPill.hidden === showAnalysis;
  analysisPill.hidden = !showAnalysis;
  if (showAnalysis) document.documentElement.dataset.analysisMode = "true";
  else delete document.documentElement.dataset.analysisMode;
  if (needsRegions || visibilityChanged || cameraChanged || analysisChanged || layoutChanged)
    scheduleRegions();
});

snapButton.addEventListener("click", () => void window.overseerBubble.snap());
snapshotClearButton.addEventListener("click", () => void window.overseerBubble.clearSnapshot());
cameraStopButton.addEventListener("click", () => void window.overseerBubble.stopCamera());
hideButton.addEventListener("click", () => void window.overseerBubble.hide());
endButton.addEventListener("click", () => void window.overseerBubble.end());
document.addEventListener("keydown", (event) => {
  if (event.key !== "Escape") return;
  event.preventDefault();
  void window.overseerBubble.hide();
});

new ResizeObserver(scheduleRegions).observe(document.documentElement);
new MutationObserver(scheduleRegions).observe(document.body, {
  subtree: true,
  attributes: true,
  attributeFilter: ["hidden", "disabled", "aria-hidden"],
});
