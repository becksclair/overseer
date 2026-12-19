import { afterAll, describe, expect, mock, test } from "bun:test";
import type {
  ActivePhoneCallSnapshot,
  PhoneLineHangupResponse,
  PhoneLineWhisperResponse,
} from "@overseer/protocol";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { PhoneCallPanelApi, PhoneCallPanelProps } from "./phone-call-panel.tsx";

/**
 * `mountPhoneCallPanel` creates a real react-dom root on the spot, and this package runs without a
 * DOM (the other UI tests render with `react-dom/server`). Recording the root keeps the imperative
 * helper's contract testable: every `render()` call and `unmount()` is observable.
 */
type RecordedRoot = {
  nodes: React.ReactElement[];
  unmounted: boolean;
  render(node: React.ReactElement): void;
  unmount(): void;
};

let recordedRoots: RecordedRoot[] = [];

const lastRoot = () => {
  const root = recordedRoots.at(-1);
  if (!root) throw new Error("mountPhoneCallPanel did not create a root");
  return root;
};

type PanelElement = React.ReactElement<Record<string, any>>;

const lastPanelElement = (): PanelElement => {
  const element = lastRoot().nodes.at(-1) as PanelElement | undefined;
  if (!element) throw new Error("the mounted panel never rendered");
  return element;
};

mock.module("react-dom/client", () => ({
  createRoot() {
    const root: RecordedRoot = {
      nodes: [],
      unmounted: false,
      render(node) {
        root.nodes.push(node);
      },
      unmount() {
        root.unmounted = true;
      },
    };
    recordedRoots.push(root);
    return root;
  },
}));

// Imported after the mock is registered so `mountPhoneCallPanel` picks up the fake root.
const {
  PhoneCallPanel,
  describePhoneCallStatus,
  describePhoneLineAudioTransport,
  describeVocalisHealth,
  mountPhoneCallPanel,
} = await import("./phone-call-panel.tsx");

afterAll(() => {
  mock.restore();
});

const idleCall: ActivePhoneCallSnapshot = {
  active: false,
  sessionId: null,
  phase: "idle",
  callerNumber: null,
  callDirection: null,
  personaId: null,
  personaDisplayName: null,
  authState: null,
  startedAt: null,
  transcript: [],
  vocalis: { status: "disconnected" },
  recordCalls: false,
};

const liveCall = (overrides: Partial<ActivePhoneCallSnapshot> = {}): ActivePhoneCallSnapshot => ({
  ...idleCall,
  active: true,
  sessionId: "session-phone-1",
  phase: "active",
  callerNumber: "+34 600 111 222",
  callDirection: "inbound",
  personaId: "marta",
  personaDisplayName: "Marta Serrano",
  authState: "external_public",
  startedAt: "2026-12-18T09:00:00.000Z",
  transcript: [
    {
      id: "turn-1",
      role: "caller",
      text: "Hola, llamo por la reserva.",
      createdAt: "2026-12-18T09:00:02.000Z",
      sequence: 1,
    },
    {
      id: "turn-2",
      role: "assistant",
      text: "Buenas tardes, ¿en qué puedo ayudarle?",
      createdAt: "2026-12-18T09:00:04.000Z",
      sequence: 2,
    },
    {
      id: "turn-3",
      role: "whisper",
      text: "Offer the late checkout.",
      createdAt: "2026-12-18T09:00:06.000Z",
      sequence: 3,
    },
  ],
  vocalis: { status: "connected" },
  ...overrides,
});

const okWhisper = async (): Promise<PhoneLineWhisperResponse> => ({ ok: true, delivered: true });
const okHangup = async (): Promise<PhoneLineHangupResponse> => ({ ok: true, ended: true });

const renderPanel = (
  snapshot: ActivePhoneCallSnapshot | null,
  overrides: Partial<PhoneCallPanelProps> = {},
) =>
  renderToStaticMarkup(
    <PhoneCallPanel snapshot={snapshot} onWhisper={okWhisper} onHangup={okHangup} {...overrides} />,
  );

describe("describePhoneCallStatus", () => {
  test("labels idle, ringing, dialing and ending phases", () => {
    expect(describePhoneCallStatus(idleCall)).toEqual({ label: "Idle", tone: "idle" });
    expect(describePhoneCallStatus(liveCall({ phase: "ringing" }))).toEqual({
      label: "Ringing",
      tone: "ringing",
    });
    expect(describePhoneCallStatus(liveCall({ phase: "dialing" }))).toEqual({
      label: "Dialing",
      tone: "ringing",
    });
    expect(describePhoneCallStatus(liveCall({ phase: "ending" }))).toEqual({
      label: "Ending call…",
      tone: "ending",
    });
  });

  test("treats an inactive snapshot as idle whatever its phase says", () => {
    expect(describePhoneCallStatus({ ...liveCall({ phase: "active" }), active: false })).toEqual({
      label: "Idle",
      tone: "idle",
    });
  });

  test("labels active calls by the owner auth state", () => {
    expect(describePhoneCallStatus(liveCall({ authState: "external_public" }))).toEqual({
      label: "Live Call",
      tone: "live",
    });
    expect(describePhoneCallStatus(liveCall({ authState: "owner_locked" }))).toEqual({
      label: "Owner Verification Locked",
      tone: "locked",
    });
    expect(describePhoneCallStatus(liveCall({ authState: "owner_unlocked" }))).toEqual({
      label: "Owner Unlocked",
      tone: "unlocked",
    });
    expect(describePhoneCallStatus(liveCall({ authState: null }))).toEqual({
      label: "Live Call",
      tone: "live",
    });
  });
});

describe("describeVocalisHealth", () => {
  test("reports a connected bridge, including the fast cached-IP path", () => {
    expect(describeVocalisHealth({ status: "connected" })).toEqual({
      label: "Vocalis connected",
      healthy: true,
    });
    expect(describeVocalisHealth({ status: "connected", usingCachedIp: true })).toEqual({
      label: "Vocalis connected · fast IP",
      healthy: true,
    });
    expect(describeVocalisHealth({ status: "connected", usingCachedIp: false })).toEqual({
      label: "Vocalis connected",
      healthy: true,
    });
  });

  test("reports every degraded bridge state as unhealthy", () => {
    expect(describeVocalisHealth({ status: "connecting" })).toEqual({
      label: "Vocalis connecting…",
      healthy: false,
    });
    expect(describeVocalisHealth({ status: "reconnecting" })).toEqual({
      label: "Vocalis reconnecting…",
      healthy: false,
    });
    expect(describeVocalisHealth({ status: "error" })).toEqual({
      label: "Vocalis error",
      healthy: false,
    });
    expect(describeVocalisHealth({ status: "disconnected" })).toEqual({
      label: "Vocalis offline",
      healthy: false,
    });
  });

  test("prefers active native audio labels over Vocalis offline", () => {
    expect(
      describePhoneLineAudioTransport(
        liveCall({
          vocalis: { status: "disconnected" },
          nativeAudio: {
            mode: "shizuku",
            available: true,
            active: true,
            txStrategy: "usage_media_incall_music",
          },
        }),
      ),
    ).toEqual({
      label: "Native audio (Shizuku)",
      healthy: true,
    });

    expect(
      describePhoneLineAudioTransport(
        liveCall({
          vocalis: { status: "disconnected" },
          nativeAudio: {
            mode: "priv_app",
            available: true,
            active: true,
            txStrategy: "usage_call_assistant",
          },
        }),
      ),
    ).toEqual({
      label: "Native audio (Root)",
      healthy: true,
    });

    const shizukuHtml = renderPanel(
      liveCall({
        vocalis: { status: "disconnected" },
        nativeAudio: {
          mode: "shizuku",
          available: true,
          active: true,
          txStrategy: "usage_media_incall_music",
        },
      }),
    );
    expect(shizukuHtml).toContain("Native audio (Shizuku)");
    expect(shizukuHtml).toContain('data-healthy="true"');
    expect(shizukuHtml).not.toContain("Vocalis offline");

    const rootHtml = renderPanel(
      liveCall({
        vocalis: { status: "disconnected" },
        nativeAudio: {
          mode: "priv_app",
          available: true,
          active: true,
        },
      }),
    );
    expect(rootHtml).toContain("Native audio (Root)");
    expect(rootHtml).toContain('data-healthy="true"');
  });
});

const renderVocalisPill = (status: ActivePhoneCallSnapshot["vocalis"]) =>
  renderPanel(liveCall({ vocalis: status }));

describe("PhoneCallPanel rendering", () => {
  test("renders nothing without a snapshot or for an idle call", () => {
    expect(renderPanel(null)).toBe("");
    expect(renderPanel(idleCall)).toBe("");
  });

  test("can stay visible while idle for hosts that always show the monitor", () => {
    const html = renderPanel(idleCall, { showWhenIdle: true });
    expect(html).toContain('class="phone-call-panel"');
    expect(html).toContain("Idle");
    expect(html).toContain("Unknown caller");
    expect(html).toContain("Vocalis offline");
    expect(html).toContain("Waiting for call audio transcript…");
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*>.*?Hang up/s);
    expect(html).toMatch(/<input[^>]*disabled=""/);
  });

  test("renders caller, direction, persona and the live status badge", () => {
    const html = renderPanel(liveCall());
    expect(html).toContain('role="region"');
    expect(html).toContain('aria-label="Live phone call monitor"');
    expect(html).toContain('data-phase="active"');
    expect(html).toContain('data-tone="live"');
    expect(html).toContain('data-auth-state="external_public"');
    expect(html).toContain("+34 600 111 222");
    expect(html).toContain(">Inbound</span>");
    expect(html).toContain("Persona");
    expect(html).toContain("Marta Serrano");
    expect(html).toContain("Live Call");
    expect(html).toContain("Vocalis connected");
    expect(html).toContain('data-healthy="true"');
  });

  test("renders the owner verification badge tones", () => {
    expect(renderPanel(liveCall({ authState: "owner_locked" }))).toContain(
      "Owner Verification Locked",
    );
    expect(renderPanel(liveCall({ authState: "owner_locked" }))).toContain('data-tone="locked"');
    expect(renderPanel(liveCall({ authState: "owner_unlocked" }))).toContain("Owner Unlocked");
    expect(renderPanel(liveCall({ authState: "owner_unlocked" }))).toContain(
      'data-tone="unlocked"',
    );
  });

  test("renders an outbound call and any persona display name", () => {
    const html = renderPanel(
      liveCall({
        callDirection: "outbound",
        personaDisplayName: "Kate Vance",
        callerNumber: "+44 7700 900123",
      }),
    );
    expect(html).toContain("+44 7700 900123");
    expect(html).toContain(">Outbound</span>");
    expect(html).toContain("Kate Vance");
    expect(html).toContain("Whisper silently to Kate Vance…");
    expect(html).not.toContain("Marta Serrano");
  });

  test("falls back to the default persona and unknown caller labels", () => {
    const html = renderPanel(
      liveCall({ personaDisplayName: null, callerNumber: "   ", callDirection: null }),
    );
    expect(html).toContain("Marta Serrano");
    expect(html).toContain("Unknown caller");
    expect(html).not.toContain('class="phone-call-panel__pill"');
  });

  test("renders the scrolling transcript with each speaker labelled", () => {
    const html = renderPanel(liveCall());
    expect(html).toContain('role="log"');
    expect(html).toContain('aria-live="polite"');
    expect(html).toContain('aria-label="Live phone call transcript"');
    expect(html).toContain('data-role="caller"');
    expect(html).toContain(">Caller</span>");
    expect(html).toContain("Hola, llamo por la reserva.");
    expect(html).toContain('data-role="assistant"');
    expect(html).toContain("Buenas tardes, ¿en qué puedo ayudarle?");
    expect(html).toContain('data-role="whisper"');
    expect(html).toContain(">Whisper</span>");
    expect(html).toContain("Offer the late checkout.");
    expect(html).not.toContain("Waiting for call audio transcript…");
  });

  test("labels system turns and escapes transcript text", () => {
    const html = renderPanel(
      liveCall({
        transcript: [
          {
            id: "turn-9",
            role: "system",
            text: 'Bridge <b>reset</b> & "retrying"',
            createdAt: "2026-12-18T09:00:09.000Z",
          },
        ],
      }),
    );
    expect(html).toContain(">System</span>");
    expect(html).toContain("Bridge &lt;b&gt;reset&lt;/b&gt; &amp; &quot;retrying&quot;");
    expect(html).not.toContain("<b>reset</b>");
  });

  test("renders every Vocalis health pill state", () => {
    expect(renderVocalisPill({ status: "connected", usingCachedIp: true })).toContain(
      "Vocalis connected · fast IP",
    );
    expect(renderVocalisPill({ status: "connecting" })).toContain("Vocalis connecting…");
    expect(renderVocalisPill({ status: "connecting" })).toContain('data-healthy="false"');
    expect(renderVocalisPill({ status: "reconnecting" })).toContain("Vocalis reconnecting…");
    expect(renderVocalisPill({ status: "error" })).toContain("Vocalis error");
    expect(renderVocalisPill({ status: "disconnected" })).toContain("Vocalis offline");
  });

  test("disables every control once the call is ending", () => {
    const html = renderPanel(liveCall({ phase: "ending" }));
    expect(html).toContain("Ending call…");
    expect(html).toContain('data-tone="ending"');
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*>.*?Hang up/s);
    expect(html).toMatch(/<input[^>]*disabled=""/);
    expect(html).toMatch(/<button[^>]*disabled=""/);
  });

  test("disables the whisper submit button until an instruction is typed", () => {
    const html = renderPanel(liveCall());
    expect(html).toContain("Whisper silently to Marta Serrano…");
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*>.*?Whisper</s);
    expect(html).toContain("Silent guidance — never spoken verbatim · No call audio recorded");
    expect(html).not.toContain('class="phone-call-panel__feedback"');
  });
});

/**
 * `react-dom/server` never runs event handlers and this package has no DOM, so the interaction
 * tests drive the real component through the hooks it uses. Every assertion still reads the
 * component's own state and handlers; only the rendering host is stubbed.
 */
const isElement = (node: unknown): node is PanelElement =>
  typeof node === "object" && node !== null && "type" in node && "props" in node;

function* elementTree(node: unknown): Generator<PanelElement> {
  if (Array.isArray(node)) {
    for (const child of node) yield* elementTree(child);
    return;
  }
  if (!isElement(node)) return;
  yield node;
  yield* elementTree(node.props.children);
}

const findElement = (node: unknown, className: string): PanelElement => {
  for (const element of elementTree(node)) {
    const value = element.props.className;
    if (typeof value === "string" && value.split(/\s+/).includes(className)) return element;
  }
  throw new Error(`No element with class ${className}`);
};

const reactInternals = (React as unknown as Record<string, { H: unknown }>)[
  // React 19 keeps the active hook dispatcher here and exposes no public test renderer to borrow.
  "__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE"
]!;

function createPanelHarness(initialProps: PhoneCallPanelProps) {
  let props = initialProps;
  const cells: unknown[] = [];
  let cursor = 0;
  let tree: React.ReactElement | null = null;

  const dispatcher = {
    useState<T>(initial: T | (() => T)): [T, (next: T | ((previous: T) => T)) => void] {
      const slot = cursor++;
      if (!(slot in cells)) {
        cells[slot] = typeof initial === "function" ? (initial as () => T)() : initial;
      }
      const set = (next: T | ((previous: T) => T)) => {
        cells[slot] =
          typeof next === "function" ? (next as (previous: T) => T)(cells[slot] as T) : next;
      };
      return [cells[slot] as T, set];
    },
    useRef<T>(initial: T) {
      const slot = cursor++;
      if (!(slot in cells)) cells[slot] = { current: initial };
      return cells[slot] as { current: T };
    },
    useId() {
      return "phone-call-panel-whisper-input";
    },
    useEffect() {
      // The panel's only effect scrolls the transcript node; there is no DOM node to scroll here.
    },
  };

  const render = () => {
    cursor = 0;
    const previous = reactInternals.H;
    reactInternals.H = dispatcher;
    try {
      tree = PhoneCallPanel(props) as React.ReactElement | null;
    } finally {
      reactInternals.H = previous;
    }
  };

  render();

  const harness = {
    markup: () => (tree ? renderToStaticMarkup(tree) : ""),
    element: (className: string) => findElement(tree, className),
    setProps(next: PhoneCallPanelProps) {
      props = next;
      render();
    },
    type(text: string) {
      harness
        .element("phone-call-panel__whisper-input")
        .props.onChange({ target: { value: text } });
      render();
    },
    pressWhisper() {
      harness.element("phone-call-panel__whisper-form").props.onSubmit({ preventDefault() {} });
      render();
    },
    pressHangup() {
      harness.element("phone-call-panel__hangup").props.onClick();
      render();
    },
    settle: () => new Promise<void>((resolve) => setTimeout(resolve, 0)),
    render,
  };

  return harness;
}

describe("PhoneCallPanel whisper steering", () => {
  test("sends the trimmed instruction, clears the input and confirms", async () => {
    const whispers: string[] = [];
    const panel = createPanelHarness({
      snapshot: liveCall(),
      onWhisper: async (instruction) => {
        whispers.push(instruction);
        return { ok: true, delivered: true };
      },
      onHangup: okHangup,
    });

    panel.type("   Ask about the deposit  ");
    expect(panel.element("phone-call-panel__whisper-send").props.disabled).toBe(false);

    panel.pressWhisper();
    expect(panel.markup()).toContain("Sending…");

    await panel.settle();
    panel.render();

    expect(whispers).toEqual(["Ask about the deposit"]);
    expect(panel.element("phone-call-panel__whisper-input").props.value).toBe("");
    expect(panel.element("phone-call-panel__whisper-send").props.disabled).toBe(true);
    expect(panel.markup()).toContain("Silent whisper sent.");
    expect(panel.markup()).toContain('role="status"');
    expect(panel.markup()).toContain('data-error="false"');
  });

  test("keeps the instruction and alerts when the whisper is refused", async () => {
    const panel = createPanelHarness({
      snapshot: liveCall({ vocalis: { status: "reconnecting" } }),
      onWhisper: async () => ({ ok: false, reason: "Vocalis is reconnecting." }),
      onHangup: okHangup,
    });

    panel.type("Mention the parking garage");
    panel.pressWhisper();
    await panel.settle();
    panel.render();

    expect(panel.element("phone-call-panel__whisper-input").props.value).toBe(
      "Mention the parking garage",
    );
    expect(panel.markup()).toContain("Vocalis is reconnecting.");
    expect(panel.markup()).toContain('role="alert"');
    expect(panel.markup()).toContain('data-error="true"');
  });

  test("falls back to a generic message when a refused whisper has no reason", async () => {
    const panel = createPanelHarness({
      snapshot: liveCall(),
      onWhisper: async () => ({ ok: false }),
      onHangup: okHangup,
    });

    panel.type("Say hello");
    panel.pressWhisper();
    await panel.settle();
    panel.render();

    expect(panel.markup()).toContain("Could not send whisper.");
    expect(panel.markup()).toContain('role="alert"');
  });

  test("surfaces a thrown whisper error instead of crashing the panel", async () => {
    const panel = createPanelHarness({
      snapshot: liveCall(),
      onWhisper: async () => {
        throw new Error("Vocalis socket closed");
      },
      onHangup: okHangup,
    });

    panel.type("Say hello");
    panel.pressWhisper();
    await panel.settle();
    panel.render();

    expect(panel.markup()).toContain("Vocalis socket closed");
    expect(panel.markup()).toContain('role="alert"');
  });

  test("ignores blank instructions and keeps the submit button disabled", async () => {
    const whisper = mock(okWhisper);
    const panel = createPanelHarness({
      snapshot: liveCall(),
      onWhisper: whisper,
      onHangup: okHangup,
    });

    panel.type("   ");
    expect(panel.element("phone-call-panel__whisper-send").props.disabled).toBe(true);

    panel.pressWhisper();
    await panel.settle();
    panel.render();

    expect(whisper).not.toHaveBeenCalled();
    expect(panel.markup()).not.toContain("Silent whisper sent.");
  });

  test("clears stale feedback when a new whisper starts", async () => {
    const results: PhoneLineWhisperResponse[] = [
      { ok: false, reason: "Bridge is busy." },
      { ok: true },
    ];
    const panel = createPanelHarness({
      snapshot: liveCall(),
      onWhisper: async () => results.shift() ?? { ok: true },
      onHangup: okHangup,
    });

    panel.type("First attempt");
    panel.pressWhisper();
    await panel.settle();
    panel.render();
    expect(panel.markup()).toContain("Bridge is busy.");

    panel.type("Second attempt");
    panel.pressWhisper();
    expect(panel.markup()).not.toContain("Bridge is busy.");

    await panel.settle();
    panel.render();
    expect(panel.markup()).toContain("Silent whisper sent.");
  });
});

describe("PhoneCallPanel one-tap hang up", () => {
  test("calls onHangup immediately and reports the call ended", async () => {
    const hangup = mock(okHangup);
    const panel = createPanelHarness({
      snapshot: liveCall(),
      onWhisper: okWhisper,
      onHangup: hangup,
    });

    panel.pressHangup();
    expect(hangup).toHaveBeenCalledTimes(1);
    expect(panel.markup()).toContain("Ending…");

    await panel.settle();
    panel.render();

    expect(panel.markup()).toContain("Call ended.");
    expect(panel.markup()).toContain('role="status"');
    expect(panel.element("phone-call-panel__hangup").props.disabled).toBe(false);
  });

  test("alerts with the refusal reason when the hang up does not take", async () => {
    const panel = createPanelHarness({
      snapshot: liveCall(),
      onWhisper: okWhisper,
      onHangup: async () => ({ ok: false, reason: "The line is already clear." }),
    });

    panel.pressHangup();
    await panel.settle();
    panel.render();

    expect(panel.markup()).toContain("The line is already clear.");
    expect(panel.markup()).toContain('role="alert"');
    expect(panel.markup()).toContain('data-error="true"');
  });

  test("surfaces a thrown hang up error", async () => {
    const panel = createPanelHarness({
      snapshot: liveCall(),
      onWhisper: okWhisper,
      onHangup: async () => {
        throw new Error("Control socket closed");
      },
    });

    panel.pressHangup();
    await panel.settle();
    panel.render();

    expect(panel.markup()).toContain("Control socket closed");
    expect(panel.markup()).toContain('role="alert"');
  });

  test("does not hang up twice while the first request is in flight", async () => {
    const hangup = mock(okHangup);
    const panel = createPanelHarness({
      snapshot: liveCall(),
      onWhisper: okWhisper,
      onHangup: hangup,
    });

    panel.pressHangup();
    panel.pressHangup();
    await panel.settle();
    panel.render();

    expect(hangup).toHaveBeenCalledTimes(1);
  });

  test("renders Take Over alongside Hang up only when native audio is active and invokes onTakeOver", async () => {
    const takeOver = mock(async () => ({ ok: true, takenOver: true }));

    // Non-native call hides Take Over.
    const vocalisHtml = renderPanel(liveCall({ nativeAudio: null }), { onTakeOver: takeOver });
    expect(vocalisHtml).not.toContain("Take Over");

    // Active native call shows Take Over alongside Hang up.
    const panel = createPanelHarness({
      snapshot: liveCall({
        nativeAudio: {
          mode: "shizuku",
          available: true,
          active: true,
          txStrategy: "usage_media_incall_music",
        },
      }),
      onWhisper: okWhisper,
      onHangup: okHangup,
      onTakeOver: takeOver,
    });
    expect(panel.markup()).toContain("Take Over");
    expect(panel.markup()).toContain("Hang up");

    panel.element("phone-call-panel__take-over").props.onClick();
    panel.render();
    expect(takeOver).toHaveBeenCalledTimes(1);
    expect(panel.markup()).toContain("Handing off…");

    await panel.settle();
    panel.render();
    expect(panel.markup()).toContain("Call handed off to your phone.");
    expect(panel.markup()).toContain('role="status"');
  });
});

const createMountApi = (initial: ActivePhoneCallSnapshot) => {
  let current = initial;
  let failNextGet = false;
  const getActiveCall = mock(async () => {
    if (failNextGet) {
      failNextGet = false;
      throw new Error("control socket closed");
    }
    return current;
  });
  const whisper = mock(
    async (_input: { instruction: string; sessionId?: string }) =>
      ({ ok: true, delivered: true }) satisfies PhoneLineWhisperResponse,
  );
  const hangup = mock(
    async (_input?: { reason?: string; sessionId?: string }) =>
      ({ ok: true, ended: true }) satisfies PhoneLineHangupResponse,
  );
  const api: PhoneCallPanelApi = { getActiveCall, whisper, hangup };
  return {
    api,
    getActiveCall,
    whisper,
    hangup,
    set(next: ActivePhoneCallSnapshot) {
      current = next;
    },
    failNextGetCall() {
      failNextGet = true;
    },
  };
};

const flushTicks = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

describe("mountPhoneCallPanel", () => {
  test("renders the published snapshot and follows setSnapshot", () => {
    recordedRoots = [];
    const harness = createMountApi(idleCall);
    const controller = mountPhoneCallPanel({} as HTMLElement, harness.api);
    const root = lastRoot();

    expect(root.nodes).toHaveLength(1);
    expect(renderToStaticMarkup(root.nodes[0]!)).toBe("");

    controller.setSnapshot(liveCall({ callerNumber: "+34 600 999 000" }));
    expect(renderToStaticMarkup(lastPanelElement())).toContain("+34 600 999 000");
    expect(renderToStaticMarkup(lastPanelElement())).toContain("Marta Serrano");

    controller.setSnapshot(null);
    expect(renderToStaticMarkup(lastPanelElement())).toBe("");

    controller.close();
  });

  test("refresh() polls the active call and keeps the last good snapshot on failure", async () => {
    recordedRoots = [];
    const harness = createMountApi(idleCall);
    const controller = mountPhoneCallPanel({} as HTMLElement, harness.api);
    const root = lastRoot();

    await controller.refresh();
    expect(harness.getActiveCall).toHaveBeenCalledTimes(1);
    expect(renderToStaticMarkup(lastPanelElement())).toBe("");

    harness.set(liveCall());
    await controller.refresh();
    expect(renderToStaticMarkup(lastPanelElement())).toContain("+34 600 111 222");

    harness.failNextGetCall();
    await controller.refresh();
    expect(renderToStaticMarkup(lastPanelElement())).toContain("+34 600 111 222");
    expect(root.nodes).toHaveLength(3);

    controller.close();
  });

  test("routes whispers through the api with the session id and refreshes on success", async () => {
    recordedRoots = [];
    const harness = createMountApi(idleCall);
    const controller = mountPhoneCallPanel({} as HTMLElement, harness.api);

    // Before a snapshot arrives there is no session to target.
    const beforeCall = await lastPanelElement().props.onWhisper("Pre-call note");
    expect(beforeCall).toEqual({ ok: true, delivered: true });
    expect(harness.whisper).toHaveBeenCalledWith({ instruction: "Pre-call note" });

    harness.set(liveCall());
    await controller.refresh();
    const pollsBeforeWhisper = harness.getActiveCall.mock.calls.length;

    const result = await lastPanelElement().props.onWhisper("Ask about the late checkout");
    expect(result).toEqual({ ok: true, delivered: true });
    expect(harness.whisper).toHaveBeenLastCalledWith({
      instruction: "Ask about the late checkout",
      sessionId: "session-phone-1",
    });

    await flushTicks();
    expect(harness.getActiveCall.mock.calls.length).toBe(pollsBeforeWhisper + 1);

    controller.close();
  });

  test("routes hang up through the api with the session id and refreshes", async () => {
    recordedRoots = [];
    const harness = createMountApi(idleCall);
    const controller = mountPhoneCallPanel({} as HTMLElement, harness.api);

    harness.set(liveCall());
    await controller.refresh();
    const refreshCount = harness.getActiveCall.mock.calls.length;

    const result = await lastPanelElement().props.onHangup();
    expect(result).toEqual({ ok: true, ended: true });
    expect(harness.hangup).toHaveBeenCalledWith({ sessionId: "session-phone-1" });

    await flushTicks();
    expect(harness.getActiveCall.mock.calls.length).toBeGreaterThan(refreshCount);

    controller.close();
  });

  test("close() unmounts once and ignores later updates", async () => {
    recordedRoots = [];
    const harness = createMountApi(idleCall);
    const controller = mountPhoneCallPanel({} as HTMLElement, harness.api);
    const root = lastRoot();

    controller.close();
    expect(root.unmounted).toBe(true);

    const rendersAfterClose = root.nodes.length;
    controller.setSnapshot(liveCall());
    await controller.refresh();
    controller.close();

    expect(root.nodes).toHaveLength(rendersAfterClose);
    expect(harness.getActiveCall).not.toHaveBeenCalled();
    expect(recordedRoots).toHaveLength(1);
  });
});

const readPanelCss = () => Bun.file(new URL("./phone-call-panel.css", import.meta.url)).text();
const readThemeCss = () => Bun.file(new URL("./theme.css", import.meta.url)).text();

describe("phone-call-panel.css theme and accessibility checks", () => {
  test("uses shared --t3 theme tokens and no hardcoded light or dark colors", async () => {
    const css = await readPanelCss();
    const theme = await readThemeCss();

    expect(css).toContain(".phone-call-panel {");
    expect(css).toContain("color-scheme: light dark");
    expect(css).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
    expect(css).not.toMatch(/\brgba?\(/);
    expect(css).not.toMatch(/\bhsla?\(/);

    const themeTokens = new Set(theme.match(/--t3-[a-z0-9-]+/g) ?? []);
    const usedTokens = css.match(/--t3-[a-z0-9-]+/g) ?? [];
    expect(usedTokens.length).toBeGreaterThan(10);
    for (const token of usedTokens) {
      expect(themeTokens.has(token), `${token} must exist in theme.css`).toBe(true);
    }
  });

  test("styles the live call parts from theme tokens", async () => {
    const css = await readPanelCss();
    expect(css).toContain("background: var(--t3-card)");
    expect(css).toContain("color: var(--t3-foreground)");
    expect(css).toContain("border: 1px solid var(--t3-border)");
    expect(css).toContain("border-color: var(--t3-danger-border)");
    expect(css).toContain('.phone-call-panel__status-badge[data-tone="unlocked"]');
    expect(css).toContain("var(--t3-prominent-action)");
    expect(css).toContain('.phone-call-panel__vocalis[data-healthy="true"]');
    expect(css).toContain("var(--t3-audio-accent)");
    expect(css).toContain('.phone-call-panel__turn[data-role="whisper"]');
    expect(css).toContain("background: var(--t3-input)");
    expect(css).toContain("border: 1px solid var(--t3-input-border)");
    expect(css).toContain('.phone-call-panel__feedback[data-error="true"]');
    expect(css).toContain("var(--t3-danger-foreground)");
    expect(css).toContain("var(--t3-placeholder)");
  });

  test("keeps keyboard focus, high contrast and forced colors usable", async () => {
    const css = await readPanelCss();

    expect(css).toMatch(
      /\.phone-call-panel__whisper-input:focus-visible,[^}]*\.phone-call-panel__hangup:focus-visible,[^}]*\.phone-call-panel__whisper-send:focus-visible\s*\{[^}]*outline: 2px solid var\(--t3-focus\);/s,
    );
    expect(css).toContain("outline-offset: 2px");
    expect(css).toContain("@media (prefers-contrast: more)");
    expect(css).toMatch(/@media \(prefers-contrast: more\)\s*\{[^}]*border-width: 2px;/s);
    expect(css).toContain("@media (forced-colors: active)");
    expect(css).toMatch(/@media \(forced-colors: active\)\s*\{[^}]*border: 1px solid CanvasText;/s);
    expect(css).toContain(".phone-call-panel__sr-only");
    expect(css).toContain("clip: rect(0, 0, 0, 0)");
  });
});
