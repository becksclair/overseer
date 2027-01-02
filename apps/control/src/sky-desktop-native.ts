import { randomUUID } from "node:crypto";
import { isAbsolute } from "node:path";
import { z } from "zod";
import {
  normalizeDesktopAppId,
  resolveLinuxDesktopAppId,
  stableDesktopWindowId,
} from "@overseer/protocol";
import {
  captureSkyCuaCopy,
  captureSkyCuaDisplay,
  type SkyCuaCopySteps,
  exchange,
  inspectSkyCuaService,
  removeSkyCuaServiceCopy,
} from "./sky-cua-client.ts";
import { note } from "./diagnostic-note.ts";
import { sleepUntilAbort } from "./sleep-until-abort.ts";

/**
 * The sky-cua macOS service contract that desktop input needs, checked against 0.12.11 and 0.12.14:
 * `mac_appshot` and `mac_action` for exact-window input, `execute_action` for the Accessibility
 * operations that `mac_action` lacks. A snapshot's capabilities tell the two releases apart, and
 * also say whether the service can check a press by its effect (`mac.effect.v1`) or run a short
 * sequence of them (`mac.sequence.v1`). Those two follow the fixtures of 0.12.15.
 *
 * The service acts only on its newest snapshot. Any capture by any client replaces it, so an action
 * can be refused as stale although this process did nothing.
 */
export type Live = {
  signal: AbortSignal;
  isCurrent: () => boolean;
  input?: {
    ready: () => Promise<boolean>;
    dispatchable: () => boolean;
    speechEpoch: () => number;
    onInputCheck?: (allowed: boolean) => void;
  };
};
// This is permission to write on the connected socket, not proof the Mac acted.
// Schedule diagnostics after the synchronous write so logging cannot delay an input.
function checkInput(stop: AbortSignal, live: Live) {
  const allowed = !stop.aborted && live.isCurrent();
  const checked = live.input?.onInputCheck;
  if (checked) queueMicrotask(() => checked(allowed));
  return allowed;
}

export type SkyWindow = {
  pid: number;
  windowId: number;
  appId: string;
  app: string;
  title: string;
  focused: boolean;
  hidden: boolean;
  /** Where it is across all displays, in points. Missing when the service does not say. */
  bounds?: { x: number; y: number; width: number; height: number };
  /** The display that shows most of it. */
  display?: number;
};
/** One whole display. It is no target for input: only a window observation is. */
export type SkyScreen = {
  png: Uint8Array;
  width: number;
  height: number;
  bounds: NonNullable<SkyWindow["bounds"]>;
  displays: { index: number; name?: string | null; primary: boolean }[];
};
export type SkyElement = z.infer<typeof elementSchema>;
export type SkyShot = {
  png: Uint8Array;
  /** Digest of the encoded image the service produced, so equal pixels compare equal. */
  digest: string;
  width: number;
  height: number;
  title: string;
  bounds: string;
  elements: SkyElement[];
  accessibility: "complete" | "partial" | "unavailable";
  appshotId: string;
  snapshotId: string;
  /** Those of the service that holds this snapshot, such as `mac.press`. */
  capabilities: ReadonlySet<string>;
};
/**
 * - `refused`: the service answered before any input.
 * - `stale`: as `refused`, because the snapshot is no longer its newest or its window changed.
 * - `unknown`: input may have reached the app, in full or in part.
 * - `not_sent`: this process withdrew the request, or never reached the service.
 */
export type SkyOutcome =
  /** `verified`: the service read the requested effect back. */
  | { kind: "confirmed"; codes: string[]; pid?: number; verified?: true }
  | { kind: "refused" | "stale" | "unknown"; code: string; cause?: SkyCause }
  | { kind: "not_sent" };

export type MacOperation =
  | { kind: "click"; x: number; y: number; mouse_button: "left" | "right"; click_count: number }
  | { kind: "drag"; from_x: number; from_y: number; to_x: number; to_y: number }
  | { kind: "move"; x: number; y: number }
  /** Accessibility on one observed control, with no physical fallback. */
  | { kind: "press"; element_index: number }
  | {
      kind: "perform_action";
      element_index: number;
      action: "show_menu" | "pick" | "increment" | "decrement";
    }
  /** Sets only the selection of one focused editor. Counted in UTF-16 code units. */
  | { kind: "select_text"; element_index: number; offset: number; length: number }
  /** On Linux, `element_index` has the service move the focus to that element first. */
  | { kind: "press_key"; key: string; element_index?: number }
  /** A command of the app's menu bar, by its position in a list from `menu`. */
  | { kind: "press_menu"; menu_id: string; command: number }
  | { kind: "scroll"; x: number; y: number; direction: "up" | "down" | "left" | "right" }
  | { kind: "set_value"; element_index: number; value: string }
  | { kind: "type_text"; text: string; element_index?: number };
/** What one press must change. The service checks that it was not so before. */
export type SkyEffect =
  | { kind: "window_title"; expected: string }
  | { kind: "value"; element_index: number; expected: string }
  | { kind: "selected"; element_index: number; expected: boolean };
/** Positions in the sequence. Those in neither list were not pressed. */
export type SkySequenceOutcome = { verified: number; uncertain: number[]; code?: string };
/** The commands in the menu bar of the observed window's app. */
export type SkyMenu = z.infer<typeof menuSchema>;
export type AxOperation = { action: string; elementIndex: number; arguments: object };

/** An error answer. Only its code is kept: messages can name windows, titles and paths. */
export class SkyRefusal extends Error {
  constructor(readonly code: string) {
    super("The desktop service refused the request.");
  }
}

/** Accessibility trees travel inline. The service sends at most 64 MiB. */
const MAX_TREE_BYTES = 16 * 1024 * 1024;
const READ_TIMEOUT_MS = 10_000;
/** The service's own limit for one input, and time for it to release a held gesture. */
const INPUT_DEADLINE_MS = 30_000;
const INPUT_TIMEOUT_MS = INPUT_DEADLINE_MS + 5_000;
/** Covers the service's waits for its desktop lane, its cursor and a launched window. */
const DETACHED_TIMEOUT_MS = 45_000;
const LATE_ANSWER_MS = 90_000;
/** The service accepts at most 5 seconds for a whole sequence. */
const SEQUENCE_MS = 4_500;
/** How soon speech or a lost grant reaches a running sequence. One press takes far longer. */
const SEQUENCE_WATCH_MS = 5;
/** Lets the app draw before the service accepts the readback capture. */
const SETTLE_MS = 80;
/** An app accepts a menu command at once and runs it a little later. TextEdit took 220 to 620 ms. */
const MENU_SETTLE_MS = 400;

/** Codes the service reports only before input. Every other error may follow a write. */
const beforeInput = new Set([
  "InvalidRequest",
  "PermissionRequired",
  "ActionUnsupportedForEnvironment",
  "ActionRequiresPhysicalInput",
  "ComputerUseInactive",
  "MacosAppLaunchDisabled",
  "ApplicationNotFound",
  "ApplicationUnsupported",
  "ApplicationAmbiguous",
  "ApplicationLaunchFailed",
  "DesktopBusy",
  "SKY_CUA_INVALID_REQUEST",
  "SKY_CUA_INVALID_CONTEXT",
  "SKY_CUA_INVALID_ARGUMENT",
  "SKY_CUA_TARGET_UNAVAILABLE",
  "SKY_CUA_DUPLICATE_ACTIVE_TURN",
  "SKY_CUA_TURN_CANCELLED",
  "SKY_CUA_DEADLINE_EXCEEDED",
]);

/** Window ownership is checked before input here. Elsewhere this code can follow a write. */
const ownershipBeforeInput = new Set<MacOperation["kind"]>([
  "click",
  "drag",
  "move",
  "press",
  "perform_action",
  "press_key",
  "press_menu",
  "select_text",
  "type_text",
]);

/**
 * Why the service sent nothing, recognized by its own fixed texts. The text itself is dropped,
 * because it can continue with window titles and other private details.
 */
const causes = {
  covered: /^the pointer would miss macOS window /,
  path: /^the macOS gesture path is obstructed /,
  dialog: /^a macOS dialog blocks the requested control/,
  front: /^macOS window \d+ (?:could not be brought to the front|lost focus before physical input)/,
  page: /^background gestures require points inside one visible Chromium document/,
  element: /^macOS Accessibility [\w ]+ was unavailable for the selected element/,
  protected:
    /^(?:Cannot verify that the (?:keyboard recipient|macOS editor) is unprotected|set_value requires an unprotected editor|editor protection changed or is unverified|editor became protected)/,
  modifier: /^Secure input is active or a keyboard modifier is already held/,
  shortcut: /^Cannot establish a unique enabled macOS text shortcut/,
  selection:
    /^(?:editor selection changed|shortcut focus, selection or binding changed|shortcut recipient or selection changed)/,
  focus:
    /^(?:no focused keyboard recipient|window lost keyboard focus|editor lost focus|editor lost its focused window|focus left the observed window|keyboard focus left the observed (?:window|target)|keyboard recipient changed during validation|Keyboard recipient changed\.|macOS input focus changed before dispatch)/,
  range: /^Select whole composed characters within the observed text/,
  occupied:
    /^(?:another element now occupies the observed point|cannot confirm the target at the observed point)/,
  evidence: /^macOS (?:effect evidence|selection) unavailable/,
  menu: /^macOS menu changed/,
  command: /^The menu command is not enabled/,
};
export type SkyCause = keyof typeof causes;

function causeOf(message: string | undefined) {
  if (!message) return;
  return (Object.keys(causes) as SkyCause[]).find((cause) => causes[cause].test(message));
}

const diagnostics = z.array(z.object({ code: z.string() }));
const errorSchema = z.object({ type: z.literal("error"), code: z.string() });
const outcomeSchema = z.object({
  success: z.boolean(),
  code: z.string(),
  message: z.string().optional(),
  diagnostics,
});
const effectReceiptSchema = z.object({
  outcome: z.enum([
    "verified",
    "already_at_boundary",
    "refused",
    "pending",
    "unknown",
    "no_predicate",
  ]),
  possible_write: z.boolean(),
  revision: z.int().min(0),
  reads: z.int().min(0),
  fallback_reads: z.int().min(0).optional(),
});
/** Evidence of one checked press. It never holds what was read. */
const verifiedReceipt = effectReceiptSchema
  .extend({
    outcome: z.literal("verified"),
    possible_write: z.literal(true),
    revision: z.int().positive(),
    reads: z.int().positive(),
  })
  .refine((receipt) => (receipt.fallback_reads ?? 0) <= receipt.reads);
const sequenceReceiptSchema = z.object({
  stop: z.enum(["complete", "refused", "cancelled", "deadline", "unknown"]),
  verified: z.array(
    z.object({
      id: z.int(),
      elapsed_us: z.int().min(0).optional(),
      effect: verifiedReceipt,
    }),
  ),
  last_possible_write: z.int().nullish(),
  skipped: z.array(z.int()),
  revision: z.int().min(0).nullish(),
});
const reportedCopy = z.object({ image: z.object({ filename: z.string() }) });

const elementSchema = z.object({
  element_index: z.int().min(0),
  parent_index: z.int().min(0).nullish(),
  role: z.string(),
  name: z.string().nullish(),
  description: z.string().nullish(),
  value: z.string().nullish(),
  text: z
    .object({
      content: z.string().nullish(),
      content_suppressed: z.boolean().optional(),
      truncated: z.boolean().optional(),
      caret_offset: z.int().nullish(),
      selections: z.array(z.object({ start_offset: z.int(), end_offset: z.int() })).optional(),
    })
    .nullish(),
  numeric_value: z.object({ current: z.number() }).nullish(),
  supports_editable_text: z.boolean().optional(),
  state_flags: z.array(z.string()),
  semantic_actions: z.array(z.string()),
  bounds: z
    .object({
      x: z.number(),
      y: z.number(),
      width: z.number(),
      height: z.number(),
      space: z.string(),
    })
    .nullish(),
});

const menuSchema = z.object({
  menu_id: z.string().min(1),
  /** The window had the keyboard. Otherwise states can describe another window of the app. */
  focused: z.boolean(),
  /** False when the app did not answer for part of its menus. */
  complete: z.boolean(),
  commands: z.array(
    z.object({
      path: z.array(z.string()).min(1),
      enabled: z.boolean(),
      mark: z.string().nullish(),
      shortcut: z.string().nullish(),
    }),
  ),
});

const windowStateSchema = z.object({
  type: z.literal("get_app_state_for_window"),
  snapshot: z.object({
    focused_app: z.object({ window_handle: z.string() }),
    browser_url: z.string().nullish(),
  }),
});

const windowsSchema = z.object({
  type: z.literal("list_windows"),
  windows: z.array(
    z.object({
      window_id: z.string(),
      pid: z.int().nullish(),
      app_id: z.string().nullish(),
      wm_class: z.string().nullish(),
      title: z.string().nullish(),
      focused: z.boolean(),
      hidden: z.boolean(),
      bounds: z
        .object({ x: z.number(), y: z.number(), width: z.number(), height: z.number() })
        .nullish(),
      display: z.object({ index: z.int().min(0) }).nullish(),
    }),
  ),
  diagnostics,
});

function shotSchema(requestId: string, sessionId: string, target: SkyWindow) {
  const windowId = z.literal(String(target.windowId));
  const image = { mime_type: z.string(), size_bytes: z.int().min(1).max(MAX_TREE_BYTES) };
  return z.object({
    type: z.literal("appshot_capture"),
    result: z.object({
      request_id: z.literal(requestId),
      application: z.object({
        app_id: z.literal(target.appId),
        pid: z.literal(target.pid),
        window_id: windowId,
      }),
      image: z.object({
        ...image,
        path: z.string(),
        dimensions: z.object({ width: z.int().positive(), height: z.int().positive() }),
      }),
      capture_scope: z.literal("window"),
      capture_backend: z.literal("screen_capture_kit"),
      appshot: z.object({
        appshot_id: z.string().min(1),
        surface: z.literal("desktop"),
        consistency: z.enum(["stable", "partial"]),
        window_id: windowId,
        title: z.string().nullish(),
        bounds: z.object({
          x: z.number(),
          y: z.number(),
          width: z.number(),
          height: z.number(),
        }),
        semantic_projection: z.object({
          elements: z
            .array(elementSchema)
            .refine((elements) => elements.every((element, i) => element.element_index === i)),
          accessibility: z.enum(["available", "empty", "unavailable"]),
        }),
        action_snapshot: z.object({
          snapshot_id: z.string().min(1),
          session_id: z.literal(sessionId),
        }),
        coverage: z.object({ semantics_complete: z.boolean() }),
        image: z.object({
          ...image,
          filename: z.string(),
          sha256: z.string().regex(/^[0-9a-f]{64}$/),
        }),
      }),
    }),
  });
}

const LINUX_CAPTURE_BACKENDS = new Set([
  "portal_pipe_wire",
  "portal_screenshot",
  "x11",
  "screen_capture_kit",
]);

function isLinuxService(capabilities: ReadonlySet<string> | undefined): boolean {
  if (!capabilities) return false;
  for (const capability of capabilities) {
    if (capability.startsWith("linux.")) return true;
  }
  return false;
}

function linuxShotSchema(
  requestId: string,
  target: SkyWindow,
  wireWindowId: string,
  wireAppId?: string,
) {
  const windowId = z.literal(wireWindowId);
  const appId = z
    .string()
    .refine(
      (value) =>
        value === "" ||
        value === target.appId ||
        normalizeDesktopAppId(value) === target.appId ||
        (wireAppId !== undefined && value === wireAppId) ||
        value === wireWindowId,
    );
  const image = { mime_type: z.string(), size_bytes: z.int().min(1).max(MAX_TREE_BYTES) };
  return z.object({
    type: z.literal("appshot_capture"),
    result: z.object({
      request_id: z.literal(requestId),
      application: z.object({
        app_id: appId.nullish(),
        pid: z.literal(target.pid),
        window_id: windowId,
      }),
      image: z.object({
        ...image,
        path: z.string(),
        dimensions: z.object({ width: z.int().positive(), height: z.int().positive() }),
      }),
      capture_scope: z.literal("window"),
      capture_backend: z.string().refine((value) => LINUX_CAPTURE_BACKENDS.has(value)),
      appshot: z.object({
        appshot_id: z.string().min(1),
        surface: z.literal("desktop"),
        consistency: z.enum(["stable", "partial"]),
        window_id: windowId,
        title: z.string().nullish(),
        bounds: z.object({
          x: z.number(),
          y: z.number(),
          width: z.number(),
          height: z.number(),
        }),
        semantic_projection: z.object({
          elements: z
            .array(elementSchema)
            .refine((elements) => elements.every((element, i) => element.element_index === i)),
          accessibility: z.enum(["available", "empty", "unavailable"]),
        }),
        action_snapshot: z.object({
          snapshot_id: z.string().min(1),
          session_id: z.string().nullish(),
        }),
        coverage: z.object({ semantics_complete: z.boolean() }),
        image: z.object({
          ...image,
          filename: z.string(),
          sha256: z.string().regex(/^[0-9a-f]{64}$/),
        }),
      }),
    }),
  });
}

type LinuxActionPayload = {
  appshot_id: string;
  snapshot_id: string;
  action: string;
  element_index?: number;
  arguments: Record<string, unknown>;
};

const LINUX_EFFECT_ACTIONS = new Set(["click", "activate_element", "perform_action", "set_value"]);
const LINUX_WINDOW_OVERRIDE_KEYS = new Set([
  "window_id",
  "pid",
  "app_id",
  "title",
  "wm_class",
  "window",
]);

function canVerifyLinuxAction(payload: LinuxActionPayload): boolean {
  if (!LINUX_EFFECT_ACTIONS.has(payload.action)) return false;
  if (
    typeof payload.element_index !== "number" ||
    !Number.isInteger(payload.element_index) ||
    payload.element_index < 0
  ) {
    return false;
  }
  for (const key of Object.keys(payload.arguments)) {
    if (LINUX_WINDOW_OVERRIDE_KEYS.has(key)) return false;
  }
  return true;
}

function linuxActionResponseSchema(
  snapshotId: string,
  expectedSessionId: string,
  expectedTurnId: string,
) {
  return z.object({
    type: z.literal("linux_action"),
    session_id: z.literal(expectedSessionId).optional(),
    turn_id: z.literal(expectedTurnId).optional(),
    snapshot_id: z.literal(snapshotId),
    outcome: outcomeSchema,
    effect: effectReceiptSchema.nullish(),
  });
}

function linuxSequenceResponseSchema(
  snapshotId: string,
  expectedSessionId: string,
  expectedTurnId: string,
) {
  return z.object({
    type: z.literal("linux_sequence"),
    session_id: z.literal(expectedSessionId).optional(),
    turn_id: z.literal(expectedTurnId).optional(),
    snapshot_id: z.literal(snapshotId),
    receipt: sequenceReceiptSchema,
  });
}

function linuxActionPayload(
  target: SkyWindow,
  wireWindowId: string,
  shot: Pick<SkyShot, "appshotId" | "snapshotId">,
  operation: MacOperation,
): LinuxActionPayload | undefined {
  const base = {
    appshot_id: shot.appshotId,
    snapshot_id: shot.snapshotId,
  };
  switch (operation.kind) {
    case "click":
      return {
        ...base,
        action: "click",
        arguments: {
          x: operation.x,
          y: operation.y,
          mouse_button: operation.mouse_button,
          click_count: operation.click_count,
        },
      };
    case "drag":
      return {
        ...base,
        action: "drag",
        arguments: {
          from_x: operation.from_x,
          from_y: operation.from_y,
          to_x: operation.to_x,
          to_y: operation.to_y,
        },
      };
    case "move":
      return {
        ...base,
        action: "move",
        arguments: { x: operation.x, y: operation.y },
      };
    case "press":
      return {
        ...base,
        action: "activate_element",
        element_index: operation.element_index,
        arguments: {},
      };
    case "perform_action":
      return {
        ...base,
        action: operation.action === "show_menu" ? "perform_secondary_action" : "perform_action",
        element_index: operation.element_index,
        arguments: operation.action === "show_menu" ? {} : { action: operation.action },
      };
    case "press_key":
      return {
        ...base,
        action: "press_key",
        element_index: operation.element_index,
        arguments: { key: operation.key, window_id: wireWindowId, pid: target.pid },
      };
    case "scroll":
      return {
        ...base,
        action: "scroll",
        arguments: {
          x: operation.x,
          y: operation.y,
          direction: operation.direction,
          pixels: 100,
        },
      };
    case "set_value":
      return {
        ...base,
        action: "set_value",
        element_index: operation.element_index,
        arguments: { value: operation.value },
      };
    case "type_text":
      return {
        ...base,
        action: "type_text",
        element_index: operation.element_index,
        arguments: { text: operation.text, window_id: wireWindowId, pid: target.pid },
      };
    case "select_text":
    case "press_menu":
      return undefined;
  }
}

function refusal(response: unknown) {
  const code = errorSchema.safeParse(response).data?.code;
  if (code !== undefined) note("service.refused", { code, reason: messageOf(response) });
  return code === undefined ? undefined : /^\w{1,64}$/.test(code) ? code : "Internal";
}

function messageOf(response: unknown) {
  return z.object({ message: z.string() }).safeParse(response).data?.message;
}

/** The service's fixed texts for a snapshot that is not its newest, checked before any input. */
const oldSnapshot = /^obtain (?:a current macOS AppShot for this session|the latest macOS AppShot)/;

export type SkyNative = ReturnType<typeof skyNative>;

/** `wake` starts the installed service when nothing answers on its socket. */
export function skyNative(
  socketPath: string,
  wake: (signal: AbortSignal) => Promise<void>,
  copySteps?: SkyCuaCopySteps,
) {
  const sessionId = `overseer-${randomUUID()}`;
  const nativeWindowIds = new Map<string, string>();
  const nativeAppIds = new Map<string, string>();
  let serviceInspected = false;
  let serviceXdgRuntimeDir: string | undefined;
  const wireWindowId = (target: Pick<SkyWindow, "pid" | "windowId">) =>
    nativeWindowIds.get(`${target.pid}:${target.windowId}`) ?? String(target.windowId);
  const wireAppId = (target: Pick<SkyWindow, "pid" | "windowId">) =>
    nativeAppIds.get(`${target.pid}:${target.windowId}`);
  const linuxWindowRef = (target: Pick<SkyWindow, "pid" | "windowId">) => {
    const appId = wireAppId(target);
    return {
      window_id: wireWindowId(target),
      pid: target.pid,
      ...(appId ? { app_id: appId } : {}),
    };
  };
  // Concurrent lookups share service startup, never their responses or cancellation.
  let starting: { abort: AbortController; ready: Promise<void>; waiting: number } | undefined;
  async function startService(signal: AbortSignal) {
    signal.throwIfAborted();
    if (!starting) {
      const abort = new AbortController();
      starting = { abort, ready: wake(abort.signal), waiting: 0 };
    }
    const active = starting;
    active.waiting++;
    const cancelled = Promise.withResolvers<void>();
    const stop = () => cancelled.reject(signal.reason);
    signal.addEventListener("abort", stop, { once: true });
    try {
      await Promise.race([active.ready, cancelled.promise]);
    } finally {
      signal.removeEventListener("abort", stop);
      if (--active.waiting === 0) {
        starting = undefined;
        active.abort.abort();
      }
    }
  }
  const context = (appshotId?: string) => ({
    session_id: sessionId,
    turn_id: randomUUID(),
    ...(appshotId && { appshot_id: appshotId }),
    deadline_ms: INPUT_DEADLINE_MS,
  });

  async function listWindows({ signal, isCurrent }: Live): Promise<SkyWindow[]> {
    let linux = false;
    const read = async () => {
      const stop = AbortSignal.any([signal, AbortSignal.timeout(READ_TIMEOUT_MS)]);
      const service = await inspectSkyCuaService(socketPath, stop);
      linux = isLinuxService(service.capabilities);
      serviceInspected = true;
      serviceXdgRuntimeDir = service.xdgRuntimeDir;
      return exchange(
        socketPath,
        { type: "list_windows" },
        stop,
        () => !stop.aborted && isCurrent(),
        MAX_TREE_BYTES,
      );
    };
    const response = await read().catch(async (error: unknown) => {
      if (signal.aborted || !isCurrent()) throw error;
      await startService(signal);
      if (signal.aborted || !isCurrent()) throw error;
      return read();
    });
    const code = refusal(response);
    if (code) throw new SkyRefusal(code);
    const listed = windowsSchema.parse(response);
    if (!listed.windows.length && listed.diagnostics[0])
      throw new SkyRefusal(listed.diagnostics[0].code);
    return listed.windows.flatMap((window) => {
      if (linux) {
        const windowId = stableDesktopWindowId(window.window_id);
        const appId = resolveLinuxDesktopAppId(window.app_id, window.wm_class, window.window_id);
        if (!window.pid || !windowId || !appId) return [];
        nativeWindowIds.set(`${window.pid}:${windowId}`, window.window_id);
        if (window.app_id) nativeAppIds.set(`${window.pid}:${windowId}`, window.app_id);
        else nativeAppIds.delete(`${window.pid}:${windowId}`);
        return {
          pid: window.pid,
          windowId,
          appId,
          app: window.wm_class ?? appId,
          title: window.title ?? "",
          focused: window.focused,
          hidden: window.hidden,
          bounds: window.bounds ?? undefined,
          display: window.display?.index,
        };
      }
      const windowId = /^[1-9]\d{0,9}$/.test(window.window_id) ? Number(window.window_id) : 0;
      if (!window.pid || !windowId || !window.app_id) return [];
      return {
        pid: window.pid,
        windowId,
        appId: window.app_id,
        app: window.wm_class ?? window.app_id,
        title: window.title ?? "",
        focused: window.focused,
        hidden: window.hidden,
        bounds: window.bounds ?? undefined,
        display: window.display?.index,
      };
    });
  }

  /**
   * The address of the page in this window, as the browser itself reports it. Linux only. It becomes
   * the service's newest snapshot, so it retires any window observation before it.
   */
  async function pageAddress(target: SkyWindow, { signal, isCurrent }: Live) {
    const stop = AbortSignal.any([signal, AbortSignal.timeout(READ_TIMEOUT_MS)]);
    const response = await exchange(
      socketPath,
      {
        type: "get_app_state_for_window",
        target: linuxWindowRef(target),
        capture_screen: "never",
      },
      stop,
      () => !stop.aborted && isCurrent(),
      MAX_TREE_BYTES,
    );
    const code = refusal(response);
    if (code) throw new SkyRefusal(code);
    const { focused_app, browser_url } = windowStateSchema.parse(response).snapshot;
    return focused_app.window_handle === wireWindowId(target)
      ? (browser_url ?? undefined)
      : undefined;
  }

  /** Becomes the service's newest snapshot, so it retires any window observation before it. */
  async function screen(index: number, { signal, isCurrent }: Live): Promise<SkyScreen> {
    const taken = await captureSkyCuaDisplay(socketPath, index, signal, isCurrent);
    if (!("png" in taken)) throw new SkyRefusal(taken.refused);
    return taken;
  }

  /** Becomes the service's newest snapshot. Pixels and labels come from one exact window. */
  async function capture(target: SkyWindow, { signal, isCurrent }: Live): Promise<SkyShot> {
    const wireId = wireWindowId(target);
    const rawAppId = wireAppId(target);
    const { png, answer, capabilities, xdgRuntimeDir } = await captureSkyCuaCopy(
      socketPath,
      {
        maxResponseBytes: MAX_TREE_BYTES,
        request: (requestId, serviceCapabilities) =>
          isLinuxService(serviceCapabilities)
            ? {
                type: "appshot_capture",
                request_id: requestId,
                target: { window_id: wireId, pid: target.pid },
                flags: { include_ax_text: true },
              }
            : {
                type: "mac_appshot",
                context: context(),
                request_id: requestId,
                target: { window_id: String(target.windowId), pid: target.pid },
                flags: { include_ax_text: true },
              },
        parse(requestId, response, serviceCapabilities) {
          const code = refusal(response);
          if (code) throw new SkyRefusal(code);
          const { image, appshot } = (
            isLinuxService(serviceCapabilities)
              ? linuxShotSchema(requestId, target, wireId, rawAppId)
              : shotSchema(requestId, sessionId, target)
          ).parse(response).result;
          return { image, copy: appshot.image, appshot };
        },
      },
      signal,
      isCurrent,
      copySteps,
    );
    serviceInspected = true;
    serviceXdgRuntimeDir = xdgRuntimeDir;
    const { appshot, image } = answer;
    const { accessibility, elements } = appshot.semantic_projection;
    const { x, y, width, height } = appshot.bounds;
    return {
      png,
      digest: appshot.image.sha256,
      width: image.dimensions.width,
      height: image.dimensions.height,
      title: appshot.title ?? "",
      bounds: [x, y, width, height].join(),
      elements,
      accessibility:
        accessibility === "unavailable"
          ? "unavailable"
          : appshot.coverage.semantics_complete
            ? "complete"
            : "partial",
      appshotId: appshot.appshot_id,
      snapshotId: appshot.action_snapshot.snapshot_id,
      capabilities,
    };
  }

  async function executeLinuxAction(
    request: object,
    live: Live,
    staleIsBeforeInputFor: (message?: string) => boolean = () => true,
  ): Promise<SkyOutcome> {
    const stop = AbortSignal.any([live.signal, AbortSignal.timeout(INPUT_TIMEOUT_MS)]);
    let sent = false;
    let response: unknown;
    try {
      response = await exchange(
        socketPath,
        request,
        stop,
        () => (sent = checkInput(stop, live)),
        MAX_TREE_BYTES,
      );
    } catch (error) {
      note("service.failed", { sent, error });
      return sent ? { kind: "unknown", code: "NoAnswer" } : { kind: "not_sent" };
    }
    await cleanupReportedCopy(response);
    const code = refusal(response);
    if (code) {
      const message = messageOf(response);
      return failed(code, staleIsBeforeInputFor(message), message);
    }
    const done = z
      .union([
        z.object({ type: z.literal("app_shot_required") }),
        z.object({ type: z.literal("execute_action"), outcome: outcomeSchema }),
      ])
      .safeParse(response).data;
    if (!done) return { kind: "unknown", code: "InvalidAnswer" };
    const outcome: SkyOutcome =
      "outcome" in done ? settled(done.outcome) : { kind: "stale", code: "AppShotRequired" };
    if (outcome.kind === "confirmed" && SETTLE_MS > 0 && !stop.aborted && live.isCurrent()) {
      await sleepUntilAbort(SETTLE_MS, stop);
    }
    return outcome;
  }

  async function executeLinuxVerifiedAction(
    target: SkyWindow,
    shot: Pick<SkyShot, "appshotId" | "snapshotId">,
    payload: LinuxActionPayload,
    effect: SkyEffect,
    live: Live,
    staleIsBeforeInputFor: (message?: string) => boolean,
  ): Promise<SkyOutcome> {
    const stop = AbortSignal.any([live.signal, AbortSignal.timeout(INPUT_TIMEOUT_MS)]);
    const sentContext = context(shot.appshotId);
    let sent = false;
    let response: unknown;
    try {
      response = await exchange(
        socketPath,
        {
          type: "linux_action",
          context: sentContext,
          window: linuxWindowRef(target),
          snapshot_id: shot.snapshotId,
          request: payload,
          effect,
          // A checked action already waited for what it changes.
          post_action_sleep_ms: 0,
        },
        stop,
        () => (sent = checkInput(stop, live)),
        MAX_TREE_BYTES,
      );
    } catch (error) {
      note("service.failed", { sent, error });
      return sent ? { kind: "unknown", code: "NoAnswer" } : { kind: "not_sent" };
    }
    await cleanupReportedCopy(response);
    const code = refusal(response);
    if (code) {
      const message = messageOf(response);
      return failed(code, staleIsBeforeInputFor(message), message);
    }
    if (z.object({ type: z.literal("app_shot_required") }).safeParse(response).success) {
      return { kind: "stale", code: "AppShotRequired" };
    }
    const answer = linuxActionResponseSchema(
      shot.snapshotId,
      sessionId,
      sentContext.turn_id,
    ).safeParse(response).data;
    if (!answer) return { kind: "unknown", code: "InvalidAnswer" };
    const outcome = settled(answer.outcome);
    if (outcome.kind !== "confirmed") {
      if (answer.effect?.possible_write === true) {
        return {
          kind: "unknown",
          code: outcome.kind === "unknown" ? outcome.code : "InvalidAnswer",
        };
      }
      return outcome;
    }
    const proven =
      answer.outcome.code === "Completed" && verifiedReceipt.safeParse(answer.effect).success;
    return proven ? { ...outcome, verified: true } : { kind: "unknown", code: "InvalidAnswer" };
  }

  /** Opens no menu and sends no input. */
  async function menu(
    target: SkyWindow,
    shot: Pick<SkyShot, "appshotId" | "snapshotId">,
    { signal, isCurrent }: Live,
  ): Promise<SkyMenu> {
    const stop = AbortSignal.any([signal, AbortSignal.timeout(READ_TIMEOUT_MS)]);
    const sentContext = context(shot.appshotId);
    const response = await exchange(
      socketPath,
      {
        type: "mac_menu",
        context: sentContext,
        window: { window_id: String(target.windowId), pid: target.pid },
        snapshot_id: shot.snapshotId,
      },
      stop,
      () => !stop.aborted && isCurrent(),
      MAX_TREE_BYTES,
    );
    const code = refusal(response);
    if (code) throw new SkyRefusal(code);
    return z
      .object({
        type: z.literal("mac_menu"),
        session_id: z.literal(sessionId),
        turn_id: z.literal(sentContext.turn_id),
        snapshot_id: z.literal(shot.snapshotId),
        menu: menuSchema,
      })
      .parse(response).menu;
  }

  /** Closing the connection withdraws the input, even half-way through a gesture or a text. */
  async function input(
    target: SkyWindow,
    shot: Pick<SkyShot, "appshotId" | "snapshotId" | "capabilities">,
    operation: MacOperation,
    live: Live,
    effect?: SkyEffect,
  ): Promise<SkyOutcome> {
    if (isLinuxService(shot.capabilities)) {
      const payload = linuxActionPayload(target, wireWindowId(target), shot, operation);
      if (!payload) return { kind: "refused", code: "ActionUnsupportedForEnvironment" };
      const staleIsBeforeInputFor = (message?: string) =>
        operation.kind !== "set_value" ||
        oldSnapshot.test(message ?? "") ||
        causeOf(message) === "protected";
      if (effect) {
        if (!shot.capabilities.has("linux.effect.v1") || !canVerifyLinuxAction(payload)) {
          return { kind: "refused", code: "ActionUnsupportedForEnvironment" };
        }
        return executeLinuxVerifiedAction(
          target,
          shot,
          payload,
          effect,
          live,
          staleIsBeforeInputFor,
        );
      }
      return executeLinuxAction(
        { type: "execute_action", request: payload },
        live,
        staleIsBeforeInputFor,
      );
    }
    const stop = AbortSignal.any([live.signal, AbortSignal.timeout(INPUT_TIMEOUT_MS)]);
    const sentContext = context(shot.appshotId);
    let sent = false;
    let response: unknown;
    try {
      response = await exchange(
        socketPath,
        {
          type: "mac_action",
          context: sentContext,
          window: { window_id: String(target.windowId), pid: target.pid },
          snapshot_id: shot.snapshotId,
          operation,
          ...(effect && { effect }),
          // A checked press already waited for what it changes.
          post_action_sleep_ms: effect
            ? 0
            : operation.kind === "press_menu"
              ? MENU_SETTLE_MS
              : SETTLE_MS,
        },
        stop,
        () => (sent = checkInput(stop, live)),
      );
    } catch (error) {
      note("service.failed", { sent, error });
      return sent ? { kind: "unknown", code: "NoAnswer" } : { kind: "not_sent" };
    }
    const code = refusal(response);
    if (code) {
      const message = messageOf(response);
      if (
        code === "AccessibilityCoverageLimited" &&
        shot.capabilities.has("mac.press") &&
        ownershipBeforeInput.has(operation.kind)
      )
        return { kind: "refused", code };
      // A value write whose element vanished reports the same code as an old snapshot.
      const staleIsBeforeInput =
        operation.kind !== "set_value" ||
        oldSnapshot.test(message ?? "") ||
        causeOf(message) === "protected";
      return failed(code, staleIsBeforeInput, message);
    }
    const answer = z
      .object({
        type: z.literal("mac_action"),
        session_id: z.literal(sessionId),
        turn_id: z.literal(sentContext.turn_id),
        snapshot_id: z.literal(shot.snapshotId),
        outcome: outcomeSchema,
        effect: z.unknown().optional(),
      })
      .safeParse(response).data;
    if (!answer) return { kind: "unknown", code: "InvalidAnswer" };
    const outcome = settled(answer.outcome);
    if (!effect || outcome.kind !== "confirmed") return outcome;
    const proven =
      answer.outcome.code === "Completed" && verifiedReceipt.safeParse(answer.effect).success;
    return proven ? { ...outcome, verified: true } : { kind: "unknown", code: "InvalidAnswer" };
  }

  /**
   * Presses several buttons that each change the window's title, as one request. The service checks
   * every press by its title. When `live` ends, it stops before the next press.
   */
  async function sequence(
    target: SkyWindow,
    shot: Pick<SkyShot, "appshotId" | "snapshotId" | "capabilities">,
    steps: { element: number; name: string; title: string }[],
    live: Live,
  ): Promise<SkySequenceOutcome> {
    const linux = isLinuxService(shot.capabilities);
    if (linux && !shot.capabilities.has("linux.sequence.v1")) {
      return { verified: 0, uncertain: [], code: "ActionUnsupportedForEnvironment" };
    }
    const stop = AbortSignal.any([live.signal, AbortSignal.timeout(INPUT_TIMEOUT_MS)]);
    const withdraw = new AbortController();
    const sentContext = context(shot.appshotId);
    const all = steps.map((_, index) => index);
    let sent = false;
    let response: unknown;
    const watch = setInterval(() => {
      if (!live.isCurrent()) withdraw.abort();
    }, SEQUENCE_WATCH_MS);
    try {
      response = await exchange(
        socketPath,
        {
          type: linux ? "linux_sequence" : "mac_sequence",
          context: sentContext,
          plan: {
            window: linux
              ? linuxWindowRef(target)
              : { window_id: String(target.windowId), pid: target.pid },
            snapshot_id: shot.snapshotId,
            deadline_unix_ms: Date.now() + SEQUENCE_MS,
            background_only: false,
            reversible_presses: [...new Set(steps.map(({ name }) => name))],
            steps: steps.map(({ element, title }, index) => ({
              id: index + 1,
              element_index: element,
              effect: { kind: "window_title", expected: title },
            })),
          },
        },
        stop,
        () => (sent = checkInput(stop, live)),
        undefined,
        withdraw.signal,
      );
    } catch (error) {
      note("service.failed", { sent, error });
      return { verified: 0, uncertain: sent ? all : [], code: "NoAnswer" };
    } finally {
      clearInterval(watch);
    }
    if (linux) await cleanupReportedCopy(response);
    const code = refusal(response);
    if (code) return { verified: 0, uncertain: beforeInput.has(code) ? [] : all, code };
    const receipt = (
      linux
        ? linuxSequenceResponseSchema(shot.snapshotId, sessionId, sentContext.turn_id)
        : z.object({
            type: z.literal("mac_sequence"),
            session_id: z.literal(sessionId),
            turn_id: z.literal(sentContext.turn_id),
            snapshot_id: z.literal(shot.snapshotId),
            receipt: sequenceReceiptSchema,
          })
    ).safeParse(response).data?.receipt;
    // Every step must be in exactly one place, in order. Otherwise nothing is known.
    const verified = receipt?.verified.length ?? 0;
    const written = receipt?.last_possible_write ?? 0;
    const uncertain = written > verified ? [verified] : [];
    const ids = [
      ...(receipt?.verified.map(({ id }) => id) ?? []),
      ...(uncertain.length ? [written] : []),
      ...(receipt?.skipped ?? []),
    ];
    const sound =
      ids.length === all.length &&
      ids.every((id, index) => id === index + 1) &&
      written >= verified &&
      (receipt?.stop === "complete") === (verified === all.length) &&
      (receipt?.stop === "unknown") === uncertain.length > 0;
    return sound ? { verified, uncertain } : { verified: 0, uncertain: all, code: "InvalidAnswer" };
  }

  async function cleanupReportedCopy(response: unknown) {
    const named = z
      .object({
        destination_appshot: reportedCopy.optional(),
        rejection: z.object({ fresh_appshot: reportedCopy }).optional(),
      })
      .safeParse(response).data;
    const copy = named?.destination_appshot ?? named?.rejection?.fresh_appshot;
    if (!copy) return;
    const cleanupXdg = serviceInspected
      ? serviceXdgRuntimeDir
      : process.platform === "linux" &&
          process.env.XDG_RUNTIME_DIR &&
          isAbsolute(process.env.XDG_RUNTIME_DIR) &&
          socketPath.startsWith(`${process.env.XDG_RUNTIME_DIR}/`)
        ? process.env.XDG_RUNTIME_DIR
        : undefined;
    await removeSkyCuaServiceCopy(copy.image.filename, cleanupXdg).catch(() => undefined);
  }

  /**
   * Requests the service finishes even when its caller leaves. The caller still stops
   * waiting at once; the answer is read later, only to remove the copy it may name.
   */
  async function detached(request: object, live: Live): Promise<SkyOutcome> {
    const stop = AbortSignal.any([live.signal, AbortSignal.timeout(DETACHED_TIMEOUT_MS)]);
    let sent = false;
    const answer = exchange(
      socketPath,
      request,
      AbortSignal.timeout(LATE_ANSWER_MS),
      () => (sent = checkInput(stop, live)),
      MAX_TREE_BYTES,
    );
    const cleaned = answer.then(async (response) => {
      await cleanupReportedCopy(response);
      return response;
    });
    const stopped = Promise.withResolvers<never>();
    const onStop = () => stopped.reject(new Error("stopped"));
    stop.addEventListener("abort", onStop, { once: true });
    if (stop.aborted) onStop();

    let response: unknown;
    try {
      response = await Promise.race([cleaned, stopped.promise]);
    } catch (error) {
      note("service.failed", { sent, error });
      return sent ? { kind: "unknown", code: "NoAnswer" } : { kind: "not_sent" };
    } finally {
      stop.removeEventListener("abort", onStop);
    }
    const code = refusal(response);
    if (code) return failed(code, true, messageOf(response));
    const done = z
      .union([
        z.object({ type: z.literal("app_shot_required") }),
        z.object({ type: z.enum(["execute_action", "activate_window"]), outcome: outcomeSchema }),
        z.object({
          type: z.literal("launch_application"),
          pid: z.int().positive(),
          // The service leaves an empty list out.
          diagnostics: diagnostics.default([]),
        }),
      ])
      .safeParse(response).data;
    if (!done) return { kind: "unknown", code: "InvalidAnswer" };
    if ("outcome" in done) return settled(done.outcome);
    if ("pid" in done)
      return {
        kind: "confirmed",
        codes: done.diagnostics.map((entry) => entry.code),
        pid: done.pid,
      };
    return { kind: "stale", code: "AppShotRequired" };
  }

  return {
    listWindows,
    pageAddress,
    screen,
    capture,
    menu,
    input,
    sequence,
    /** An Accessibility operation on one element of the snapshot. */
    accessibility: (
      shot: Pick<SkyShot, "appshotId" | "snapshotId"> & Partial<Pick<SkyShot, "capabilities">>,
      op: AxOperation,
      live: Live,
    ) => {
      const request = {
        type: "execute_action",
        request: {
          action: op.action,
          appshot_id: shot.appshotId,
          snapshot_id: shot.snapshotId,
          element_index: op.elementIndex,
          arguments: op.arguments,
        },
      };
      return shot.capabilities && isLinuxService(shot.capabilities)
        ? executeLinuxAction(request, live)
        : detached(request, live);
    },
    activate: ({ windowId, pid }: SkyWindow, live: Live) =>
      detached(
        {
          type: "activate_window",
          target: { window_id: wireWindowId({ windowId, pid }), pid },
          context: context(),
        },
        live,
      ),
    async launch(bundleId: string, live: Live): Promise<SkyOutcome> {
      // Opening an app can come first, before any look woke the service.
      const stop = AbortSignal.any([live.signal, AbortSignal.timeout(READ_TIMEOUT_MS)]);
      try {
        await inspectSkyCuaService(socketPath, stop).catch(() => startService(live.signal));
      } catch {
        return { kind: "not_sent" };
      }
      return detached({ type: "launch_installed_application", bundle_id: bundleId }, live);
    },
  };
}

function settled(outcome: z.infer<typeof outcomeSchema>): SkyOutcome {
  if (outcome.success)
    return { kind: "confirmed", codes: outcome.diagnostics.map(({ code }) => code) };
  note("service.refused", { code: outcome.code, reason: outcome.message });
  return failed(outcome.code, false, outcome.message);
}

function failed(code: string, staleIsBeforeInput: boolean, message?: string): SkyOutcome {
  const stale = code === "SnapshotStale" && staleIsBeforeInput;
  if (!stale && !beforeInput.has(code)) return { kind: "unknown", code };
  const cause = causeOf(message);
  return { kind: stale ? "stale" : "refused", code, ...(cause && { cause }) };
}
