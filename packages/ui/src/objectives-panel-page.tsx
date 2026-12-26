import { createRoot } from "react-dom/client";
import { objectiveScenes, objectivesApi } from "./objectives-panel-fixture.ts";
import { ObjectivesPanel } from "./objectives-panel.tsx";
import "./styles.css";

// The page of `scripts/check-objectives-view.ts`. No app shows this view yet.
document.body.style.cssText =
  "margin: 0 auto; max-width: 44rem; padding: 1.25rem 1rem; background: var(--t3-screen); font-family: system-ui, sans-serif";
const initialDetail = Object.entries(objectiveScenes).find(
  ([name]) => location.hash === `#${name}`,
)?.[1];
let current = initialDetail?.objective;
createRoot(document.querySelector("main")!).render(
  <ObjectivesPanel
    api={objectivesApi({
      // As the daemon does it, for the steps.
      update: async (_, { steps: ops = [] }) => {
        const steps = current!.steps.flatMap((step) => {
          const op = ops.find((one) => "id" in one && one.id === step.id);
          return op?.op === "remove"
            ? []
            : op?.op === "update"
              ? Object.assign({}, step, op)
              : step;
        });
        current = { ...current!, revision: current!.revision + 1, steps };
        return { ok: true, objective: current };
      },
    })}
    initialDetail={initialDetail}
  />,
);
