import { randomUUID } from "node:crypto";
import { z } from "zod";
import {
  captureSkyCuaCopy,
  checkSkyCuaService,
  exchange,
  removeSkyCuaServiceCopy,
} from "./sky-cua-client.ts";

/**
 * The sky-cua 0.12.11 macOS service contract that desktop input needs: `mac_appshot` and
 * `mac_action` for exact-window input, `execute_action` for Accessibility operations.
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
};
/**
 * - `refused`: the service answered before any input.
 * - `stale`: as `refused`, because the snapshot is no longer its newest or its window changed.
 * - `unknown`: input may have reached the app, in full or in part.
 * - `not_sent`: this process withdrew the request, or never reached the service.
 */
export type SkyOutcome =
  | { kind: "confirmed"; codes: string[]; pid?: number }
  | { kind: "refused" | "stale" | "unknown"; code: string }
  | { kind: "not_sent" };

export type MacOperation =
  | { kind: "click"; x: number; y: number; mouse_button: "left" | "right"; click_count: number }
  | { kind: "drag"; from_x: number; from_y: number; to_x: number; to_y: number }
  | { kind: "move"; x: number; y: number }
  | { kind: "press_key"; key: string }
  | { kind: "scroll"; x: number; y: number; direction: "up" | "down" | "left" | "right" }
  | { kind: "set_value"; element_index: number; value: string }
  | { kind: "type_text"; text: string };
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
/** Lets the app draw before the service accepts the readback capture. */
const SETTLE_MS = 80;

/** Codes the service reports only before input. Every other error may follow a write. */
const beforeInput = new Set([
  "InvalidRequest",
  "PermissionRequired",
  "ActionUnsupportedForEnvironment",
  "ActionRequiresPhysicalInput",
  "ComputerUseInactive",
  "MacosAppLaunchDisabled",
  "DesktopBusy",
  "SKY_CUA_INVALID_REQUEST",
  "SKY_CUA_INVALID_CONTEXT",
  "SKY_CUA_INVALID_ARGUMENT",
  "SKY_CUA_TARGET_UNAVAILABLE",
  "SKY_CUA_DUPLICATE_ACTIVE_TURN",
  "SKY_CUA_TURN_CANCELLED",
  "SKY_CUA_DEADLINE_EXCEEDED",
]);

const diagnostics = z.array(z.object({ code: z.string() }));
const errorSchema = z.object({ type: z.literal("error"), code: z.string() });
const outcomeSchema = z.object({ success: z.boolean(), code: z.string(), diagnostics });
const reportedCopy = z.object({ image: z.object({ filename: z.string() }) });

const elementSchema = z.object({
  element_index: z.int().min(0),
  role: z.string(),
  name: z.string().nullish(),
  description: z.string().nullish(),
  value: z.string().nullish(),
  text: z
    .object({ content: z.string().nullish(), content_suppressed: z.boolean().optional() })
    .nullish(),
  numeric_value: z.object({ current: z.number() }).nullish(),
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
          filename: z.string().startsWith(`${requestId}-`),
          sha256: z.string().regex(/^[0-9a-f]{64}$/),
        }),
      }),
    }),
  });
}

function refusal(response: unknown) {
  const code = errorSchema.safeParse(response).data?.code;
  return code === undefined ? undefined : /^\w{1,64}$/.test(code) ? code : "Internal";
}

/** The service's fixed text for a snapshot that is not its newest, checked before any input. */
function isOldSnapshot(response: unknown) {
  const { message } = z.object({ message: z.string() }).safeParse(response).data ?? {};
  return message === "obtain a current macOS AppShot for this session and exact window";
}

export type SkyNative = ReturnType<typeof skyNative>;

/** `wake` starts the installed service when nothing answers on its socket. */
export function skyNative(socketPath: string, wake: (signal: AbortSignal) => Promise<void>) {
  const sessionId = `overseer-${randomUUID()}`;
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
    const read = async () => {
      const stop = AbortSignal.any([signal, AbortSignal.timeout(READ_TIMEOUT_MS)]);
      await checkSkyCuaService(socketPath, stop);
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
      };
    });
  }

  /** Becomes the service's newest snapshot. Pixels and labels come from one exact window. */
  async function capture(target: SkyWindow, { signal, isCurrent }: Live): Promise<SkyShot> {
    const { png, answer } = await captureSkyCuaCopy(
      socketPath,
      {
        maxResponseBytes: MAX_TREE_BYTES,
        request: (requestId) => ({
          type: "mac_appshot",
          context: context(),
          request_id: requestId,
          target: { window_id: String(target.windowId), pid: target.pid },
          flags: { include_ax_text: true },
        }),
        parse(requestId, response) {
          const code = refusal(response);
          if (code) throw new SkyRefusal(code);
          const { image, appshot } = shotSchema(requestId, sessionId, target).parse(
            response,
          ).result;
          return { image, copy: appshot.image, appshot };
        },
      },
      signal,
      isCurrent,
    );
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
    };
  }

  /** Closing the connection withdraws the input, even half-way through a gesture or a text. */
  async function input(
    target: SkyWindow,
    shot: Pick<SkyShot, "appshotId" | "snapshotId">,
    operation: MacOperation,
    live: Live,
  ): Promise<SkyOutcome> {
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
          post_action_sleep_ms: SETTLE_MS,
        },
        stop,
        () => (sent = checkInput(stop, live)),
      );
    } catch {
      return sent ? { kind: "unknown", code: "NoAnswer" } : { kind: "not_sent" };
    }
    const code = refusal(response);
    // A value write whose element vanished reports the same code as an old snapshot.
    if (code) return failed(code, operation.kind !== "set_value" || isOldSnapshot(response));
    const answer = z
      .object({
        type: z.literal("mac_action"),
        session_id: z.literal(sessionId),
        turn_id: z.literal(sentContext.turn_id),
        snapshot_id: z.literal(shot.snapshotId),
        outcome: outcomeSchema,
      })
      .safeParse(response).data;
    return answer ? settled(answer.outcome) : { kind: "unknown", code: "InvalidAnswer" };
  }

  /**
   * Requests the 0.12.11 service finishes even when its caller leaves. The caller still stops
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
      const named = z
        .object({
          destination_appshot: reportedCopy.optional(),
          rejection: z.object({ fresh_appshot: reportedCopy }).optional(),
        })
        .safeParse(response).data;
      const copy = named?.destination_appshot ?? named?.rejection?.fresh_appshot;
      if (copy) await removeSkyCuaServiceCopy(copy.image.filename).catch(() => undefined);
      return response;
    });
    const stopped = Promise.withResolvers<never>();
    const onStop = () => stopped.reject(new Error("stopped"));
    stop.addEventListener("abort", onStop, { once: true });
    if (stop.aborted) onStop();

    let response: unknown;
    try {
      response = await Promise.race([cleaned, stopped.promise]);
    } catch {
      return sent ? { kind: "unknown", code: "NoAnswer" } : { kind: "not_sent" };
    } finally {
      stop.removeEventListener("abort", onStop);
    }
    const code = refusal(response);
    if (code) return failed(code, true);
    const done = z
      .union([
        z.object({ type: z.literal("app_shot_required") }),
        z.object({ type: z.enum(["execute_action", "activate_window"]), outcome: outcomeSchema }),
        z.object({ type: z.literal("launch_application"), pid: z.int().positive(), diagnostics }),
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
    capture,
    input,
    /** An Accessibility operation on one element of the snapshot. */
    accessibility: (shot: Pick<SkyShot, "appshotId" | "snapshotId">, op: AxOperation, live: Live) =>
      detached(
        {
          type: "execute_action",
          request: {
            action: op.action,
            appshot_id: shot.appshotId,
            snapshot_id: shot.snapshotId,
            element_index: op.elementIndex,
            arguments: op.arguments,
          },
        },
        live,
      ),
    activate: ({ windowId, pid }: SkyWindow, live: Live) =>
      detached(
        {
          type: "activate_window",
          target: { window_id: String(windowId), pid },
          context: context(),
        },
        live,
      ),
    launch: (bundleId: string, live: Live) =>
      detached({ type: "launch_installed_application", bundle_id: bundleId }, live),
  };
}

function settled(outcome: z.infer<typeof outcomeSchema>): SkyOutcome {
  if (outcome.success)
    return { kind: "confirmed", codes: outcome.diagnostics.map(({ code }) => code) };
  return failed(outcome.code, false);
}

function failed(code: string, staleIsBeforeInput: boolean): SkyOutcome {
  if (code === "SnapshotStale" && staleIsBeforeInput) return { kind: "stale", code };
  return { kind: beforeInput.has(code) ? "refused" : "unknown", code };
}
