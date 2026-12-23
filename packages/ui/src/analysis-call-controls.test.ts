import { expect, test } from "bun:test";
import {
  actOnCall,
  readAnalysisCall,
  type AnalysisCallControls,
} from "./analysis-call-controls.ts";

function fixture() {
  const clicks: string[] = [];
  const button = (name: string, pressed = false) =>
    ({
      hidden: false,
      disabled: false,
      closest(this: { hidden: boolean }, selector: string) {
        return selector === "[hidden]" && this.hidden ? this : null;
      },
      getAttribute: (attr: string) => (attr === "aria-pressed" ? String(pressed) : null),
      click: () => clicks.push(name),
    }) as unknown as HTMLButtonElement;
  const question = { id: "question", dataset: { visible: "false" } } as unknown as HTMLElement;
  const approval = { id: "approval", dataset: {}, hidden: true } as HTMLElement;
  const controls: AnalysisCallControls = {
    microphone: button("microphone", true),
    camera: button("camera"),
    end: button("end"),
    elapsed: { textContent: " 04:32 " } as HTMLElement,
    cost: { textContent: "~$0.20" } as HTMLElement,
    requests: [question, approval],
    running: () => true,
    onAttention: () => clicks.push("attention"),
  };
  return { clicks, button, controls, question, approval };
}

test("Analysis reflects the active clock, partial cost, and only the call's available controls", () => {
  const { controls, button, clicks } = fixture();
  expect(readAnalysisCall(controls)).toEqual({
    elapsed: "04:32",
    cost: "~$0.20",
    microphone: { muted: true, disabled: false },
    camera: { active: false, disabled: false },
    end: { disabled: false },
  });
  controls.cost.hidden = true;
  controls.camera.hidden = true;
  controls.microphone.disabled = true;
  controls.screen = button("screen", true);
  const state = readAnalysisCall(controls);
  expect(state.screen?.active).toBe(true);
  expect(state.camera).toBeUndefined();
  expect(state.cost).toBeUndefined();
  expect(state.microphone?.disabled).toBe(true);
  for (const action of ["screen", "microphone", "camera", "end"] as const) {
    actOnCall(controls, action);
  }
  expect(clicks).toEqual(["screen", "end"]);
});

test("questions and approvals prompt a return to the call, never approve on behalf of the owner", () => {
  const { controls, question, approval, clicks } = fixture();
  expect(readAnalysisCall(controls).attention).toBeUndefined();
  approval.hidden = false;
  expect(readAnalysisCall(controls).attention).toBe("Review request");
  question.dataset.visible = "true";
  expect(readAnalysisCall(controls).attention).toBe("Answer question");
  actOnCall(controls, "attention");
  expect(clicks).toEqual(["attention"]);
  controls.running = () => false;
  expect(readAnalysisCall(controls)).toEqual({});
  actOnCall(controls, "end");
  actOnCall(controls, "attention");
  expect(clicks).toEqual(["attention"]);
});
