import { describe, expect, test } from "bun:test";
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  AnalysisCompanion,
  mountAnalysisCompanion,
  type AnalysisCompanionProps,
} from "./analysis-companion.tsx";
import {
  ANALYSIS_COMPANION_FIXTURE_DELEGATION_DENIED,
  ANALYSIS_COMPANION_FIXTURE_SPARSE_UNKNOWNS,
  createAnalysisCompanionFixtureState,
} from "./analysis-companion-fixtures.ts";

const renderCompanion = (overrides: Partial<AnalysisCompanionProps> = {}) =>
  renderToStaticMarkup(
    <AnalysisCompanion
      snapshot={ANALYSIS_COMPANION_FIXTURE_DELEGATION_DENIED}
      expanded={true}
      activeView="inspector"
      surface="desktop"
      onSelectTurn={() => {}}
      onSelectView={() => {}}
      onCollapse={() => {}}
      {...overrides}
    />,
  );

describe("AnalysisCompanion views", () => {
  test("renders Live view with register, standby, context meter, desktop access, video age, cost, and self-timing stages", () => {
    const html = renderCompanion({ activeView: "live" });
    expect(html).toContain('data-view="live"');
    expect(html).toContain("focused");
    expect(html).toContain("Live");
    expect(html).toContain("62%");
    expect(html).toContain('role="progressbar"');
    expect(html).toContain("read");
    expect(html).toContain("16");
    expect(html).toContain("1 active task");
    expect(html).toContain("4.8s");
    expect(html).toContain("18 cents");
    expect(html).toContain("6 minutes and 14 seconds");
    expect(html).toContain("Q3 · 612ms");
    expect(html).toContain("analysis_brain");
    expect(html).toContain("534ms");
    expect(html).toContain("Pinned Findings");
  });

  test("renders Timeline and Inspector with decision probability bars, threshold marker, tool gates, context provenance, omissions, and Wave 2 slots", () => {
    const html = renderCompanion({ activeView: "inspector" });
    expect(html).toContain('data-view="timeline"');
    expect(html).toContain('data-view="inspector"');
    expect(html).toContain('data-selection-source="assistant"');
    expect(html).toContain("Voice synced");
    expect(html).toContain("Highlighted by voice");

    // Timeline turns & badges
    expect(html).toContain("#4");
    expect(html).toContain("delegation");
    expect(html).toContain("Gate denied");
    expect(html).toContain("Interrupted");

    // Decisions & threshold marker
    expect(html).toContain("Operator delegation gate");
    expect(html).toContain("delegate_operator");
    expect(html).toContain("88%");
    expect(html).toContain("Threshold 72%");
    expect(html).toContain("ac-prob-threshold");
    expect(html).toContain("observed");

    // Tool executions
    expect(html).toContain("desktop_observe");
    expect(html).toContain("desktop_click");
    expect(html).toContain("DESKTOP_READ_ONLY");
    expect(html).toContain("denied");
    expect(html).toContain("withheld");

    // Context provenance
    expect(html).toContain("2/4 injected");
    expect(html).toContain("Vesper release dashboard");
    expect(html).toContain("Stale");
    expect(html).toContain("desktop_policy");
    expect(html).toContain("partial");

    // Unknowns & omissions
    expect(html).toContain("Unknowns &amp; Omissions");
    expect(html).toContain("inspectedContext.memory.refs");
    expect(html).toContain("inspect_context_at_turn");

    // Wave 2 slots
    expect(html).toContain('data-slot="simulations"');
    expect(html).toContain("If desktop access were &#x27;on&#x27;");
    expect(html).toContain("simulated");
    expect(html).toContain('data-slot="pins"');
    expect(html).toContain("Read-only desktop gate blocked click");
    expect(html).toContain("confirmed");
  });

  test("discloses unknowns cleanly when runtime context or decision records are unavailable", () => {
    const html = renderCompanion({
      snapshot: ANALYSIS_COMPANION_FIXTURE_SPARSE_UNKNOWNS,
      activeView: "inspector",
    });
    expect(html).toContain("No decision scores were recorded for this turn (unknown).");
    expect(html).toContain("Context provenance was not recorded for this turn.");
    expect(html).toContain("Unknowns &amp; Omissions");
    expect(html).toContain("Not recorded by runtime");
  });

  test("escapes untrusted transcript text and renders nothing when collapsed or inactive", () => {
    const xssSnapshot = {
      ...ANALYSIS_COMPANION_FIXTURE_DELEGATION_DENIED,
      inspectedTurn: {
        ...ANALYSIS_COMPANION_FIXTURE_DELEGATION_DENIED.inspectedTurn!,
        heardTranscript: '<img src=x onerror=alert(1)> & "quoted"',
      },
    };
    const escaped = renderCompanion({ snapshot: xssSnapshot, activeView: "inspector" });
    expect(escaped).toContain("&lt;img src=x onerror=alert(1)&gt; &amp; &quot;quoted&quot;");
    expect(escaped).not.toContain("<img");

    expect(renderCompanion({ expanded: false })).toBe("");
    expect(
      renderCompanion({
        snapshot: { ...ANALYSIS_COMPANION_FIXTURE_DELEGATION_DENIED, active: false },
      }),
    ).toBe("");
  });
});

describe("mountAnalysisCompanion bidirectional sync and teardown", () => {
  test("starts collapsed on auto snapshot, expands on assistant highlight, forwards user turn taps, and wipes DOM on teardown", () => {
    const fixture = createAnalysisCompanionFixtureState({
      ...ANALYSIS_COMPANION_FIXTURE_DELEGATION_DENIED,
      selectionSource: "auto",
      selectedView: "live",
    });
    const host = { hidden: true } as HTMLElement;
    const rendered: Array<React.ReactNode> = [];
    let unmounted = false;
    const selections: Array<{ analysisEpoch: number; turnId: string | null; view?: string }> = [];
    const expandedEvents: boolean[] = [];

    const controller = mountAnalysisCompanion(host, {
      surface: "mobile",
      createRoot: () => ({
        render(node) {
          rendered.push(node);
        },
        unmount() {
          unmounted = true;
        },
      }),
      onSelect(input) {
        selections.push(input);
      },
      onExpandedChange(expanded) {
        expandedEvents.push(expanded);
      },
    });

    // Initial mount stays hidden and renders null.
    expect(host.hidden).toBe(true);
    expect(rendered.at(-1)).toBeNull();

    // Auto snapshot keeps console collapsed until user expands or assistant highlights.
    controller.applyMessage(fixture.get());
    expect(controller.isExpanded()).toBe(false);
    expect(host.hidden).toBe(true);

    // Assistant highlight auto-expands and switches to inspector view.
    controller.applyMessage(fixture.select("turn-3", "inspector", "assistant"));
    expect(controller.isExpanded()).toBe(true);
    expect(host.hidden).toBe(false);
    expect(expandedEvents).toEqual([true]);

    const element = rendered.at(-1) as ReactElement<AnalysisCompanionProps>;
    expect(element).not.toBeNull();
    expect(element.props.activeView).toBe("inspector");
    expect(element.props.snapshot?.selectedTurnId).toBe("turn-3");
    expect(element.props.snapshot?.selectionSource).toBe("assistant");

    // User tapping a turn invokes onSelect with analysisEpoch, turnId, and view.
    element.props.onSelectTurn("turn-1", "inspector");
    expect(selections).toEqual([{ analysisEpoch: 1, turnId: "turn-1", view: "inspector" }]);

    // Stale revision for the same epoch is ignored.
    const beforeStaleRev = controller.getSnapshot()?.revision;
    controller.applyMessage({
      ...ANALYSIS_COMPANION_FIXTURE_DELEGATION_DENIED,
      revision: 1,
      selectedTurnId: "turn-2",
    });
    expect(controller.getSnapshot()?.revision).toBe(beforeStaleRev);

    // Teardown message (active: false) immediately clears snapshot, collapses, hides host, and renders null.
    controller.applyMessage(fixture.teardown());
    expect(controller.isExpanded()).toBe(false);
    expect(controller.getSnapshot()).toBeNull();
    expect(host.hidden).toBe(true);
    expect(rendered.at(-1)).toBeNull();
    expect(expandedEvents).toEqual([true, false]);

    // Explicit clear() and dispose() clean up cleanly.
    controller.dispose();
    expect(unmounted).toBe(true);
  });
});

describe("analysis-companion.css theme, responsive iPad/Android, and accessibility checks", () => {
  test("uses only valid theme.css tokens and includes light/dark, split-pane, reduced-motion, and forced-colors rules", async () => {
    const css = await Bun.file(new URL("./analysis-companion.css", import.meta.url)).text();
    const theme = await Bun.file(new URL("./theme.css", import.meta.url)).text();

    expect(css).toContain(".ac-shell");
    expect(css).toContain("@media (prefers-color-scheme: dark)");
    expect(css).toContain("@media (min-width: 48rem)");
    expect(css).toContain('.ac-body[data-split="true"]');
    expect(css).toContain("env(safe-area-inset-bottom)");
    expect(css).toContain("min-height: 44px");
    expect(css).toContain("color-scheme: inherit");
    expect(css).toContain("@media (prefers-reduced-motion: reduce)");
    expect(css).toContain("@media (prefers-contrast: more)");
    expect(css).toContain("@media (forced-colors: active)");
    expect(css).toContain(":focus-visible");

    const themeTokens = new Set(theme.match(/--t3-[a-z0-9-]+/g) ?? []);
    for (const token of css.match(/--t3-[a-z0-9-]+/g) ?? []) {
      expect(themeTokens.has(token), `${token} must exist in theme.css`).toBe(true);
    }
  });
});
