import { createRoot } from "react-dom/client";
import { lampDetail, objectiveList, objectivesApi } from "./objectives-panel-fixture.tsx";
import { ObjectivesPanel } from "./objectives-panel.tsx";
import "./styles.css";

// The page of `scripts/check-objectives-view.ts`. No app shows this view yet.
document.body.style.cssText =
  "margin: 0 auto; max-width: 44rem; padding: 1.25rem 1rem; background: var(--t3-screen); font-family: system-ui, sans-serif";
createRoot(document.querySelector("main")!).render(
  <ObjectivesPanel
    api={objectivesApi()}
    initialObjectives={location.hash === "#list" ? objectiveList : undefined}
    initialDetail={location.hash === "#detail" ? lampDetail : undefined}
  />,
);
