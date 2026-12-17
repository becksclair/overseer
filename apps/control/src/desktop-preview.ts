import { execFile } from "node:child_process";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { z } from "zod";

const run = promisify(execFile);
/** This app's own window is never the one a request is about. */
export const OVERSEER_APP = "com.heliasar.overseer";
/** Password managers. Their windows are only ever read when the request calls for it. */
export const SECRET_APPS: ReadonlySet<string> = new Set([
  "com.1password.1password",
  "com.apple.Passwords",
  "com.apple.keychainaccess",
  "com.bitwarden.desktop",
]);
const pollMs = 1000;
const timeoutMs = 2000;

/** Untrusted context only. An explicit observation must establish any action target. */
export type DesktopPreviewWindow = Readonly<{
  pid: number;
  windowId: number;
  appId: string;
  ownerName?: string;
  title?: string;
  observedAtMs: number;
}>;

const focused = z.object({
  diagnostics: z.tuple([]),
  window: z.object({
    backend: z.literal("macos-coregraphics"),
    focused: z.literal(true),
    hidden: z.literal(false),
    pid: z.int32().positive(),
    window_id: z
      .string()
      .regex(/^[1-9]\d{0,9}$/)
      .transform(Number)
      .pipe(z.uint32()),
    app_id: z
      .string()
      .trim()
      .min(1)
      .max(255)
      .regex(/^[^\p{Cc}\p{Zl}\p{Zp}]+$/u),
    wm_class: z.string().optional(),
    title: z.string().optional(),
  }),
});

function label(value?: string) {
  return (
    value
      ?.replace(/[\p{Cc}\p{Zl}\p{Zp}]+/gu, " ")
      .trim()
      .slice(0, 256) || undefined
  );
}

function fresh(observedAtMs: number) {
  const age = Date.now() - observedAtMs;
  return age >= 0 && age < pollMs + timeoutMs;
}

function changed(a?: DesktopPreviewWindow, b?: DesktopPreviewWindow) {
  return (
    a?.pid !== b?.pid ||
    a?.windowId !== b?.windowId ||
    a?.appId !== b?.appId ||
    a?.ownerName !== b?.ownerName ||
    a?.title !== b?.title
  );
}

// Sky CUA 0.12.11 reads the live window inventory for focused-window. Desktop
// captures either publish a snapshot (even across sibling windows) or leave files.
async function focusedWindow(home: string, signal: AbortSignal): Promise<unknown> {
  const { stdout } = await run(join(home, ".local/bin/sky-cua-client"), ["focused-window"], {
    env: { HOME: home, TMPDIR: tmpdir(), PATH: "/usr/bin:/bin:/usr/sbin:/sbin" },
    cwd: "/",
    signal,
    timeout: timeoutMs,
    maxBuffer: 256 * 1024,
  });
  return JSON.parse(stdout);
}

type Options = { home?: string; query?: (signal: AbortSignal) => Promise<unknown> };

export function createDesktopPreview({
  home = homedir(),
  query = (signal) => focusedWindow(home, signal),
}: Options = {}) {
  let latestWindow: DesktopPreviewWindow | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let controller: AbortController | undefined;
  let authorized: (() => boolean) | undefined;

  function stop() {
    clearTimeout(timer);
    timer = undefined;
    latestWindow = undefined;
    authorized = undefined;
    controller?.abort();
    controller = undefined;
  }

  function current() {
    try {
      if (authorized?.() === true) return true;
    } catch {
      // Loss of the session is a revocation.
    }
    stop();
    return false;
  }

  async function read(signal: AbortSignal): Promise<DesktopPreviewWindow | undefined> {
    const observedAtMs = Date.now();
    try {
      const response = await query(signal);
      if (signal.aborted || !fresh(observedAtMs)) return;
      const { window } = focused.parse(response);
      return Object.freeze({
        pid: window.pid,
        windowId: window.window_id,
        appId: window.app_id,
        ownerName: label(window.wm_class),
        title: label(window.title),
        observedAtMs,
      });
    } catch {
      // Client errors can contain private titles, paths and diagnostics.
      return undefined;
    }
  }

  /** Replaces any prior run. The listener reads the current value through latest(). */
  function start(isCurrent: () => boolean, onChange?: () => void) {
    stop();
    authorized = isCurrent;
    controller = new AbortController();
    const { signal } = controller;

    async function poll() {
      if (signal.aborted || !current()) return;
      const next = await read(signal);
      if (signal.aborted || !current()) return;
      const notify = changed(latestWindow, next);
      latestWindow = next;
      if (notify && onChange) {
        try {
          await onChange();
        } catch {
          // A listener failure must not expose the observation in an unhandled rejection.
        }
      }
      if (!signal.aborted) timer = setTimeout(poll, pollMs).unref();
    }
    void poll();
  }

  function latest() {
    if (!current()) return;
    if (latestWindow && !fresh(latestWindow.observedAtMs)) latestWindow = undefined;
    return latestWindow;
  }

  return { start, stop, latest };
}
