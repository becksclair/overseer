import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { SessionPlan } from "@overseer/protocol";
import {
  formatPlanConflictNotice,
  nextStatusForToggle,
  PlanChecklistPanel,
  planProgress,
  shouldApplyPlanUpdate,
  type PlanChecklistPanelApi,
} from "./plan-checklist-panel.tsx";

const plan: SessionPlan = {
  sessionId: "session-1",
  threadGeneration: 1,
  revision: 4,
  title: "Launch checklist",
  items: [
    { id: "a", text: "Write tests", status: "done" },
    { id: "b", text: "Ship build", status: "pending" },
  ],
  updatedAt: "2026-01-01T00:00:00.000Z",
  updatedBy: "user",
};

const api: PlanChecklistPanelApi = {
  getPlan: async () => plan,
  replacePlan: async () => ({ ok: true, plan }),
  patchItem: async () => ({ ok: true, plan }),
};

test("renders collapsible plan checklist header, progress, revision, items and add form", () => {
  const html = renderToStaticMarkup(
    <PlanChecklistPanel sessionId="session-1" api={api} initialPlan={plan} />,
  );
  expect(html).toContain('class="plan-checklist"');
  expect(html).toContain("Launch checklist");
  expect(html).toContain('aria-label="1 of 2 done"');
  expect(html).toContain("1/2");
  expect(html).toContain("Rev 4");
  expect(html).toContain('aria-label="Collapse plan"');
  expect(html).toContain('aria-expanded="true"');
  expect(html).toContain('aria-label="Mark &quot;Write tests&quot; as pending"');
  expect(html).toContain('aria-label="Edit plan item Ship build"');
  expect(html).toContain('aria-label="Status for Ship build"');
  expect(html).toContain('role="combobox"');
  expect(html).toContain('aria-label="Delete plan item Ship build"');
  expect(html).toContain('aria-label="New plan item"');
  expect(html).toContain(">Add item</button>");
  expect(html).not.toContain('class="plan-checklist__notice"');
});

test("supports default collapsed state and renders conflict refresh notice format", () => {
  const html = renderToStaticMarkup(
    <PlanChecklistPanel
      sessionId="session-1"
      api={api}
      initialPlan={plan}
      defaultCollapsed={true}
    />,
  );
  expect(html).toContain('aria-label="Expand plan"');
  expect(html).toContain("1/2");
  expect(html).not.toContain("Rev 4");
  expect(html).toContain('aria-expanded="false"');
  expect(html).not.toContain("Write tests");
  expect(formatPlanConflictNotice(7)).toBe(
    "Updated elsewhere — refreshed to rev 7; please reapply if needed",
  );
  expect(nextStatusForToggle("pending")).toBe("done");
  expect(nextStatusForToggle("done")).toBe("pending");
  expect(nextStatusForToggle("blocked")).toBe("done");
  expect(planProgress(plan)).toEqual({ done: 1, total: 2 });
  expect(shouldApplyPlanUpdate(null, plan)).toBe(true);
  expect(shouldApplyPlanUpdate(plan, { ...plan, revision: 3 })).toBe(false);
  expect(shouldApplyPlanUpdate(plan, { ...plan, revision: 4 })).toBe(true);
  expect(shouldApplyPlanUpdate(plan, { ...plan, revision: 5 })).toBe(true);
  expect(shouldApplyPlanUpdate(plan, { ...plan, threadGeneration: 2, revision: 0 })).toBe(true);
  expect(shouldApplyPlanUpdate({ ...plan, threadGeneration: 2, revision: 1 }, plan)).toBe(false);
  expect(shouldApplyPlanUpdate(plan, { ...plan, sessionId: "session-2", revision: 0 })).toBe(true);
});

test("does not render when no session is active and handles empty plans", () => {
  expect(renderToStaticMarkup(<PlanChecklistPanel api={api} />)).toBe("");
  const emptyHtml = renderToStaticMarkup(
    <PlanChecklistPanel
      sessionId="session-1"
      api={api}
      initialPlan={{ ...plan, revision: 0, title: undefined, items: [] }}
    />,
  );
  expect(emptyHtml).toContain("Plan");
  expect(emptyHtml).not.toContain("0/0");
  expect(emptyHtml).not.toContain("Rev 0");
  expect(emptyHtml).toContain("No plan items yet.");
});

test("plan checklist CSS is theme-aware with native controls and no hardcoded colors", async () => {
  const css = await Bun.file(new URL("./plan-checklist-panel.css", import.meta.url)).text();
  expect(css).toContain("color-scheme: light dark");
  expect(css).toContain("var(--t3-foreground)");
  expect(css).toContain("var(--t3-input)");
  expect(css).toContain("var(--t3-input-border)");
  expect(css).toContain("var(--t3-danger)");
  expect(css).toContain("accent-color: var(--t3-primary)");
  expect(css).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
  expect(css).not.toMatch(/\brgba?\(/);
});
