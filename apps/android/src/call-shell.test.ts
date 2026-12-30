import { afterEach, expect, test } from "bun:test";
import { FakeElement } from "@overseer/test-support";
import { formatCallTime } from "@overseer/ui/call-cost";
import { currentCallCost, mountCallShell, resolveCallGeometry } from "./call-shell";

const surface = {
  costUsd: 0,
  calls: 0,
  inputTokens: 0,
  cachedInputTokens: 0,
  outputTokens: 0,
  reasoningTokens: 0,
  totalTokens: 0,
  subscriptionTokens: 0,
};
const rollup = (overrides: Record<string, unknown> = {}) => ({
  voiceSessionId: "session",
  logicalCallId: "call-1",
  totalCostUsd: 0.184,
  costBasis: { reported: 1, estimated: 0, missing: 0 },
  voiceCostUsd: 0.1,
  llmCostUsd: 0.084,
  voice: {
    activeSeconds: 60,
    pausedSeconds: 0,
    totalSeconds: 60,
    costUsd: 0.1,
    providerSessionCount: 1,
  },
  bySurface: {
    voice: surface,
    brain: surface,
    subagent: surface,
    compaction: surface,
    routine: surface,
    ephemeral: surface,
  },
  byProviderModel: [],
  totalTokens: 0,
  cachedInputTokens: 0,
  subscriptionTokens: 0,
  updatedAt: "2026-12-23T09:00:00.000Z",
  ...overrides,
});

const layout = (width: number, height: number) => {
  const { layout: name, side } = resolveCallGeometry(width, height);
  return side ? `${name} side` : name;
};

test("each screen gets the call layout it has room for", () => {
  expect(layout(393, 852)).toBe("phone");
  expect(layout(320, 568)).toBe("phone");
  expect(layout(844, 390)).toBe("phone side");
  expect(layout(667, 375)).toBe("phone side");
  expect(layout(1194, 834)).toBe("wide");
  expect(layout(700, 600)).toBe("wide");
  expect(layout(834, 1194)).toBe("stacked");
  expect(layout(744, 1133)).toBe("stacked");
  expect(resolveCallGeometry(393, 852)).toMatchObject({ head: 108, tight: false });
  expect(resolveCallGeometry(844, 390)).toMatchObject({ head: 84, tight: false });
  expect(resolveCallGeometry(360, 290).tight).toBe(true);
});

test("call time grows an hour only when there is one", () => {
  expect(formatCallTime(-5)).toBe("00:00");
  expect(formatCallTime(374_900)).toBe("06:14");
  expect(formatCallTime(3_723_000)).toBe("1:02:03");
});

const call = { voiceSessionId: "session", logicalCallId: "call-1" };

test("the header cost belongs to this call and says how sure it is", () => {
  expect(currentCallCost(rollup(), call)).toEqual({ short: "$0.18", full: "Cost so far $0.18" });
  expect(currentCallCost(rollup(), { ...call, logicalCallId: "call-2" })).toBeUndefined();
  expect(currentCallCost(rollup(), undefined)).toBeUndefined();
  expect(currentCallCost({ totalCostUsd: 1 }, call)).toBeUndefined();
  expect(
    currentCallCost(rollup({ costBasis: { reported: 0, estimated: 2, missing: 1 } }), call),
  ).toEqual({
    short: "~$0.18+",
    full: "Estimated cost so far $0.18, not counting usage without a price",
  });
  expect(currentCallCost(rollup({ totalCostUsd: 0.004 }), call)?.short).toBe("< $0.01");
  expect(
    currentCallCost(
      rollup({ totalCostUsd: 0, costBasis: { reported: 0, estimated: 0, missing: 3 } }),
      call,
    ),
  ).toBeUndefined();
});

const runtime = globalThis as unknown as Record<string, unknown>;
const originals = new Map<string, unknown>();
let unmount: (() => void) | undefined;
afterEach(() => {
  unmount?.();
  unmount = undefined;
  for (const [key, value] of originals) {
    if (value === undefined) delete runtime[key];
    else runtime[key] = value;
  }
  originals.clear();
});

class Element extends FakeElement {
  style = { setProperty: () => {}, removeProperty: () => {} };
  contained: unknown[] = [];
  contains(element: unknown) {
    return this.contained.includes(element);
  }
  matches() {
    return true;
  }
  toggleAttribute(name: string, force: boolean) {
    if (force) this.setAttribute(name, "");
    else this.removeAttribute(name);
  }
  focus() {
    (runtime.document as { activeElement: unknown }).activeElement = this;
  }
}

function mountFixture(width = 393, height = 852) {
  for (const key of [
    "document",
    "window",
    "MutationObserver",
    "requestAnimationFrame",
    "setInterval",
  ])
    originals.set(key, runtime[key]);
  const root = new Element();
  const document = Object.assign(new Element(), { documentElement: root, activeElement: null });
  const window = Object.assign(new Element(), { innerWidth: width, innerHeight: height });
  let cardsChanged: (() => void) | undefined;
  let tick: (() => void) | undefined;
  Object.assign(runtime, {
    document,
    window,
    requestAnimationFrame: (run: () => void) => run(),
    setInterval: (run: () => void) => ((tick = run), 1),
    MutationObserver: class {
      constructor(callback: () => void) {
        cardsChanged = callback;
      }
      observe() {}
    },
  });

  const parts = {
    stage: new Element(),
    conversation: new Element(),
    orb: new Element(),
    name: new Element(),
    meter: new Element(),
    time: new Element(),
    cost: new Element(),
    costNote: new Element(),
    announcer: new Element(),
  };
  const question = new Element();
  const approval = new Element();
  question.hidden = approval.hidden = true;
  const composer = new Element();
  parts.conversation.contained = [composer];
  const modes: [string, boolean | undefined][] = [];
  const attention: unknown[] = [];
  const fields: unknown[] = [];
  const meterClosures: boolean[] = [];
  let time = 0;
  const shell = mountCallShell({
    ...(parts as unknown as Record<keyof typeof parts, HTMLElement>),
    onMeterClose: () => meterClosures.push(parts.meter.hidden),
    attention: [
      { element: approval as unknown as HTMLElement, kind: "review" },
      { element: question as unknown as HTMLElement, kind: "question" },
    ],
    drawer: {
      setMode: (mode, startCall) => modes.push([mode, startCall]),
      setAttention: (next) => attention.push(next),
    },
    onFieldChange: (field) => fields.push(field),
    now: () => time,
  });
  unmount = () => shell.setPhase("idle");
  return {
    ...parts,
    root,
    meterClosures,
    document,
    question,
    approval,
    composer,
    modes,
    attention,
    fields,
    shell,
    cardsChanged: () => cardsChanged?.(),
    advance(milliseconds: number) {
      time += milliseconds;
      tick?.();
    },
    resize(nextWidth: number, nextHeight: number) {
      window.innerWidth = nextWidth;
      window.innerHeight = nextHeight;
      window.dispatch("resize");
    },
  };
}

test("a phone keeps the field between calls and only a live call shows the meter", () => {
  const { shell, root, meter, time, modes, fields } = mountFixture();
  expect(root.dataset.callLayout).toBeUndefined();
  shell.setEnrolled(true);
  expect(root.dataset).toMatchObject({ shell: "phone", callLayout: "phone" });
  expect(root.dataset.call).toBeUndefined();
  expect(fields.at(-1)).toBe("dark");
  modes.length = 0;

  shell.setPhase("permission");
  expect(root.dataset.call).toBeUndefined();
  expect(modes).toEqual([]);

  shell.setPhase("connecting");
  expect(root.dataset).toMatchObject({ call: "connecting", callLayout: "phone" });
  expect(modes.at(-1)).toEqual(["sheet", true]);
  expect(meter.hidden).toBe(true);

  shell.setPhase("active");
  expect(modes.at(-1)).toEqual(["sheet", false]);
  expect(meter.hidden).toBe(false);
  expect(time.textContent).toBe("00:00");

  shell.setPhase("ending");
  expect(root.dataset.call).toBe("ending");
  shell.setPhase("idle");
  expect(root.dataset.call).toBeUndefined();
  expect(root.dataset.callLayout).toBe("phone");
  expect(modes.at(-1)).toEqual(["sheet", false]);
  expect(meter.hidden).toBe(true);
  expect(fields.at(-1)).toBe("dark");
});

test("the clock runs through the call and starts again with the next one", () => {
  const { shell, time, advance } = mountFixture();
  shell.setPhase("active");
  advance(65_000);
  expect(time.textContent).toBe("01:05");
  shell.setPhase("active");
  advance(1_000);
  expect(time.textContent).toBe("01:06");
  shell.setPhase("ending");
  shell.setPhase("idle");
  shell.setPhase("connecting");
  shell.setPhase("active");
  expect(time.textContent).toBe("00:00");
});

test("a call that was up before the app opened shows its whole time", () => {
  const { shell, time, advance } = mountFixture();
  shell.setPhase("connecting");
  shell.startedAgo(125_000);
  shell.setPhase("active");
  expect(time.textContent).toBe("02:05");
  advance(1_000);
  expect(time.textContent).toBe("02:06");

  shell.setPhase("ending");
  shell.setPhase("idle");
  shell.setPhase("active");
  expect(time.textContent).toBe("00:00");
});

test("only an open phone conversation marks the stage compact", () => {
  const { shell, stage, fields, resize } = mountFixture();
  shell.drawerOpened(true);
  expect(stage.dataset.haloLayout).toBeUndefined();

  shell.setPhase("active");
  expect(stage.dataset.haloLayout).toBe("compact");
  expect(shell.compact).toBe(true);
  expect(fields.at(-1)).toBe("compact");
  shell.drawerOpened(false);
  expect(stage.dataset.haloLayout).toBeUndefined();
  expect(fields.at(-1)).toBe("dark");

  shell.drawerOpened(true);
  resize(1194, 834);
  expect(stage.dataset.haloLayout).toBeUndefined();
  expect(fields.at(-1)).toBeUndefined();
});

test("the persona marks the root and the stage, and leaves when it is unknown", () => {
  const { shell, root, stage, name } = mountFixture();
  shell.setPersona({ id: "kate-public", name: "Kate" });
  expect([root.dataset.persona, stage.dataset.persona]).toEqual(["kate-public", "kate-public"]);
  expect(name.textContent).toBe("Kate");
  shell.setPersona({ name: "Kate" });
  expect([root.dataset.persona, stage.dataset.persona]).toEqual([undefined, undefined]);
});

test("a paired tablet keeps the conversation beside the call field before and after a call", () => {
  const { shell, root, modes, meter, resize } = mountFixture(1158, 756);
  resize(1194, 834);
  expect(root.dataset.callLayout).toBeUndefined();
  shell.setEnrolled(true);
  expect(root.dataset.callLayout).toBe("wide");
  expect(root.dataset.call).toBeUndefined();
  expect(modes.at(-1)).toEqual(["split", false]);
  expect(meter.hidden).toBe(true);

  shell.setPhase("active");
  expect(root.dataset.call).toBe("active");
  expect(meter.hidden).toBe(false);
  shell.setPhase("ending");
  shell.setPhase("idle");
  expect(root.dataset.call).toBeUndefined();
  expect(root.dataset.callLayout).toBe("wide");
  expect(modes.at(-1)).toEqual(["split", false]);
  expect(meter.hidden).toBe(true);

  resize(834, 1194);
  expect(root.dataset.callLayout).toBe("stacked");
  expect(root.dataset.shell).toBe("wide");
  resize(393, 852);
  expect(root.dataset).toMatchObject({ shell: "phone", callLayout: "phone" });
  expect(modes.at(-1)).toEqual(["sheet", false]);
  resize(1158, 756);
  expect(root.dataset.callLayout).toBe("wide");
  shell.setEnrolled(false);
  expect(root.dataset.callLayout).toBeUndefined();
  expect(modes.at(-1)).toEqual(["sheet", false]);
});

test("the keyboard cannot swap a tablet layout while someone types", () => {
  const { shell, root, document, composer, resize } = mountFixture(834, 1194);
  shell.setPhase("active");
  expect(root.dataset.callLayout).toBe("stacked");

  Object.assign(document, { activeElement: composer });
  resize(834, 800);
  expect(root.dataset.callLayout).toBe("stacked");
  resize(834, 850);
  expect(root.dataset.callLayout).toBe("stacked");

  resize(1194, 500);
  expect(root.dataset.callLayout).toBe("wide");
  Object.assign(document, { activeElement: null });
  resize(834, 850);
  expect(root.dataset.callLayout).toBe("wide");
});

test("the meter shows this call's cost and forgets it afterwards", () => {
  const { shell, document, meter, meterClosures, cost, costNote } = mountFixture();
  const update = (value: unknown) =>
    document.dispatch("overseer-usage-updated", { detail: { rollup: value } });
  shell.trackCost(call);
  shell.setPhase("active");
  expect(cost.hidden).toBe(true);

  update(rollup({ voiceSessionId: "another-session", totalCostUsd: 99 }));
  expect(cost.hidden).toBe(true);
  update(rollup({ logicalCallId: "call-0", totalCostUsd: 9 }));
  expect(cost.hidden).toBe(true);
  update(rollup({ costBasis: { reported: 0, estimated: 1, missing: 0 } }));
  expect([cost.hidden, cost.textContent, costNote.textContent]).toEqual([
    false,
    "~$0.18",
    "Estimated cost so far $0.18",
  ]);

  shell.setPhase("ending");
  expect([meter.hidden, cost.hidden, cost.textContent]).toEqual([false, false, "~$0.18"]);
  expect(meterClosures).toEqual([]);
  shell.setPhase("idle");
  expect(meterClosures).toEqual([true]);
  expect([cost.hidden, cost.textContent, costNote.textContent]).toEqual([true, "", ""]);
});

test("closing usage returns focus to the meter only when the meter opened it", () => {
  const { shell, document, meter } = mountFixture();
  shell.setPhase("active");
  document.dispatch("overseer-panel-change", { detail: undefined });
  expect(document.activeElement).toBeNull();

  meter.dispatch("click");
  document.dispatch("overseer-panel-change", { detail: "usage" });
  expect(document.activeElement).toBeNull();
  document.dispatch("overseer-panel-change", { detail: undefined });
  expect(document.activeElement as unknown).toBe(meter);
});

test("the most urgent waiting card reaches the grip and is announced", () => {
  const { shell, question, approval, attention, announcer, cardsChanged } = mountFixture();
  shell.setPhase("active");
  question.hidden = false;
  cardsChanged();
  expect(attention.at(-1)).toBe("question");
  expect(announcer.textContent).toBe("Question waiting.");

  approval.hidden = false;
  cardsChanged();
  expect(attention.at(-1)).toBe("review");
  expect(announcer.textContent).toBe("Request to review.");

  question.hidden = approval.hidden = true;
  cardsChanged();
  expect(attention.at(-1)).toBeUndefined();
  expect(announcer.textContent).toBe("");
});
