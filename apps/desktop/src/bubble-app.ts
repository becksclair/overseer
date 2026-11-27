import "@fontsource-variable/inter";
import "@overseer/ui/theme.css";
import "./bubble-app.css";
import "@overseer/ui/voice-orb.css";
import { VoiceOrb } from "@overseer/ui";
import { collectBubbleHitRegions } from "./voice-bubble-regions.ts";

const text = document.querySelector<HTMLElement>("#bubble-text");
const hideButton = document.querySelector<HTMLButtonElement>("#bubble-hide");
const endButton = document.querySelector<HTMLButtonElement>("#bubble-end");
const orbHost = document.querySelector<HTMLElement>("#orb-host");
if (!text || !hideButton || !endButton || !orbHost) throw new Error("Bubble DOM is incomplete");

const orb = new VoiceOrb({ size: 240, label: "Overseer voice activity" }).mount(orbHost);
let active = false;
let regionTask = Promise.resolve();

async function publishRegions() {
  if (!active) return;
  const controls = document.querySelectorAll<HTMLElement>("[data-bubble-hit-region='true']");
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
  text.textContent = presentation.text || "Listening…";
  orb.setAudioBands(presentation.audio);
  orb.setState({ phase: active ? "active" : "inactive", activity: presentation.activity });
  if (needsRegions) scheduleRegions();
});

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
