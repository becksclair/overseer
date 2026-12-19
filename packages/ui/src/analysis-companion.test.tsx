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

    // User tapping a turn invokes onSelect with requestId, analysisEpoch, turnId, and view,
    // and enters pending state without rendering stale mismatched inspector evidence (S7).
    element.props.onSelectTurn("turn-1", "inspector");
    expect(selections).toHaveLength(1);
    expect(selections[0]).toMatchObject({
      analysisEpoch: 1,
      turnId: "turn-1",
      view: "inspector",
    });
    const pendingEl = rendered.at(-1) as ReactElement<AnalysisCompanionProps>;
    expect(pendingEl.props.pendingTurnId).toBe("turn-1");
    const pendingHtml = renderToStaticMarkup(pendingEl);
    expect(pendingHtml).toContain('data-pending="true"');
    expect(pendingHtml).toContain("Loading turn details");
    expect(pendingHtml).not.toContain("User barge-in after 410ms");
    expect(pendingHtml).not.toContain("Camera frame freshness check");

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

  test("preserves connection watermark across exit so delayed stale active/inactive frames are dropped (S4)", () => {
    const host = { hidden: true } as HTMLElement;
    const rendered: Array<React.ReactNode> = [];
    const controller = mountAnalysisCompanion(host, {
      surface: "desktop",
      createRoot: () => ({
        render(node) {
          rendered.push(node);
        },
        unmount() {},
      }),
      onSelect() {},
    });

    // Enter epoch 2, rev 3.
    const epoch2Rev3 = {
      ...ANALYSIS_COMPANION_FIXTURE_DELEGATION_DENIED,
      analysisEpoch: 2,
      revision: 3,
      selectionSource: "assistant" as const,
    };
    controller.applyMessage(epoch2Rev3);
    expect(controller.isExpanded()).toBe(true);

    // Delayed teardown from OLDER epoch 1 must NOT wipe active epoch 2.
    controller.applyMessage({
      ...epoch2Rev3,
      analysisEpoch: 1,
      revision: 99,
      active: false,
      selectedTurnId: null,
      timeline: [],
      inspectedTurn: null,
      inspectedContext: null,
    });
    expect(controller.getSnapshot()?.analysisEpoch).toBe(2);
    expect(controller.isExpanded()).toBe(true);

    // Local clear() on Analysis Mode exit preserves watermark so delayed rev 2 or rev 3 active frame
    // from the exited epoch cannot repopulate or reopen the console.
    controller.clear();
    expect(controller.getSnapshot()).toBeNull();
    expect(controller.isExpanded()).toBe(false);

    controller.applyMessage({ ...epoch2Rev3, revision: 2 });
    controller.applyMessage({ ...epoch2Rev3, revision: 3 });
    expect(controller.getSnapshot()).toBeNull();
    expect(controller.isExpanded()).toBe(false);
    expect(host.hidden).toBe(true);

    // A genuinely newer epoch (epoch 3, rev 1) IS accepted.
    controller.applyMessage({
      ...epoch2Rev3,
      analysisEpoch: 3,
      revision: 1,
      selectionSource: "auto",
    });
    expect(controller.getSnapshot()?.analysisEpoch).toBe(3);

    // resetConnection clears the watermark for a brand new call/connection.
    controller.clear({ resetConnection: true });
    controller.applyMessage({
      ...epoch2Rev3,
      analysisEpoch: 1,
      revision: 1,
      selectionSource: "auto",
    });
    expect(controller.getSnapshot()?.analysisEpoch).toBe(1);
  });

  test("correlates analysis-mode.select.result and restores previous selection with error notice on rejection (S7)", async () => {
    const host = { hidden: true } as HTMLElement;
    const rendered: Array<React.ReactNode> = [];
    let reqCounter = 0;
    let shouldThrow = false;
    const controller = mountAnalysisCompanion(host, {
      surface: "desktop",
      createRequestId: () => `req-${++reqCounter}`,
      createRoot: () => ({
        render(node) {
          rendered.push(node);
        },
        unmount() {},
      }),
      onSelect() {
        if (shouldThrow) throw new Error("control is disconnected");
      },
    });

    controller.applyMessage({
      ...ANALYSIS_COMPANION_FIXTURE_DELEGATION_DENIED,
      selectedTurnId: "turn-4",
      selectedView: "inspector",
      selectionSource: "assistant",
    });

    // Server rejects turn-1 selection via analysis-mode.select.result.
    const el1 = rendered.at(-1) as ReactElement<AnalysisCompanionProps>;
    el1.props.onSelectTurn("turn-1", "timeline");
    expect((rendered.at(-1) as ReactElement<AnalysisCompanionProps>).props.pendingTurnId).toBe(
      "turn-1",
    );

    controller.handleSelectResult({
      type: "analysis-mode.select.result",
      requestId: "req-1",
      ok: false,
      reason: "Turn is no longer available",
    });

    const rolledBack = rendered.at(-1) as ReactElement<AnalysisCompanionProps>;
    expect(rolledBack.props.pendingTurnId).toBeNull();
    expect(rolledBack.props.activeView).toBe("inspector");
    expect(rolledBack.props.snapshot?.selectedTurnId).toBe("turn-4");
    expect(rolledBack.props.selectionError).toBe("Turn is no longer available");

    // Transport failure in onSelect also rolls back cleanly.
    shouldThrow = true;
    rolledBack.props.onSelectTurn("turn-2", "timeline");
    await Promise.resolve();
    await Promise.resolve();
    const rolledBack2 = rendered.at(-1) as ReactElement<AnalysisCompanionProps>;
    expect(rolledBack2.props.pendingTurnId).toBeNull();
    expect(rolledBack2.props.activeView).toBe("inspector");
    expect(rolledBack2.props.selectionError).toBe("control is disconnected");
  });

  test("retains pending selection B across earlier A response and routine telemetry refresh until B confirms or rejects (S7)", () => {
    const fixture = createAnalysisCompanionFixtureState({
      ...ANALYSIS_COMPANION_FIXTURE_DELEGATION_DENIED,
      revision: 4,
      selectedTurnId: "turn-4",
      selectedView: "inspector",
      selectionSource: "assistant",
    });
    const host = { hidden: true } as HTMLElement;
    const rendered: Array<React.ReactNode> = [];
    let reqCounter = 0;

    const controller = mountAnalysisCompanion(host, {
      surface: "desktop",
      createRequestId: () => `req-${++reqCounter}`,
      createRoot: () => ({
        render(node) {
          rendered.push(node);
        },
        unmount() {},
      }),
      onSelect() {},
    });

    controller.applyMessage(fixture.get());

    // 1. User selects A (turn-1, req-1), then immediately selects B (turn-2, req-2) before A resolves.
    const el0 = rendered.at(-1) as ReactElement<AnalysisCompanionProps>;
    el0.props.onSelectTurn("turn-1", "inspector");
    const elAfterA = rendered.at(-1) as ReactElement<AnalysisCompanionProps>;
    expect(elAfterA.props.pendingTurnId).toBe("turn-1");

    elAfterA.props.onSelectTurn("turn-2", "inspector");
    const elAfterB = rendered.at(-1) as ReactElement<AnalysisCompanionProps>;
    expect(elAfterB.props.pendingTurnId).toBe("turn-2");

    // 2. Earlier A result (req-1, rev 5) and A's companion snapshot (turn-1, rev 5) arrive while B is pending.
    controller.handleSelectResult({
      type: "analysis-mode.select.result",
      requestId: "req-1",
      ok: true,
      revision: 5,
    });
    controller.applyMessage(fixture.select("turn-1", "inspector", "user"));

    // Pending B MUST remain active (not cleared by A's snapshot!) and Inspector stays in pending state for turn-2.
    const afterASnapshot = rendered.at(-1) as ReactElement<AnalysisCompanionProps>;
    expect(afterASnapshot.props.pendingTurnId).toBe("turn-2");
    expect(renderToStaticMarkup(afterASnapshot)).toContain('data-pending="true"');

    // 3. Routine telemetry refresh (rev 6, selectionSource: "auto") arrives while B is still pending.
    controller.applyMessage({
      ...fixture.get(),
      revision: 6,
      selectionSource: "auto",
      live: {
        ...fixture.get().live,
        latestQueryTiming: {
          querySeq: 5,
          totalMs: 280,
          stages: [{ stage: "brain", durationMs: 280 }],
        },
      },
    });
    const afterTelemetry = rendered.at(-1) as ReactElement<AnalysisCompanionProps>;
    expect(afterTelemetry.props.pendingTurnId).toBe("turn-2");
    expect(afterTelemetry.props.snapshot?.live.latestQueryTiming?.totalMs).toBe(280);

    // 4. Now B (req-2) is rejected by the server -> rejection handler STILL fires and rolls back cleanly!
    controller.handleSelectResult({
      type: "analysis-mode.select.result",
      requestId: "req-2",
      ok: false,
      reason: "Turn turn-2 was evicted",
    });
    const afterBRejected = rendered.at(-1) as ReactElement<AnalysisCompanionProps>;
    expect(afterBRejected.props.pendingTurnId).toBeNull();
    expect(afterBRejected.props.selectionError).toBe("Turn turn-2 was evicted");
    expect(afterBRejected.props.snapshot?.selectedTurnId).toBe("turn-1");

    // 5. Next selection C (turn-3, req-3): server acks ok with rev 7, then rev 7 companion snapshot arrives -> clears cleanly!
    afterBRejected.props.onSelectTurn("turn-3", "inspector");
    expect((rendered.at(-1) as ReactElement<AnalysisCompanionProps>).props.pendingTurnId).toBe(
      "turn-3",
    );
    controller.handleSelectResult({
      type: "analysis-mode.select.result",
      requestId: "req-3",
      ok: true,
      revision: 7,
    });
    // Still pending until rev 7 snapshot arrives.
    expect((rendered.at(-1) as ReactElement<AnalysisCompanionProps>).props.pendingTurnId).toBe(
      "turn-3",
    );
    controller.applyMessage({
      ...fixture.select("turn-3", "inspector", "user"),
      revision: 7,
    });
    const afterCConfirmed = rendered.at(-1) as ReactElement<AnalysisCompanionProps>;
    expect(afterCConfirmed.props.pendingTurnId).toBeNull();
    expect(afterCConfirmed.props.selectionError).toBeNull();
    expect(afterCConfirmed.props.snapshot?.inspectedTurn?.turnId).toBe("turn-3");
  });

  test("Hide sticks across routine telemetry refreshes and only re-opens on a new explicit assistant highlight (S8)", () => {
    const host = { hidden: true } as HTMLElement;
    const rendered: Array<React.ReactNode> = [];
    const controller = mountAnalysisCompanion(host, {
      surface: "desktop",
      createRoot: () => ({
        render(node) {
          rendered.push(node);
        },
        unmount() {},
      }),
      onSelect() {},
    });

    const base = {
      ...ANALYSIS_COMPANION_FIXTURE_DELEGATION_DENIED,
      analysisEpoch: 1,
      revision: 2,
      selectedTurnId: "turn-4",
      selectedView: "inspector" as const,
      selectionSource: "assistant" as const,
    };
    controller.applyMessage(base);
    expect(controller.isExpanded()).toBe(true);

    // User collapses (hides) the console.
    const el = rendered.at(-1) as ReactElement<AnalysisCompanionProps>;
    el.props.onCollapse();
    expect(controller.isExpanded()).toBe(false);

    // Routine telemetry refresh (same turn, even if sticky "assistant" OR reset to "auto") must NOT reopen.
    controller.applyMessage({
      ...base,
      revision: 3,
      selectionSource: "assistant",
      live: {
        ...base.live,
        latestQueryTiming: {
          querySeq: 4,
          totalMs: 310,
          stages: [{ stage: "brain", durationMs: 310 }],
        },
      },
    });
    expect(controller.isExpanded()).toBe(false);

    controller.applyMessage({
      ...base,
      revision: 4,
      selectionSource: "auto",
    });
    expect(controller.isExpanded()).toBe(false);

    // A genuinely new explicit assistant highlight on another turn DOES auto-expand.
    controller.applyMessage({
      ...base,
      revision: 5,
      selectedTurnId: "turn-3",
      selectedView: "inspector",
      selectionSource: "assistant",
    });
    expect(controller.isExpanded()).toBe(true);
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
