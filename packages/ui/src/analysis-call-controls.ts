import type { AnalysisCallAction, AnalysisCallState } from "./analysis-instruments.tsx";

/** The call owns capture, confirmation and hangup. Analysis mirrors the controls
 * the call actually offers and sends actions back through those same buttons. */
export type AnalysisCallControls = {
  microphone: HTMLButtonElement;
  camera: HTMLButtonElement;
  screen?: HTMLButtonElement;
  end: HTMLButtonElement;
  elapsed: HTMLElement;
  cost: HTMLElement;
  requests: readonly HTMLElement[];
  running: () => boolean;
  onAttention: () => void;
};

export function analysisRequestElements(root: ParentNode) {
  return Array.from(
    root.querySelectorAll<HTMLElement>(
      "#question, #approval, #action-approval-root, #draft-card-root, #owner-cards-root, #reminder-pause-root, #reminder-create-root, #reminder-move-root",
    ),
  );
}

function available(button?: HTMLButtonElement): button is HTMLButtonElement {
  return !!button && !button.closest("[hidden]");
}

function pressed(button: HTMLButtonElement) {
  return button.getAttribute("aria-pressed") === "true";
}

export function readAnalysisCall(controls: AnalysisCallControls): AnalysisCallState {
  const { microphone, camera, screen, end, elapsed, cost, requests } = controls;
  if (!controls.running()) return {};
  const request = requests.find((node) => !node.hidden && node.dataset.visible !== "false");
  return {
    elapsed: elapsed.textContent?.trim() || undefined,
    cost: cost.hidden ? undefined : cost.textContent?.trim() || undefined,
    microphone: available(microphone)
      ? { muted: pressed(microphone), disabled: microphone.disabled }
      : undefined,
    camera: available(camera) ? { active: pressed(camera), disabled: camera.disabled } : undefined,
    screen: available(screen) ? { active: pressed(screen), disabled: screen.disabled } : undefined,
    end: { disabled: end.disabled },
    attention: request
      ? request.id === "question"
        ? "Answer question"
        : "Review request"
      : undefined,
  };
}

export function actOnCall(controls: AnalysisCallControls, action: AnalysisCallAction) {
  if (!controls.running()) return;
  if (action === "attention") {
    controls.onAttention();
    return;
  }
  const button = controls[action];
  if (available(button) && !button.disabled) button.click();
}

/** Listen only while the console is open. The existing call clock drives time. */
export function watchAnalysisCall(controls: AnalysisCallControls, refresh: () => void) {
  const observer = new MutationObserver(refresh);
  const { microphone, camera, screen, end, elapsed, cost, requests } = controls;
  for (const control of [microphone, camera, screen, end, ...requests]) {
    if (control)
      observer.observe(control, {
        attributes: true,
        attributeFilter: ["aria-pressed", "disabled", "hidden", "data-visible"],
      });
  }
  for (const label of [elapsed, cost]) {
    observer.observe(label, {
      childList: true,
      characterData: true,
      subtree: true,
      attributes: true,
      attributeFilter: ["hidden"],
    });
  }
  return () => observer.disconnect();
}
