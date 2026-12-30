import { describe, expect, test } from "bun:test";
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { AnalysisCompanionControlMessage, AnalysisTurnRecord } from "@overseer/protocol";
import {
  AnalysisCompanion,
  analysisLayout,
  mountAnalysisCompanion,
  type AnalysisCompanionActions,
  type AnalysisCompanionProps,
} from "./analysis-companion.tsx";
import {
  ANALYSIS_COMPANION_FIXTURE_DELEGATION_DENIED,
  ANALYSIS_COMPANION_FIXTURE_SPARSE_UNKNOWNS,
  createAnalysisCompanionFixtureState,
} from "./analysis-companion-fixtures.ts";
import {
  MemoryGraph,
  buildTrace,
  defaultTraceKey,
  memoryRecord,
  traceRecord,
  type EvidenceTrace,
} from "./analysis-evidence.tsx";
import { settleSheet, sheetHeights } from "./analysis-inspector.tsx";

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
    expect(html).toContain("Q3");
    expect(html).toContain("612 ms");
    expect(html).toContain("analysis_brain");
    expect(html).toContain("534 ms");
    expect(html).toContain("Pinned findings");
  });

  test("renders the dialogue, trace and inspector with decision probability bars, threshold marker, tool gates, context provenance, omissions, and Wave 2 slots", () => {
    const html = renderCompanion({ activeView: "inspector" });
    expect(html).toContain('aria-label="Session turns"');
    expect(html).toContain('data-view="inspector"');
    expect(html).toContain('data-selection-source="assistant"');
    expect(html).toContain("Voice synced");
    expect(html).toContain("Highlighted by voice");

    expect(html).toContain("T04");
    expect(html).toContain("Gate denied");
    expect(html).toContain("Interrupted");

    expect(html).toContain("Operator delegation gate");
    expect(html).toContain("delegate_operator");
    expect(html).toContain("88%");
    expect(html).toContain("Threshold 72%");
    expect(html).toContain("ac-score__threshold");
    expect(html).toContain("observed");

    expect(html).toContain("desktop_observe");
    expect(html).toContain("desktop_click");
    expect(html).toContain("DESKTOP_READ_ONLY");
    expect(html).toContain("Denied");
    expect(html).toContain("Withheld");

    expect(html).toContain("2/4 injected");
    expect(html).toContain("Stale");
    expect(html).toContain("desktop_policy");
    expect(html).toContain("partial");

    expect(html).toContain("Unknowns &amp; omissions");
    expect(html).toContain("inspectedContext.memory.refs");
    expect(html).toContain("inspect_context_at_turn");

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
    expect(html).toContain("Unknowns &amp; omissions");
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
  test("binds actions to the visible revision, prevents duplicate sends and drops retired controls and acknowledgements", () => {
    const fixture = createAnalysisCompanionFixtureState();
    const actions: unknown[] = [];
    const rendered: React.ReactNode[] = [];
    const view = () => (rendered.at(-1) as ReactElement<AnalysisCompanionProps>).props;
    const controller = mountAnalysisCompanion({ hidden: true } as HTMLElement, {
      createRoot: () => ({ render: (node) => rendered.push(node), unmount() {} }),
      createRequestId: () => "test-action",
      onSelect() {},
      onAction: async (request) => {
        actions.push(request);
      },
    });
    const frame = fixture.get();
    controller.applyMessage(frame);
    const stale = view().controls!;
    const html = renderToStaticMarkup(rendered.at(-1));
    expect(html).toContain("Pin a finding");
    expect(html).toContain("Compare decisions");
    expect(html).toContain("Discard finding");
    const action = { kind: "pin" as const, label: "Check", summary: "Confirmed" };
    const selected = fixture.select("turn-1", "inspector", "assistant");
    controller.applyMessage(selected);
    stale.run(action);
    expect(actions).toHaveLength(0);
    const current = view().controls!;
    current.run(action);
    current.run(action);
    expect(actions).toEqual([
      {
        type: "analysis-mode.action",
        requestId: "test-action",
        sessionId: selected.sessionId,
        connectionEpoch: selected.connectionEpoch,
        analysisEpoch: selected.analysisEpoch,
        turnId: "turn-1",
        revision: selected.revision,
        action,
      },
    ]);
    expect(view().controls?.pending).toBeTrue();
    controller.handleSelectResult({
      type: "analysis-mode.select.result",
      requestId: "test-action",
      ok: true,
    });
    expect(view().controls?.pending).toBeTrue();
    controller.applyMessage(fixture.teardown());
    current.run(action);
    controller.handleSelectResult({
      type: "analysis-mode.action.result",
      requestId: "test-action",
      ok: false,
      reason: "stale",
    });
    expect(rendered.at(-1)).toBeNull();
    expect(actions).toHaveLength(1);
    controller.dispose();
  });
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

    expect(host.hidden).toBe(true);
    expect(rendered.at(-1)).toBeNull();

    controller.applyMessage(fixture.get());
    expect(controller.isExpanded()).toBe(false);
    expect(host.hidden).toBe(true);

    controller.applyMessage(fixture.select("turn-3", "inspector", "assistant"));
    expect(controller.isExpanded()).toBe(true);
    expect(host.hidden).toBe(false);
    expect(expandedEvents).toEqual([true]);

    const element = rendered.at(-1) as ReactElement<AnalysisCompanionProps>;
    expect(element).not.toBeNull();
    expect(element.props.activeView).toBe("inspector");
    expect(element.props.snapshot?.selectedTurnId).toBe("turn-3");
    expect(element.props.snapshot?.selectionSource).toBe("assistant");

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

    const beforeStaleRev = controller.getSnapshot()?.revision;
    controller.applyMessage({
      ...ANALYSIS_COMPANION_FIXTURE_DELEGATION_DENIED,
      revision: 1,
      selectedTurnId: "turn-2",
    });
    expect(controller.getSnapshot()?.revision).toBe(beforeStaleRev);

    controller.applyMessage(fixture.teardown());
    expect(controller.isExpanded()).toBe(false);
    expect(controller.getSnapshot()).toBeNull();
    expect(host.hidden).toBe(true);
    expect(rendered.at(-1)).toBeNull();
    expect(expandedEvents).toEqual([true, false]);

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

    const epoch2Rev3 = {
      ...ANALYSIS_COMPANION_FIXTURE_DELEGATION_DENIED,
      analysisEpoch: 2,
      revision: 3,
      selectionSource: "assistant" as const,
    };
    controller.applyMessage(epoch2Rev3);
    expect(controller.isExpanded()).toBe(true);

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

    controller.clear();
    expect(controller.getSnapshot()).toBeNull();
    expect(controller.isExpanded()).toBe(false);

    controller.applyMessage({ ...epoch2Rev3, revision: 2 });
    controller.applyMessage({ ...epoch2Rev3, revision: 3 });
    expect(controller.getSnapshot()).toBeNull();
    expect(controller.isExpanded()).toBe(false);
    expect(host.hidden).toBe(true);

    controller.applyMessage({
      ...epoch2Rev3,
      analysisEpoch: 3,
      revision: 1,
      selectionSource: "auto",
    });
    expect(controller.getSnapshot()?.analysisEpoch).toBe(3);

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

    const el0 = rendered.at(-1) as ReactElement<AnalysisCompanionProps>;
    el0.props.onSelectTurn("turn-1", "inspector");
    const elAfterA = rendered.at(-1) as ReactElement<AnalysisCompanionProps>;
    expect(elAfterA.props.pendingTurnId).toBe("turn-1");

    elAfterA.props.onSelectTurn("turn-2", "inspector");
    const elAfterB = rendered.at(-1) as ReactElement<AnalysisCompanionProps>;
    expect(elAfterB.props.pendingTurnId).toBe("turn-2");

    controller.handleSelectResult({
      type: "analysis-mode.select.result",
      requestId: "req-1",
      ok: true,
      revision: 5,
    });
    controller.applyMessage(fixture.select("turn-1", "inspector", "user"));

    const afterASnapshot = rendered.at(-1) as ReactElement<AnalysisCompanionProps>;
    expect(afterASnapshot.props.pendingTurnId).toBe("turn-2");
    expect(renderToStaticMarkup(afterASnapshot)).toContain('data-pending="true"');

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

    const el = rendered.at(-1) as ReactElement<AnalysisCompanionProps>;
    el.props.onCollapse();
    expect(controller.isExpanded()).toBe(false);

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

const mount = (actions: Partial<AnalysisCompanionActions> = {}) => {
  const rendered: React.ReactNode[] = [];
  const controller = mountAnalysisCompanion({ hidden: true } as HTMLElement, {
    createRoot: () => ({ render: (node) => rendered.push(node), unmount() {} }),
    onSelect() {},
    ...actions,
  });
  return {
    controller,
    view: () => (rendered.at(-1) as ReactElement<AnalysisCompanionProps>).props,
    html: () => renderToStaticMarkup(rendered.at(-1)),
  };
};

const frame = (revision: number, overrides: Partial<AnalysisCompanionControlMessage> = {}) => ({
  ...ANALYSIS_COMPANION_FIXTURE_DELEGATION_DENIED,
  revision,
  selectionSource: "auto" as const,
  selectedView: "live" as const,
  ...overrides,
});

describe("host integration", () => {
  test("opens once for each time Analysis Mode starts, and a hidden console stays hidden", () => {
    const { controller, view } = mount({ autoExpand: true });
    controller.applyMessage(frame(1));
    expect(controller.isExpanded()).toBeTrue();
    view().onCollapse();
    controller.applyMessage(frame(2));
    expect(controller.isExpanded()).toBeFalse();
    controller.applyMessage(frame(1, { analysisEpoch: 2 }));
    expect(controller.isExpanded()).toBeTrue();

    controller.clear();
    controller.applyMessage(frame(2, { analysisEpoch: 2 }));
    expect(controller.isExpanded()).toBeFalse();
  });

  test("a reconnect brings back a console that was open, not one that was hidden", () => {
    const { controller } = mount({ autoExpand: true });
    controller.applyMessage(frame(1));
    controller.clear({ resetConnection: true });
    controller.applyMessage(frame(1));
    expect(controller.isExpanded()).toBeTrue();
    controller.setExpanded(false);
    controller.clear({ resetConnection: true });
    controller.applyMessage(frame(1));
    expect(controller.isExpanded()).toBeFalse();
  });

  test("opens on the evidence, and keeps the live view once someone chooses it", () => {
    const { controller, view } = mount({ autoExpand: true, createRequestId: () => "r" });
    controller.applyMessage(frame(1));
    expect(view().activeView).toBe("inspector");
    view().onSelectView("live");
    controller.applyMessage(frame(2, { selectionSource: "user" }));
    controller.applyMessage(frame(3));
    expect(view().activeView).toBe("live");
    controller.applyMessage(frame(1, { analysisEpoch: 2 }));
    expect(view().activeView).toBe("inspector");
  });

  test("shows the identity, clock and only the call controls the host supplies", () => {
    const { controller, html } = mount({ autoExpand: true, onCallAction() {}, onExit() {} });
    controller.applyMessage(frame(1));
    expect(html()).toContain("6 minutes and 14 seconds");
    expect(html()).not.toContain("Mute microphone");
    expect(html()).toContain("ac-dial__face");
    expect(html()).not.toContain("data-persona");
    controller.setCall({
      identity: { personaId: "atlas", name: "Atlas", detail: "Live voice" },
      elapsed: "06:14",
      cost: "$0.18",
      microphone: { muted: true },
      end: {},
      attention: "1 approval",
    });
    const shown = html();
    expect(shown).toContain('data-persona="atlas"');
    expect(shown).toContain("Live voice");
    expect(shown).toContain("$0.18 · Live");
    expect(shown).toMatch(/aria-pressed="true" aria-label="Mute microphone"/);
    expect(shown).toContain('aria-label="End call"');
    expect(shown).toContain("1 approval");
    expect(shown).toContain('aria-label="Review &amp; exit"');
    expect(shown).not.toContain("Share camera");
  });
});

const edges = (trace: EvidenceTrace) =>
  trace.edges.map(({ from, to, tone, dashed }) => `${from}>${to} ${tone}${dashed ? " -" : ""}`);

describe("recorded evidence", () => {
  const turn = ANALYSIS_COMPANION_FIXTURE_DELEGATION_DENIED.inspectedTurn!;
  const context = ANALYSIS_COMPANION_FIXTURE_DELEGATION_DENIED.inspectedContext!;

  test("draws a path only where one was recorded, and marks what never ran", () => {
    expect(defaultTraceKey(turn)).toBe("t1");
    const trace = buildTrace(turn, "t1");
    expect(trace.route.map(({ label, value }) => `${label} ${value}`)).toEqual([
      "Operator 88%",
      "Reply 9%",
      "Clarify 3%",
      "Desktop write gate: Deny write 99%",
    ]);
    expect(edges(trace)).toEqual([
      "d0:0>t0 ok",
      "t0>o0 ok",
      "d0:0>t1 stop",
      "t1>o1 stop",
      "d0:0>t2 skip -",
      "t2>o2 skip -",
    ]);
  });

  test("leaves gaps in the record as gaps", () => {
    const bare: AnalysisTurnRecord = { ...turn, decisions: [], toolExecutions: [] };
    delete bare.route;
    const trace = buildTrace(bare, "turn");
    expect([trace.route, trace.calls, trace.edges]).toEqual([[], [], []]);
    expect(trace.outcomes.map(({ label }) => label)).toEqual(["Completed"]);

    const calls = buildTrace({ ...bare, toolExecutions: turn.toolExecutions }, "t0");
    expect(edges(calls)).toEqual(["t0>o0 ok", "t1>o1 stop", "t2>o2 skip -"]);
    expect(traceRecord(bare, "t9")).toBeNull();
    expect(traceRecord(bare, "d4:0")).toBeNull();
  });

  test("keeps recorded identifiers, unknown timings and untaken choices honest", () => {
    const denied = traceRecord(turn, "t1")!;
    expect(denied).toMatchObject({ tone: "stop", stamp: "Denied", code: "DESKTOP_READ_ONLY" });
    expect(denied.facts).toContainEqual(["Tool", "desktop_click"]);
    const { durationMs: _, ...untimed } = turn.toolExecutions[0]!;
    expect(traceRecord({ ...turn, toolExecutions: [untimed] }, "t0")!.facts).toContainEqual([
      "Duration",
      "Unknown",
    ]);
    expect(traceRecord(turn, "d0:1")!.body).toEqual([
      "This choice was not taken. What would have followed is unknown.",
    ]);
  });

  test("shows which memories were included, left out or not described", () => {
    const html = renderToStaticMarkup(
      <MemoryGraph context={context} selectedKey="m0" onPick={() => {}} dial={null} />,
    );
    expect(html).toContain("Recall · 4 matches");
    expect(html).toContain("Vesper release dashboard, included");
    expect(html).toContain("Archived deploy checklist, left out");
    expect(html).toContain("1 match not shown");
    expect(memoryRecord(context, "m2").stamp).toBe("Left out");
    expect(memoryRecord(null, "m0").title).toBe("Memory was not recorded.");
  });
});

describe("console layout", () => {
  test("chooses a layout from the space available", () => {
    expect(analysisLayout(1_194, 834)).toBe("wide");
    expect(analysisLayout(834, 1_194)).toBe("portrait");
    for (const [width, height] of [
      [393, 852],
      [320, 568],
      [844, 390],
      [420, 600],
      [520, 720],
    ])
      expect(analysisLayout(width!, height!)).toBe("phone");
  });

  test("fits the inspector heights to the screen and settles a drag on one of them", () => {
    const heights = sheetHeights(650, 76);
    expect(heights).toEqual([76, 270, 466]);
    expect(sheetHeights(300, 68)).toEqual([68, 300]);
    expect(sheetHeights(80, 68)).toEqual([68]);
    expect(settleSheet(heights, 0, 100)).toBe(0);
    expect(settleSheet(heights, 0, 110)).toBe(1);
    expect(settleSheet(heights, 0, 420)).toBe(2);
    expect(settleSheet(heights, 2, 430)).toBe(1);
    expect(settleSheet(heights, 0, 40)).toBe(0);
  });
});

describe("analysis-companion.css theme, responsive iPad/Android, and accessibility checks", () => {
  test("keeps one palette in both appearances, uses valid theme.css tokens and includes every layout, reduced-motion, and forced-colors rules", async () => {
    const css = await Bun.file(new URL("./analysis-companion.css", import.meta.url)).text();
    const theme = await Bun.file(new URL("./theme.css", import.meta.url)).text();

    expect(css).toContain(".ac-shell");
    expect(css).toMatch(
      /\.ac-shell,\s*\.ac-ghost \{[^}]*--halo-accent: #54e4e6[^}]*color-scheme: dark/s,
    );
    expect(css).not.toContain("prefers-color-scheme");
    expect(css).toContain('[data-layout="portrait"]');
    expect(css).toContain('[data-layout="phone"]');
    expect(css).toContain("env(safe-area-inset-bottom");
    expect(css).toContain("min-height: 44px");
    expect(css).toContain("@media (prefers-reduced-motion: reduce)");
    expect(css).toContain("@media (prefers-contrast: more)");
    expect(css).toContain("@media (forced-colors: active)");
    expect(css).toContain(":focus-visible");

    const themeTokens = new Set(theme.match(/--t3-[a-z0-9-]+/g) ?? []);
    for (const token of css.match(/--t3-[a-z0-9-]+/g) ?? []) {
      if (token === "--t3-font-mono") continue;
      expect(themeTokens.has(token), `${token} must exist in theme.css`).toBe(true);
    }
  });
});
