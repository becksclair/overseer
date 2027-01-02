import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { isDeepStrictEqual, promisify } from "node:util";
import { z } from "zod";
import { isOverseerApp } from "./desktop-preview.ts";
import { resolveSkyCuaSocketPath, skyCuaClient, skyCuaClientEnv } from "./sky-cua-client.ts";
import {
  skyNative,
  SkyRefusal,
  type AxOperation,
  type Live,
  type MacOperation,
  type SkyCause,
  type SkyEffect,
  type SkyElement,
  type SkyMenu,
  type SkyNative,
  type SkyOutcome,
  type SkyScreen,
  type SkyShot,
  type SkyWindow,
} from "./sky-desktop-native.ts";
import { note } from "./diagnostic-note.ts";
import { findLogin, readLogin, type LoginChoice, type SavedLogins } from "./saved-logins.ts";
import {
  elementOperations,
  parseSkyDesktopCall,
  skyDesktopTools,
  type SkyDesktopArguments,
  type SkyDesktopCall,
} from "./sky-desktop-tools.ts";

export type SkyDesktopWindow = {
  pid: number;
  window_id: number;
  app: string;
  bundle_id: string;
  title: string;
  focused: boolean;
  hidden: boolean;
  /** The index of the display it is on. */
  display?: number;
};
/** One whole display and the windows on all of them, front to back. */
export type SkyDesktopScreen = {
  display: number;
  /** Size of `png`, which is this display. */
  width: number;
  height: number;
  displays: { index: number; name?: string; primary: boolean }[];
  /** `box` is left, top, width and height in the picture of the window's own `display`. */
  windows: (SkyDesktopWindow & {
    box?: [number, number, number, number];
    /** The `window_id` of each window in front that overlaps it. Empty when nothing does. */
    covered_by?: number[];
  })[];
  /** Owned by the caller, who erases it after use. */
  png: Uint8Array;
};
export type SkyDesktopElement = {
  id: number;
  role: string;
  label?: string;
  value?: string;
  /** The service captured only an excerpt. Inspection cannot recover the missing text. */
  truncated?: true;
  states?: string[];
  actions?: string[];
  /** Where the selection is in the full value, in UTF-16 code units. Only with select_text. */
  selection?: { offset: number; length: number };
  /** Left, top, width and height in image pixels. */
  box?: [number, number, number, number];
  /** Set when this element belongs to an open menu or popover. */
  layer?: "menu" | "popover";
  /** Listed without actions, selection, box and sometimes value. Its id still works. */
  brief?: true;
  /** Inspection only: the rest of this element's text or actions is on the next page. */
  partial?: true;
  /** Inspection only: the text and actions here follow on from the previous page. */
  continued?: true;
};
export type SkyDesktopObservation = {
  /** The only id the next action accepts. A later observation or action retires it. */
  id: string;
  window: SkyDesktopWindow;
  /** Size of `png`. Points are in exactly these pixels, so never send the model a resized image. */
  width: number;
  height: number;
  elements: SkyDesktopElement[];
  /** Elements left out of the list entirely. `desktop_inspect_elements` reaches them. */
  omitted: number;
  /** Says what the list leaves out, when it leaves anything out. */
  note?: string;
  accessibility: SkyShot["accessibility"];
  /** The service can check presses in this window, so `desktop_press_plan` may use it. */
  canPlan?: true;
  /** Owned by the caller, who erases it after use. */
  png: Uint8Array;
};
/** Steps of one plan by number, from 1. */
export type SkyDesktopPlan = {
  verified: number[];
  /** These may have taken effect. None of them may be repeated. */
  uncertain?: number[];
  /** Why the first step that was not pressed was held back, without any input. */
  stopped?: { step: number; code: string; reason: string };
  notPressed?: number[];
};
/** `window_closed` states only that the window is gone, so its effect stays `changed` or `unknown`. */
export type SkyDesktopProof = {
  kind: "value" | "text" | "state" | "window_focused" | "window_closed" | "app_window";
  /** What the fresh readback showed, at most 200 characters. Untrusted screen text. */
  observed: string;
  /**
   * The call's whole text is now exactly the name in a native save sheet. Take the name from the
   * call, because `observed` can be cut. It does not say that a file was saved, or grant anything.
   */
  fileNameField?: true;
};
export type SkyDesktopMenuCommand = {
  id: number;
  /** Its menu, any submenus and its title, such as "File > Export as PDF…". */
  command: string;
  shortcut?: string;
  /** The mark beside it, usually a check mark for a setting that is on. */
  mark?: string;
  /** The app does not offer it at the moment. */
  disabled?: true;
};
export type SkyDesktopResult =
  /** `omitted` counts every matching window not listed here, skipped ones too. `next` continues. */
  | { kind: "windows"; windows: SkyDesktopWindow[]; omitted: number; next?: number }
  /** More of the newest observation, from memory. `remaining` includes a partial last element. */
  | {
      kind: "elements";
      observationId: string;
      elements: SkyDesktopElement[];
      remaining: number;
      next?: string;
    }
  /** The app's menu bar. `remaining` counts the matching commands after this page. */
  | {
      kind: "menu";
      observationId: string;
      /** The observed window, so it can be looked at again without a new search for it. */
      window: Pick<SkyDesktopWindow, "pid" | "window_id">;
      commands: SkyDesktopMenuCommand[];
      remaining: number;
      next?: number;
      note?: string;
    }
  | {
      kind: "observation";
      observation: SkyDesktopObservation;
      /** Shown windows that overlap the observed one, nearest first. */
      inFront?: SkyDesktopWindow[];
      behind?: SkyDesktopWindow[];
      /** Commands listed for the previous look at this window that its app still has. */
      menuCommands?: SkyDesktopMenuCommand[];
      menuNote?: string;
    }
  | { kind: "screen"; screen: SkyDesktopScreen; omitted: number }
  | {
      kind: "action";
      action: SkyDesktopCall["name"];
      /** The service confirmed every input. It never means the goal was reached. */
      completed: boolean;
      /**
       * - `verified`: `proof` from a fresh readback shows the requested state.
       * - `changed`: the window looks different. The model must judge whether as intended.
       * - `unchanged`: the input was delivered and nothing visible changed.
       * - `unknown`: input may have arrived in part, or no readback was possible.
       */
      effect: "verified" | "changed" | "unchanged" | "unknown";
      proof?: SkyDesktopProof;
      /** The service's code when `completed` is false. */
      code?: string;
      /** Only for `desktop_press_plan`. `effect` is `verified` only when every step was. */
      plan?: SkyDesktopPlan;
      note?: string;
      /** The same button is still visible. This says nothing about an external effect. */
      buttonStillVisible?: true;
      /**
       * The button of this native file panel was pressed, and the window then showed no dialog. It
       * is a hint and never proof: a file may not have been saved or opened, or be another one.
       */
      filePanelSubmitted?: "save" | "open";
      /**
       * What an alert that this input opened says, at most 200 characters. Untrusted screen text.
       * It is kept after the alert is gone, because it often says why the input had no result.
       */
      alertShown?: string;
      /** Only for `desktop_fill_login`: the one used, and any others for the same website. */
      login?: LoginChoice & { others?: LoginChoice[] };
      /** Missing when the window closed or could not be read back. */
      observation?: SkyDesktopObservation;
      /** Windows of the app, when the action opened or closed one. */
      windows?: SkyDesktopWindow[];
      /** How many more there were. `desktop_list_windows` lists them. */
      windowsOmitted?: number;
    }
  /** No input was delivered. */
  | {
      kind: "refused";
      code: string;
      reason: string;
      /** Repeated pre-input refusals for a drag in this window. Cause unknown. */
      repeatedGesture?: true;
      /** The window to bring to the front before this input can run. */
      activate?: { pid: number; window_id: number };
      /** The saved logins to choose from. */
      logins?: LoginChoice[];
      observation?: SkyDesktopObservation;
      windows?: SkyDesktopWindow[];
      /** How many more there were. `desktop_list_windows` lists them. */
      windowsOmitted?: number;
    }
  /** The caller aborted or lost authority. With `dispatched`, input may have taken effect. */
  | { kind: "cancelled"; dispatched: boolean };

export type SkyDesktop = {
  readonly tools: typeof skyDesktopTools;
  /**
   * Independent window lookups overlap. Captures share the service's single newest snapshot
   * and inputs also share focus. Those operations commit in call order. The service rechecks
   * `isCurrent` at each write. Results never include a service message, path or native id.
   */
  invoke(
    name: string,
    args: unknown,
    call: {
      signal?: AbortSignal;
      isCurrent: () => boolean;
      input?: Live["input"];
      /** Host only. Why the service refused an input, before the refusal is returned. */
      onCause?: (cause: SkyCause) => void;
    },
  ): Promise<SkyDesktopResult>;
  /** Does the current handle match? Undefined checks that the service holds no snapshot. */
  isLatest(observationId: string | undefined): boolean;
  /** Host only. A hint for a separate, live Finder check, never a file grant. */
  fileContext?(
    id: string,
    epoch: number,
  ):
    | { kind: "finder"; windowId: number; name: string }
    | { kind: "safari"; originHash: string }
    | undefined;
  /** Another native driver may have changed Finder. */
  invalidate?: () => void;
  /** Withdraws running input and forgets the window. Later calls are cancelled. */
  dispose(): void;
};

type Observed = {
  id: string;
  window: SkyWindow;
  shot: Omit<SkyShot, "png">;
  speechEpoch: number;
  /** Where each cursor handed out for this observation continues. */
  pages: Map<string, Place>;
  /**
   * Read once, so a command keeps its id for as long as this observation holds. Only the ids in
   * `shown` went to the model. `outdated` reads it again for the next list.
   */
  menu?: SkyMenu & { shown: Set<number>; outdated?: true };
};
/** `offset` counts into one element's text and actions, for an element larger than a page. */
type Place = { find?: string; element: number; offset: number };
type ObservedAction = Exclude<
  Extract<SkyDesktopCall, { args: { observation: string } }>,
  {
    name:
      | "desktop_inspect_elements"
      | "desktop_list_menu_commands"
      | "desktop_press_plan"
      | "desktop_fill_login";
  }
>;
type PlannedPress = SkyDesktopArguments<"desktop_press_plan">["steps"][number];
type Expectation = PlannedPress["expect"];
type Step = { input: MacOperation; effect?: SkyEffect } | { accessibility: AxOperation };
/** An input that was sent, with the call and snapshot it was sent for. */
type Sent = {
  call: SkyDesktopCall;
  before: Observed;
  outcome: SkyOutcome;
  delivered: number;
  button?: string;
  /** What the service read back, if it checked the effect. */
  proof?: SkyDesktopProof;
};
type Plan = { steps: Step[] } | { code: string; reason?: string };
type ImageSize = { width: number; height: number };
type Refused = Extract<SkyDesktopResult, { kind: "refused" }>;
type Readback = { observed?: Observed; png?: Uint8Array; windows?: SkyWindow[] };
type Judged = Pick<
  Extract<SkyDesktopResult, { kind: "action" }>,
  | "effect"
  | "proof"
  | "observation"
  | "windows"
  | "windowsOmitted"
  | "buttonStillVisible"
  | "filePanelSubmitted"
  | "alertShown"
  | "note"
>;

/** How often a wait checks whether the owner spoke or the work was called off. */
const WAIT_STEP_MS = 100;
/** A window left alone this long is observed again before input. */
const OBSERVATION_LIFETIME_MS = 120_000;
/** A second look for apps that had not drawn yet. */
const SETTLE_AGAIN_MS = 250;
const MAX_WINDOWS = 100;
/** Bounds the text of one list or page. The number of elements is not bounded. */
const MAX_ELEMENT_CHARS = 16_000;
/** For repeating a menu list with a finished look. A menu is usually read in under 100 ms. */
const MENU_AGAIN_MS = 2_000;
const MAX_LABEL_CHARS = 200;
const MAX_TERMINAL_CHARS = 800;

/** The most elements a window may have for the service to run a sequence in it. */
const MAX_SEQUENCE_ELEMENTS = 96;

const reasons: Record<string, string> = {
  InvalidArguments: "These arguments do not fit the tool.",
  StaleObservation:
    "Something was looked at or changed after this observation. Observe the window you want to act on again, by its pid and window_id, then act on it before you look anywhere else.",
  SnapshotStale: "The window changed since it was observed. Choose again from this observation.",
  AmbiguousApp: "Several windows match. Choose one by pid and window_id.",
  DisplayNotFound: "There is no such display. Choose an index from displays, or omit it.",
  WindowNotFound:
    "No open window matches. For a web page, use the browser's app name or a listed pid and window_id.",
  UnknownCursor: "This cursor does not continue this observation and find. Start without one.",
  UnknownElement: "The observation has no such element.",
  UnknownCommand:
    "No such command was listed for this observation, so nothing was pressed. Call desktop_list_menu_commands with this observation, then use an id from its result.",
  NoSavedLogin: "No saved login fits this page.",
  PageAddressUnknown:
    "The browser did not report the address of this page, so no saved login can be matched to it. Nothing was filled in.",
  NotAPasswordField:
    "This field shows its text, so no password was filled in. Choose the password field. If the page shows the password in it, hide it there first.",
  PlanNotAllowed: "This cannot run as a plan, so nothing was pressed. Use single steps instead.",
  ButtonDeliveryUncertain:
    "The service did not confirm delivery. This press may already have taken effect. Do not repeat it or switch input methods. Check for the result and explain what remains uncertain.",
  ButtonAlreadyPressed:
    "That button was already pressed in this window. This repeat was not sent. Check the actual result instead, including the browser’s downloads or Finder for an export. A visible button or an empty destination does not show the first attempt failed.",
  ElementNotVisible: "The element has no visible part in the image. Scroll it into view.",
  PointOutsideImage: "The point lies outside the observed image.",
  ActionRequiresPhysicalInput:
    "That input was refused. Check the current target before choosing another way to interact.",
  ActionUnsupportedForEnvironment: "This element does not offer that operation.",
  PermissionRequired:
    process.platform === "linux"
      ? "The desktop session has not granted the desktop service the permission this needs."
      : "macOS has not granted the desktop service the permission this needs.",
  MacosAppLaunchDisabled: "The owner has not enabled opening apps in the desktop service.",
  ApplicationNotFound: "No installed app has this ID.",
  ApplicationUnsupported:
    "This app has no window of its own to open, for example a terminal program.",
  ApplicationAmbiguous:
    "Nothing was started, because more than one app could be meant. An open window may already be the right one, so look at the open windows.",
  ApplicationLaunchFailed: "The system could not start this app.",
  ApplicationLaunchUncertain:
    "The system did not confirm the start in time. The app may still open, so look at the open windows before opening it again.",
  ApplicationWindowMissing:
    "The app was started, but no window of its own has appeared yet. Look at the open windows before opening it again.",
  DesktopBusy: "Another desktop request is running.",
  InvalidRequest: "The desktop service does not accept this input.",
  AccessibilityCoverageLimited:
    "The service could not tell this window or its dialog apart from others, so it sent nothing. Bring the window to the front, then act on the new observation.",
};
/** The dialog may be the very thing to use. Keys reach it only once its window is in front. */
const dialogBehind =
  "This window is behind another one, so nothing was sent to it or its dialog. If a separate dialog window is in front, use that one first. Otherwise call desktop_activate_window with the pid and window_id in activate, then repeat the input on the new observation.";
/** More useful than the code alone. Each says what to check next, and that nothing was sent. */
const causeReasons: Record<SkyCause, string> = {
  covered:
    "Something covers that point, so nothing was sent. List the windows and deal with the one in front, or choose a point that is not covered.",
  path: "Something is in the way of that path, so nothing was sent. Look for a dialog, panel or window in front of it before trying other coordinates.",
  dialog:
    "A dialog blocks that control, so nothing was sent. Observe again and deal with the dialog first.",
  front:
    "The window did not stay in front, so nothing was sent. Call desktop_activate_window with the pid and window_id in activate, then act on the new observation.",
  page: "In a covered page, both points must lie inside one visible document. Nothing was sent. Use desktop_activate_window, then act on the new observation.",
  element:
    "This control did not accept that operation through Accessibility, so nothing was sent. Choose another operation from its actions.",
  protected:
    "This is a password field, or one that the service could not confirm is unprotected, so nothing was sent. Showing its text does not change that. Do not try another input method. Ask the owner to enter it.",
  modifier:
    "Secure input is on, as it is while a password field has the keyboard, or a modifier key is held down. Nothing was sent. If a password field is focused, only the owner can enter it, and showing its text does not change that. Otherwise ask them to release the key or finish the secure entry.",
  shortcut:
    "The app does not offer this shortcut as one enabled menu command, so nothing was sent. Find the command with desktop_list_menu_commands.",
  selection:
    "The text selection changed, so nothing was sent. Observe again and click once in the text to leave a single insertion point.",
  focus:
    "The keyboard focus moved or is not in this window, so nothing was sent. Observe again and focus the field before typing.",
  range:
    "The offset and length must cover whole characters inside this element's full value, counted in UTF-16 code units. Nothing was sent.",
  occupied:
    "Something else is now at that point, so nothing was sent. Observe again and choose from what is there.",
  evidence:
    "This control does not report the expected result, so nothing was sent. Observe again, then repeat the press without expect and judge it from the new observation.",
  menu: "The app's menus changed after they were listed, so nothing was pressed. List them again and choose from the new list.",
  command:
    "The app does not offer this command at the moment, so nothing was pressed. It may need a selection, an open document or another state first.",
};
/**
 * Looking again would not help. The input would reach something other than what was observed, even
 * if the window looks the same, or its result can never be checked.
 */
const notRetried = new Set<SkyCause | undefined>([
  "evidence",
  "focus",
  "menu",
  "occupied",
  "protected",
  "selection",
]);
const unavailable = "The desktop service could not do this.";
const badKey =
  "The desktop service does not know this key or chord. Join key names with +, with at most one " +
  "key that is not a modifier.";
const namedTextSelection =
  "Nothing was sent. Use the select_text operation with an offset and a length for this.";
const quietKey =
  "Every key was delivered, and no visible change followed. Some shortcuts never show one, and " +
  "others take longer. Observe again before repeating it.";
const quietCommand =
  "The app accepted the command, and no visible change followed. Some commands never show one, and " +
  "others take longer. Check its result before repeating it.";
const noMenus = "The desktop service cannot read this app's menu bar.";
const unfocusedInput =
  "The input went to a window that is not focused, and nothing visible changed. A covered page can " +
  "show an effect late. Observe again and check the result before repeating it.";

/**
 * The native desktop through the installed sky-cua service, or nothing when it is not
 * installed. It decides nothing about authority: offer `tools`, and call `invoke`, only while the
 * owner's grant holds, and let `isCurrent` say so.
 */
export function createSkyDesktop(
  env: NodeJS.ProcessEnv,
  ownHome = env.HOME ?? homedir(),
  { browser, logins }: { browser?: string | undefined; logins?: SavedLogins | undefined } = {},
): SkyDesktop | undefined {
  const native = installedService(env, ownHome);
  // Only a Mac has one menu bar outside the windows.
  return native && skyDesktop(native, { menus: process.platform === "darwin", browser, logins });
}

/** Opens an installed app outside a desktop task, or finds it running. False means nothing was started. */
export async function openInstalledApp(id: string, env = process.env) {
  // The service limits how long a launch takes.
  const opened = await installedService(env)?.launch(id, {
    signal: new AbortController().signal,
    isCurrent: () => true,
  });
  // An app that was slow to confirm or to show its window may still be on its way.
  return opened?.kind === "confirmed" || opened?.kind === "unknown";
}

function installedService(env: NodeJS.ProcessEnv, ownHome = env.HOME ?? homedir()) {
  const { path: client, home, isInstalled } = skyCuaClient(env, ownHome);
  if (!isInstalled) return;
  const socket = resolveSkyCuaSocketPath(env, home);
  return skyNative(socket, async (signal) => {
    // The installed client starts the signed service. No permission prompt and no setup.
    const { stdout } = await promisify(execFile)(client, ["health"], {
      env: skyCuaClientEnv(home, env),
      cwd: "/",
      signal,
      timeout: 25_000,
      maxBuffer: 256 * 1024,
    });
    z.object({ ok: z.literal(true), service_socket: z.literal(socket) }).parse(JSON.parse(stdout));
  });
}

export function skyDesktop(
  native: SkyNative,
  {
    settleAgainMs = SETTLE_AGAIN_MS,
    menus = true,
    browser,
    logins,
  }: {
    settleAgainMs?: number;
    menus?: boolean;
    browser?: string | undefined;
    logins?: SavedLogins | undefined;
  } = {},
): SkyDesktop {
  const session = randomUUID().slice(0, 8);
  const ended = new AbortController();
  let sequence = 0;
  let written = Promise.resolve();
  let captured = written;
  let idle = written;
  let listing = 0;
  /** The service's newest snapshot. Other observed windows stay in `byWindow` and rebase on act. */
  let latest: Observed | undefined;
  const byWindow = new Map<string, { observed: Observed; expiry: ReturnType<typeof setTimeout> }>();
  let selected: SkyWindow | undefined;
  let refusedGesture: string | undefined;
  // Only fingerprints of attempted inputs in this task, never the field contents.
  const pressed = new Map<string, "confirmed" | "uncertain">();
  /** Windows in the last listing, to notice what an action opens or closes. */
  let known = new Set<number>();

  async function list(live: Live) {
    const ticket = ++listing;
    const windows = await native.listWindows(live);
    // A slow older reply must not replace the baseline used for the next input.
    if (ticket === listing) known = new Set(windows.map(({ windowId }) => windowId));
    return windows;
  }

  function publish(window: SkyWindow, { png, ...shot }: SkyShot, speechEpoch: number) {
    const observed = {
      id: `${session}-${++sequence}`,
      window,
      shot,
      speechEpoch,
      pages: new Map(),
    };
    keep(observed);
    return { observed, png };
  }

  function findObservation(id: string): Observed | undefined {
    for (const { observed } of byWindow.values()) {
      if (observed.id === id) return observed;
    }
  }

  function keep(observed: Observed | undefined) {
    if (!observed) {
      for (const entry of byWindow.values()) clearTimeout(entry.expiry);
      byWindow.clear();
      latest = undefined;
      return;
    }
    const key = windowKey(observed.window);
    const previous = byWindow.get(key);
    if (previous) clearTimeout(previous.expiry);
    latest = observed;
    selected = observed.window;
    const expiry = setTimeout(() => {
      const current = byWindow.get(key);
      if (current?.observed === observed) byWindow.delete(key);
      if (latest === observed) latest = undefined;
    }, OBSERVATION_LIFETIME_MS);
    expiry.unref();
    byWindow.set(key, { observed, expiry });
  }

  async function see(window: SkyWindow, live: Live) {
    const speechEpoch = live.input?.speechEpoch() ?? 0;
    const shot = await native.capture(window, live);
    if (isLive(live)) return publish(window, shot, speechEpoch);
    shot.png.fill(0);
    throw new Error("cancelled");
  }

  async function observe(
    args: SkyDesktopArguments<"desktop_observe">,
    live: Live,
    previous: Promise<void>,
  ) {
    if (args.wait_seconds) {
      await previous;
      await pause(args.wait_seconds * 1_000, live);
      if (!isLive(live)) return cancelled(false);
    }
    const windows = await list(live);
    await previous;
    if (!isLive(live)) return cancelled(false);
    const found = choose(windows, args, selected);
    if ("code" in found) return refused(found.code, attached(found.windows));
    const earlier = latest;
    const { observed, png } = await see(found.window, live);
    const menu = await listAgain(observed, earlier, live);
    if (!isLive(live)) {
      png.fill(0);
      return cancelled(false);
    }
    return {
      kind: "observation" as const,
      observation: view(observed, png, args.find),
      ...around(windows, found.window),
      ...menu,
    };
  }

  /** Reads the commands she already chose from again, so another look does not take them away. */
  async function listAgain(observed: Observed, earlier: Observed | undefined, live: Live) {
    const { window, shot } = observed;
    if (!earlier?.menu?.shown.size || windowKey(earlier.window) !== windowKey(window)) return;
    if (!shot.capabilities.has("mac.menu.v1")) return;
    const { commands, shown } = earlier.menu;
    const listed = new Set([...shown].map((id) => commands[id]!.path.join(" > ")));
    // The look itself succeeded, so a slow or refused menu must not hold it up.
    const signal = AbortSignal.any([live.signal, AbortSignal.timeout(MENU_AGAIN_MS)]);
    const menu = await native.menu(window, shot, { ...live, signal }).catch(() => undefined);
    if (!menu)
      return {
        menuNote: "The menu commands listed before could not be read again. List them again.",
      };
    const rows = menuRows(menu).filter(({ command }) => listed.has(command));
    const page = pageRows(rows, menu);
    observed.menu = {
      ...menu,
      shown: new Set(page.commands.map(({ id }) => id)),
      // She did not ask for this list, so a request for one can try to get all of it.
      ...(!menu.complete && { outdated: true }),
    };
    const gone = listed.size - new Set(rows.map(({ command }) => command)).size;
    const menuNote = [
      gone > 0 &&
        (menu.complete
          ? `Menu commands listed before that are gone or have another title now: ${gone}.`
          : `Menu commands listed before that this read did not find: ${gone}. They may still exist.`),
      page.remaining > 0 &&
        `Commands listed before that are not repeated here: ${page.remaining}. List them again to use one.`,
      (page.commands.length > 0 || !menu.complete) && page.note,
    ]
      .filter(Boolean)
      .join(" ");
    return {
      ...(page.commands.length && { menuCommands: page.commands }),
      ...(menuNote && { menuNote }),
    };
  }

  /** A picture of everything, which no input can be aimed at. */
  async function look(
    { display }: SkyDesktopArguments<"desktop_look">,
    live: Live,
    previous: Promise<void>,
  ): Promise<SkyDesktopResult> {
    const windows = await list(live);
    await previous;
    if (!isLive(live)) return cancelled(false);
    const front = windows.find((window) => !window.hidden && !isOverseerApp(window.appId));
    const index = display ?? front?.display ?? 0;
    // The service keeps only its newest capture, so an earlier observation can take no more input.
    keep(undefined);
    const screen = await native.screen(index, live).catch((error: unknown) => {
      if (error instanceof SkyRefusal && error.code === "InvalidRequest" && isLive(live))
        return undefined;
      throw error;
    });
    if (!screen) return refused("DisplayNotFound");
    if (!isLive(live)) {
      screen.png.fill(0);
      return cancelled(false);
    }
    const { png, width, height, displays } = screen;
    return {
      kind: "screen",
      omitted: Math.max(0, windows.length - MAX_WINDOWS),
      screen: {
        display: index,
        width,
        height,
        displays: displays.map(({ index: at, name, primary }) => ({
          index: at,
          name: name ? clip(name) : undefined,
          primary,
        })),
        windows: windows.slice(0, MAX_WINDOWS).map((window, at) =>
          Object.assign(describe(window), {
            ...(window.display === index &&
              window.bounds && {
                box: boxIn(window.bounds, screen),
                covered_by: windows
                  .slice(0, at)
                  .filter((above) => !above.hidden && overlap(above.bounds, window.bounds))
                  .map(({ windowId }) => windowId),
              }),
          }),
        ),
        png,
      },
    };
  }

  /** Reads on in the capture already held, so it asks nothing of the service and spends nothing. */
  async function inspect(
    { observation, find, cursor }: SkyDesktopArguments<"desktop_inspect_elements">,
    live: Live,
  ): Promise<SkyDesktopResult> {
    if (!(await inputGrant(live))) return cancelled(false);
    const held = findObservation(observation);
    if (!held) return refused("StaleObservation");
    const place = cursor ? held.pages.get(cursor) : { find, element: 0, offset: 0 };
    if (!place || (find && find !== place.find)) return refused("UnknownCursor");

    const { next, ...page } = pageElements(held.shot, place);
    if (!next) return { kind: "elements", observationId: observation, ...page };
    const token = `${observation}.${Bun.hash(JSON.stringify(next)).toString(36)}`;
    held.pages.set(token, next);
    return { kind: "elements", observationId: observation, ...page, next: token };
  }

  /** Lists the menu bar behind the newest observation, and leaves that observation usable. */
  async function listMenu(
    { observation, find, skip }: SkyDesktopArguments<"desktop_list_menu_commands">,
    live: Live,
  ): Promise<SkyDesktopResult> {
    const held = findObservation(observation);
    // The service reads menus only for its newest snapshot, as it does for input.
    if (!held || held !== latest) return refused("StaleObservation");
    const { window, shot } = held;
    if (!shot.capabilities.has("mac.menu.v1"))
      return refused("ActionUnsupportedForEnvironment", { reason: noMenus });
    try {
      if (!held.menu || held.menu.outdated)
        held.menu = { ...(await native.menu(window, shot, live)), shown: new Set() };
    } catch (error) {
      if (!(error instanceof SkyRefusal)) throw error;
      if (error.code === "SnapshotStale") return refused("StaleObservation");
      if (error.code === "ActionUnsupportedForEnvironment")
        return refused(error.code, { reason: noMenus });
      throw error;
    }
    if (!isLive(live)) return cancelled(false);
    const page = pageMenu(held.menu, find, skip ?? 0);
    for (const { id } of page.commands) held.menu.shown.add(id);
    const { pid, windowId } = window;
    return {
      kind: "menu",
      observationId: observation,
      window: { pid, window_id: windowId },
      ...page,
    };
  }

  async function act(
    call: ObservedAction,
    live: Live,
    onCause?: (cause: SkyCause) => void,
  ): Promise<SkyDesktopResult> {
    const sent = await send(call, live, onCause);
    return "outcome" in sent ? settle(sent, live) : sent;
  }

  /** Delivers the input, or says why nothing more was sent. */
  async function send(
    call: ObservedAction,
    live: Live,
    onCause?: (cause: SkyCause) => void,
  ): Promise<SkyDesktopResult | Sent> {
    const before = findObservation(call.args.observation);
    if (!before) return refused("StaleObservation");
    const chosen = planned(call, before);
    if ("code" in chosen)
      return refused(chosen.code, chosen.reason ? { reason: chosen.reason } : {});
    let plan = chosen;
    let button = buttonKey(call, before);
    const spent = spentPress(call, button);
    if (spent) return refused(spent);

    let serviceCurrent = before === latest;
    // From here the observation is spent, whatever happens to this action.
    keep(undefined);
    let outcome: SkyOutcome = { kind: "not_sent" };
    /** The newest snapshot, and the same call with its element numbers. */
    let base = before;
    let aimed = call;
    let delivered = 0;
    let rebased = false;
    for (let index = 0; index < plan.steps.length;) {
      const step = plan.steps[index]!;
      const issued = await inputGrant(live);
      if (!issued) return cancelled(delivered > 0);
      // Another client (or observing another window) can retire the service snapshot. A speech
      // hold can leave it current in the service even though the window changed while talking.
      if (serviceCurrent && base.speechEpoch === (live.input?.speechEpoch() ?? 0)) {
        outcome =
          "input" in step
            ? await native.input(base.window, base.shot, step.input, issued, step.effect)
            : await native.accessibility(base.shot, step.accessibility, issued);
        if (outcome.kind === "confirmed") {
          delivered = ++index;
          continue;
        }
        if (outcome.kind !== "stale" || delivered || rebased) break;
        if (notRetried.has(outcome.cause)) break;
        rebased = true;
      } else if (!serviceCurrent) {
        rebased = true;
      }
      // After a partial delivery even losing the window is not a refusal.
      const fresh = await see(before.window, live).catch((error) => {
        if (!delivered) throw error;
        return undefined;
      });
      if (!fresh) {
        if (!isLive(live)) return cancelled(true);
        return { kind: "action", action: call.name, completed: false, effect: "unknown" };
      }
      const identical = sameScreen(before.shot, fresh.observed.shot);
      // Only the first input may follow its control. A partial one may have changed the rest.
      const moved = identical || delivered ? undefined : recheck(call, before, fresh.observed);
      if (!identical && !moved) {
        const observation = view(fresh.observed, fresh.png);
        if (delivered)
          return {
            kind: "action",
            action: call.name,
            completed: false,
            effect: "unknown",
            observation,
          };
        if ("cause" in outcome && outcome.cause) onCause?.(outcome.cause);
        return refused("SnapshotStale", { observation });
      }
      base = fresh.observed;
      serviceCurrent = true;
      aimed = moved?.call ?? call;
      // A screen that went back to how it was has its old element numbers again.
      plan = moved?.plan ?? chosen;
      button = buttonKey(aimed, base);
      const repeated = spentPress(aimed, button);
      if (repeated && !delivered) return refused(repeated, { observation: view(base, fresh.png) });
      fresh.png.fill(0);
      keep(undefined);
    }

    if (!isLive(live)) return cancelled(delivered > 0 || outcome.kind === "unknown");
    if (!delivered && outcome.kind === "not_sent") return refused("ServiceUnavailable");
    const because = "cause" in outcome && outcome.cause;
    const behind = because === "dialog" && !base.window.focused;
    // The next reply sees only this refusal, so it has to name the window itself.
    const { pid, windowId } = base.window;
    const reason = because
      ? {
          reason: behind ? dialogBehind : causeReasons[because],
          ...((behind || because === "front") && { activate: { pid, window_id: windowId } }),
        }
      : {};
    if (because && !delivered && outcome.kind !== "unknown") onCause?.(because);
    // The window looks the same, so another observation would not clear the path either.
    if (outcome.kind === "stale" && because === "path")
      outcome = { kind: "refused", code: "ActionRequiresPhysicalInput" };
    // Only the menus changed. The observation still holds, so they can be listed again for it.
    if (outcome.kind === "stale" && because === "menu")
      outcome = { kind: "refused", code: "SnapshotStale" };
    if (!delivered && outcome.kind === "stale") return refused("StaleObservation", reason);
    if (!delivered && outcome.kind === "refused" && aimed !== call) {
      // The model chose from another screen, whose element numbers may not hold here.
      const seen = await see(base.window, live).catch(() => undefined);
      if (!isLive(live)) return cancelled(false);
      return refused(outcome.code, {
        ...reason,
        ...(seen && { observation: view(seen.observed, seen.png) }),
      });
    }
    if (!delivered && outcome.kind === "refused") {
      // The service kept its snapshot, so the model may correct the action.
      const menu = because === "menu" ? undefined : before.menu;
      if (menu && because === "command") menu.outdated = true;
      keep({ ...base, id: before.id, pages: before.pages, menu });
      if (call.name === "desktop_drag" || call.name === "desktop_draw") {
        // Both issue native drags. A fresh capture, changing coordinates or
        // refocusing the same window doesn't by itself resolve an obstruction.
        const target = JSON.stringify([base.window.appId, pid, windowId, outcome.code]);
        const repeated = refusedGesture === target;
        refusedGesture = target;
        return refused(outcome.code, {
          ...reason,
          ...(repeated && { repeatedGesture: true }),
        });
      }
      const unknownKey = call.name === "desktop_press_key" && outcome.code === "InvalidRequest";
      return refused(outcome.code, unknownKey ? { reason: badKey } : reason);
    }

    refusedGesture = undefined;
    const [step] = plan.steps;
    const proof =
      outcome.kind === "confirmed" && outcome.verified && step && "input" in step && step.effect
        ? receiptProof(step.effect)
        : undefined;
    return { call: aimed, before: base, outcome, delivered, button, proof };
  }

  /**
   * Puts one value of a saved login into its field. The value goes from the password manager to the
   * service and nowhere else. The field and the address are read again right before it is sent.
   */
  async function fillLogin(
    call: Extract<SkyDesktopCall, { name: "desktop_fill_login" }>,
    live: Live,
  ): Promise<SkyDesktopResult> {
    const { observation, element, field, login: wanted } = call.args;
    const before = findObservation(observation);
    if (!before || !logins) return refused(logins ? "StaleObservation" : "InvalidArguments");
    const target = before.shot.elements[element];
    if (!target) return refused("UnknownElement");
    // Anywhere else it would stand on the screen in plain text.
    if (field === "password" && !isPasswordField(target)) return refused("NotAPasswordField");

    // Reading the address retires the snapshot in the service. The next input takes a new one.
    latest = undefined;
    const address = await native.pageAddress(before.window, live);
    if (!isLive(live)) return cancelled(false);
    if (!address) return refused("PageAddressUnknown");
    const found = await findLogin(logins, address, wanted);
    if (found.kind === "refused")
      return refused("NoSavedLogin", {
        reason: found.reason,
        ...(found.logins && { logins: found.logins }),
      });
    const { id, title, vault } = found.login;
    const read = await readLogin(logins, found.login, field);
    if (!("value" in read)) return refused("NoSavedLogin", { reason: read.reason });

    keep(undefined);
    const focusing = await inputGrant(live);
    if (!focusing) return cancelled(false);
    const first = await see(before.window, focusing);
    const seen = sameLoginField(target, first.observed.shot);
    if (!seen) return refused("SnapshotStale", { observation: view(first.observed, first.png) });
    first.png.fill(0);
    const focused = await native.accessibility(
      first.observed.shot,
      { action: elementOperations.focus, elementIndex: seen.element_index, arguments: {} },
      focusing,
    );
    if (!isLive(live)) return cancelled(focused.kind !== "not_sent");
    if (focused.kind !== "confirmed")
      return refused("code" in focused ? focused.code : "ServiceUnavailable");

    const issued = await inputGrant(live);
    if (!issued) return cancelled(false);
    const now = await native.pageAddress(before.window, issued);
    const ready = await see(before.window, issued);
    const spot = sameLoginField(target, ready.observed.shot);
    const isElsewhere =
      spot &&
      !hasFocus(spot) &&
      ready.observed.shot.elements.some((e) => hasFocus(e) && /text|entry|combo/iu.test(e.role));
    if (!spot || isElsewhere || !now || URL.parse(now)?.origin !== URL.parse(address)?.origin)
      return refused("SnapshotStale", { observation: view(ready.observed, ready.png) });
    ready.png.fill(0);
    keep(undefined);

    const { window, shot } = ready.observed;
    const at = { element_index: spot.element_index };
    let delivered = 0;
    let outcome = await native.input(
      window,
      shot,
      { kind: "press_key", key: "Ctrl+A", ...at },
      issued,
    );
    if (outcome.kind === "confirmed") {
      delivered++;
      outcome = await native.input(
        window,
        shot,
        { kind: "type_text", text: read.value, ...at },
        issued,
      );
      if (outcome.kind === "confirmed") delivered++;
    }
    if (!isLive(live)) return cancelled(delivered > 0 || outcome.kind === "unknown");
    if (!delivered && outcome.kind !== "unknown")
      return refused("code" in outcome ? outcome.code : "ServiceUnavailable");
    const settled = await settle({ call, before: ready.observed, outcome, delivered }, live);
    if (settled.kind !== "action") return settled;
    const { others } = found;
    return { ...settled, login: { id, title, vault, ...(others.length && { others }) } };
  }

  /** Reads the window back after an input, and reports what became of it. */
  async function settle(sent: Sent, live: Live): Promise<SkyDesktopResult> {
    const { call, outcome, button } = sent;
    const completed = outcome.kind === "confirmed";
    const judged = await judge(call, sent.before, completed, live, sent.proof);
    if (!isLive(live)) {
      judged.observation?.png.fill(0);
      keep(undefined);
      return cancelled(true);
    }
    if (
      button &&
      (!completed || judged.buttonStillVisible || (!judged.observation && !judged.proof))
    ) {
      pressed.set(button, completed ? "confirmed" : "uncertain");
    }
    const codes = "codes" in outcome ? outcome.codes : [];
    if (
      call.name === "desktop_press_key" &&
      codes.includes("ShortcutEffectVerified") &&
      judged.effect !== "unknown" &&
      !judged.proof
    ) {
      // The service read the editor's selection back. The image need not show it.
      judged.effect = "verified";
      judged.proof = { kind: "state", observed: "text selection" };
    }
    // The service can lose sight of a value that did arrive. Reading exactly that value in the field
    // settles it, and a write still on its way could only set the same value again.
    const holds =
      outcome.kind === "unknown" &&
      call.name === "desktop_set_value" &&
      judged.proof?.kind === "value";
    const quiet = judged.effect === "unchanged" && !judged.windows && !judged.note;
    const quietNote =
      call.name === "desktop_press_key"
        ? quietKey
        : call.name === "desktop_press_menu_command"
          ? quietCommand
          : codes.includes("ProcessTargetedInput") && unfocusedInput;
    return {
      kind: "action" as const,
      action: call.name,
      completed: completed || holds,
      ...judged,
      ...("code" in outcome && !holds && { code: outcome.code }),
      ...(quiet && quietNote && { note: quietNote }),
      ...(codes.includes("ScrollBoundaryReached") && {
        note: "This area cannot scroll further in that direction.",
      }),
    };
  }

  /** Why this button must not be pressed again, if it was already. */
  function spentPress({ args }: ObservedAction, button: string | undefined) {
    const previous = button && pressed.get(button);
    if (previous === "uncertain") return "ButtonDeliveryUncertain";
    if (previous === "confirmed" && !("repeat_for" in args && args.repeat_for))
      return "ButtonAlreadyPressed";
  }

  /**
   * Presses the steps in order and stops at the first that is not verified. The speech hold and the
   * grant are checked before every press. Between presses it looks again, for itself only.
   */
  async function pressPlan(
    { args: { observation, steps } }: Extract<SkyDesktopCall, { name: "desktop_press_plan" }>,
    live: Live,
    onCause?: (cause: SkyCause) => void,
  ): Promise<SkyDesktopResult> {
    const before = findObservation(observation);
    if (!before) return refused("StaleObservation");
    const denied = planDenied(steps, before);
    if (denied) return refused("PlanNotAllowed", { reason: denied });

    const together = await pressSequence(steps, before, live);
    if (together && "kind" in together) return together;
    let done = together?.verified ?? 0;
    let last = together?.last;
    let uncertain = together?.uncertain ?? [];
    let stopped: Refused | undefined;
    while (done < steps.length && !uncertain.length) {
      let step: PlannedPress | undefined = steps[done]!;
      let seen = before;
      if (together || last) {
        const fresh = await see(before.window, live).catch(() => undefined);
        if (!isLive(live)) {
          fresh?.png.fill(0);
          return cancelled(!!last);
        }
        step = fresh && followed(steps, done, before, fresh.observed);
        if (!fresh || !step) {
          stopped = fresh
            ? refused("SnapshotStale", { observation: view(fresh.observed, fresh.png) })
            : refused("ServiceUnavailable");
          break;
        }
        fresh.png.fill(0);
        seen = fresh.observed;
      }
      const sent = await send(pressOf(step, seen), live, last ? undefined : onCause).catch(
        (error) => {
          // A failed recheck sent nothing, but it must not hide the presses before it.
          if (!last) throw error;
          if (!isLive(live)) return cancelled(true);
          return refused(error instanceof SkyRefusal ? error.code : "ServiceUnavailable");
        },
      );
      if (!("outcome" in sent)) {
        if (sent.kind === "cancelled") return cancelled(!!last || sent.dispatched);
        if (sent.kind !== "refused") return sent;
        stopped = sent;
        break;
      }
      last = sent;
      if (sent.proof) done++;
      else uncertain = [done];
    }
    if (!last) {
      if (!together || stopped!.observation) return stopped!;
      // The model never saw the snapshot that this was refused on.
      const { observed, png } = await readBack(before.window, live);
      return { ...stopped!, ...(observed && png && { observation: view(observed, png) }) };
    }

    const numbers = steps.map((_, index) => index + 1);
    const notPressed = numbers.slice(done + uncertain.length);
    const plan: SkyDesktopPlan = {
      verified: numbers.slice(0, done),
      ...(uncertain.length && { uncertain: uncertain.map((index) => index + 1) }),
      ...(stopped && { stopped: { step: done + 1, code: stopped.code, reason: stopped.reason } }),
      ...(notPressed.length && { notPressed }),
    };
    const shown = { kind: "action" as const, action: "desktop_press_plan" as const, plan };
    if (stopped?.observation)
      return { ...shown, completed: true, effect: "changed", observation: stopped.observation };
    const settled = await settle(last, live);
    if (settled.kind !== "action") return settled;
    const { proof, ...result } = settled;
    if (!uncertain.length && !stopped) return { ...settled, ...shown };
    return {
      ...result,
      ...shown,
      completed: !uncertain.length,
      effect: uncertain.length || !result.observation ? "unknown" : "changed",
      ...(proof?.kind === "window_closed" && { proof }),
      ...(uncertain.length && { note: reasons.ButtonDeliveryUncertain }),
    };
  }

  /** One request for the whole plan, where the service allows it. Undefined when it was not tried. */
  async function pressSequence(steps: PlannedPress[], before: Observed, live: Live) {
    if (before !== latest) return;
    const titles = sequenceOf(steps, before);
    if (!titles) return;
    const { window, shot } = before;
    // Each press is remembered under the title it was made at.
    const buttons = steps.map((step, index) =>
      buttonKey(pressOf(step, before), {
        ...before,
        shot: { ...shot, title: titles[index - 1]?.title ?? shot.title },
      }),
    );
    if (buttons.some((button) => button && pressed.has(button))) return;
    const issued = await inputGrant(live);
    if (!issued) return cancelled(false);
    if (before.speechEpoch !== (live.input?.speechEpoch() ?? 0)) return;

    keep(undefined);
    const {
      verified,
      uncertain,
      code = "Unknown",
    } = await native.sequence(window, shot, titles, issued);
    if (!isLive(live)) return cancelled(verified > 0 || uncertain.length > 0);
    for (const index of uncertain) {
      const button = buttons[index];
      if (button) pressed.set(button, "uncertain");
    }
    const at = uncertain[0] ?? verified - 1;
    const last: Sent | undefined = steps[at] && {
      call: pressOf(steps[at], before),
      before,
      delivered: 1,
      ...(uncertain.length
        ? { outcome: { kind: "unknown", code } }
        : { outcome: { kind: "confirmed", codes: [] }, proof: titleProof }),
    };
    return { verified, uncertain, last };
  }

  /** Reads the window back until it shows an effect, at most twice. */
  async function judge(
    call: SkyDesktopCall,
    before: Observed,
    completed: boolean,
    live: Live,
    /** The service already checked the effect, so one look is enough. */
    receipt?: SkyDesktopProof,
  ): Promise<Judged> {
    const knownBefore = known;
    let last = await readBack(before.window, live);
    let proof =
      receipt ?? (last.observed && prove(call, before.shot, last.observed.shot, before.window));
    // A new title means the window now shows something else, which may not have drawn yet.
    if (
      last.observed &&
      !proof &&
      (wantsProof(call) ||
        last.observed.shot.title !== before.shot.title ||
        sameScreen(before.shot, last.observed.shot))
    ) {
      await Bun.sleep(settleAgainMs);
      if (isLive(live)) {
        const again = await readBack(before.window, live);
        last.png?.fill(0);
        last = again;
        proof = last.observed && prove(call, before.shot, last.observed.shot, before.window);
      }
    }

    const siblings = last.windows?.filter(({ pid }) => pid === before.window.pid);
    const open = last.windows?.some((window) => sameWindow(window, before.window));
    const observation = last.observed && last.png ? view(last.observed, last.png) : undefined;
    const listed =
      siblings && (!open || siblings.some(({ windowId }) => !knownBefore.has(windowId)));
    const alert = last.observed && openedAlert(before.shot, last.observed.shot);
    const extra = {
      ...(observation && { observation }),
      ...(alert && { alertShown: alert }),
      ...(listed && attached(siblings)),
    };
    if (open === false)
      return {
        ...extra,
        effect: completed ? "changed" : "unknown",
        proof: { kind: "window_closed", observed: "The window is no longer open." },
      };
    if (proof) return { ...extra, effect: "verified", proof };
    if (!completed || !last.observed) return { ...extra, effect: "unknown" };
    const submitted = open ? submittedPanel(call, before, last.observed) : undefined;
    return {
      ...extra,
      effect: sameScreen(before.shot, last.observed.shot) ? "unchanged" : "changed",
      ...(submitted && { filePanelSubmitted: submitted }),
      ...(!listed &&
        buttonRemains(call, before.shot, last.observed.shot) && {
          buttonStillVisible: true,
          note: "The input was delivered. A button can stay visible even when a download, save or other action has already started. Check the actual result elsewhere before pressing it again. For a browser download, check the browser's downloads or Finder.",
        }),
    };
  }

  async function readBack(target: SkyWindow, live: Live): Promise<Readback> {
    const windows = await list(live).catch(() => undefined);
    const window = windows?.find((candidate) => sameWindow(candidate, target));
    if (windows && !window) return { windows };
    const seen = await see(window ?? target, live).catch(() => undefined);
    return { ...(windows && { windows }), ...seen };
  }

  /** Activation and launch act on an app rather than on an observation. */
  async function bring(
    call: Extract<SkyDesktopCall, { name: "desktop_activate_window" | "desktop_launch_app" }>,
    live: Live,
    onCause?: (cause: SkyCause) => void,
  ) {
    const issued = await inputGrant(live);
    if (!issued) return cancelled(false);
    const launch = call.name === "desktop_launch_app";
    const target = launch
      ? undefined
      : (await list(issued)).find(
          ({ pid, windowId }) => pid === call.args.pid && windowId === call.args.window_id,
        );
    if (!launch && !target) return refused("WindowNotFound");

    keep(undefined);
    const outcome = launch
      ? await native.launch(call.args.bundle_id, issued)
      : await native.activate(target!, issued);
    if (!isLive(live)) return cancelled(outcome.kind === "confirmed" || outcome.kind === "unknown");
    if (outcome.kind === "not_sent") return refused("ServiceUnavailable");
    if (outcome.kind === "refused" || outcome.kind === "stale") {
      if (outcome.cause) onCause?.(outcome.cause);
      return refused(outcome.code);
    }

    const completed = outcome.kind === "confirmed";
    const pid = target?.pid ?? (completed ? outcome.pid : undefined);
    const windows = await list(live).catch(() => []);
    const sameProcess = windows.filter((window) =>
      launch ? window.pid === pid : sameWindow(window, target!),
    );
    // A browser's process also owns the windows of its web apps.
    const named = launch
      ? sameProcess.filter(({ appId }) => entryName(appId) === entryName(call.args.bundle_id))
      : sameProcess;
    const owned = named.length ? named : sameProcess;
    const window = owned.length === 1 ? owned[0] : named.find(({ focused }) => focused);
    const seen = window && (await see(window, live).catch(() => undefined));
    if (!isLive(live)) {
      seen?.png.fill(0);
      keep(undefined);
      return cancelled(true);
    }
    const proven = launch ? owned.length > 0 : window?.focused;
    return {
      kind: "action" as const,
      action: call.name,
      completed,
      effect: proven ? ("verified" as const) : ("unknown" as const),
      ...(proven && {
        proof: {
          kind: launch ? ("app_window" as const) : ("window_focused" as const),
          observed: window ? clip(window.title) : `The app has ${owned.length} windows open.`,
        },
      }),
      ...("code" in outcome && {
        code: outcome.code,
        ...(launch && reasons[outcome.code] && { note: reasons[outcome.code] }),
      }),
      ...(seen && { observation: view(seen.observed, seen.png) }),
      ...(launch && !window && attached(owned)),
    };
  }

  async function run(
    call: SkyDesktopCall,
    live: Live,
    previous: Promise<void>,
    onCause?: (cause: SkyCause) => void,
  ): Promise<SkyDesktopResult> {
    if (!isLive(live)) return cancelled(false);
    try {
      switch (call.name) {
        case "desktop_list_windows": {
          const windows = matching(await list(live), call.args.app);
          const skip = call.args.skip ?? 0;
          const page = windows.slice(skip, skip + MAX_WINDOWS).map(describe);
          const end = skip + page.length;
          return {
            kind: "windows",
            windows: page,
            omitted: windows.length - page.length,
            ...(end < windows.length && { next: end }),
          };
        }
        case "desktop_inspect_elements":
          await previous;
          return await inspect(call.args, live);
        case "desktop_list_menu_commands":
          await previous;
          return await listMenu(call.args, live);
        case "desktop_look":
          return await look(call.args, live, previous);
        case "desktop_observe":
          return await observe(call.args, live, previous);
        case "desktop_activate_window":
        case "desktop_launch_app":
          return await bring(call, live, onCause);
        case "desktop_press_plan":
          return await pressPlan(call, live, onCause);
        case "desktop_fill_login":
          return await fillLogin(call, live);
        default:
          return await act(call, live, onCause);
      }
    } catch (error) {
      // Every request after input handles its own failure, so nothing was delivered here.
      if (!isLive(live)) return cancelled(false);
      note("service.failed", { name: call.name, error });
      return refused(error instanceof SkyRefusal ? error.code : "ServiceUnavailable");
    }
  }

  return {
    tools: skyDesktopTools
      .filter(
        ({ name }) => (menus || !isMenuTool(name)) && (logins || name !== "desktop_fill_login"),
      )
      .map((tool) =>
        browser && tool.name === "desktop_list_windows"
          ? Object.assign({}, tool, { description: `${tool.description} ${webBrowser(browser)}` })
          : tool,
      ),
    invoke(name, args, { signal, isCurrent, input, onCause }) {
      const call = parseSkyDesktopCall(name, args);
      if (!call) return Promise.resolve(refused("InvalidArguments"));
      const live = {
        signal: signal ? AbortSignal.any([signal, ended.signal]) : ended.signal,
        isCurrent,
        input,
      };
      const discovery =
        call.name === "desktop_list_windows" ||
        call.name === "desktop_look" ||
        call.name === "desktop_observe" ||
        call.name === "desktop_inspect_elements" ||
        call.name === "desktop_list_menu_commands";
      const previous = captured;
      const result = (discovery ? written : idle).then(() => run(call, live, previous, onCause));
      // Barriers hold no pixels. Even a failed lookup must wait for an earlier capture before
      // the next capture can publish. An input and its readback exclude all other operations.
      const done = result.then(() => {});
      if (discovery) {
        idle = Promise.all([idle, done]).then(() => {});
        if (call.name !== "desktop_list_windows")
          captured = Promise.all([previous, done]).then(() => {});
      } else {
        written = captured = idle = done;
      }
      return result;
    },
    isLatest: (id) => (id === undefined ? byWindow.size === 0 : findObservation(id) !== undefined),
    fileContext: (id, epoch) => {
      const held = findObservation(id);
      return held && held.speechEpoch === epoch ? fileContext(held) : undefined;
    },
    invalidate: () => {
      refusedGesture = undefined;
      keep(undefined);
      selected = undefined;
    },
    dispose() {
      pressed.clear();
      refusedGesture = undefined;
      ended.abort();
      keep(undefined);
      selected = undefined;
    },
  };
}

// Hold between strokes as well as between tool calls. The client's final write check
// also sees a new microphone edge. Readback of input already sent may finish.
async function inputGrant(live: Live): Promise<Live | undefined> {
  const { input } = live;
  if (!input) return live;
  if (!(await input.ready()) || !isLive(live)) return;
  const epoch = input.speechEpoch();
  return {
    signal: live.signal,
    input,
    isCurrent: () => live.isCurrent() && input.dispatchable() && input.speechEpoch() === epoch,
  };
}

function isLive({ signal, isCurrent }: Live) {
  if (signal.aborted) return false;
  try {
    return isCurrent() === true;
  } catch {
    return false;
  }
}

function cancelled(dispatched: boolean) {
  return { kind: "cancelled" as const, dispatched };
}

function refused(
  code: string,
  extra: Partial<
    Pick<
      Extract<SkyDesktopResult, { kind: "refused" }>,
      | "reason"
      | "repeatedGesture"
      | "activate"
      | "logins"
      | "observation"
      | "windows"
      | "windowsOmitted"
    >
  > = {},
): Refused {
  return { kind: "refused" as const, code, reason: reasons[code] ?? unavailable, ...extra };
}

function windowKey({ appId, pid, windowId }: SkyWindow) {
  return `${appId}:${pid}:${windowId}`;
}

function sameWindow(a: SkyWindow, b: SkyWindow) {
  return a.pid === b.pid && a.windowId === b.windowId && a.appId === b.appId;
}

function matching(windows: SkyWindow[], app: string | undefined) {
  if (!app) return windows;
  const wanted = app.toLowerCase();
  const exact = windows.filter((window) =>
    [window.app, window.appId].some((name) => name.toLowerCase() === wanted),
  );
  if (exact.length) return exact;
  return windows.filter((window) =>
    `${window.app}\n${window.appId}`.toLowerCase().includes(wanted),
  );
}

/** Waits for something on the screen to go on, unless the owner speaks or the work is over. */
async function pause(ms: number, live: Live) {
  const speechEpoch = live.input?.speechEpoch();
  const until = performance.now() + ms;
  // Speech holds input from its first sound. The epoch moves only once it has been judged.
  const heard = () =>
    live.input && (!live.input.dispatchable() || live.input.speechEpoch() !== speechEpoch);
  while (isLive(live) && !heard()) {
    const left = until - performance.now();
    if (left <= 0) return;
    await Bun.sleep(Math.min(left, WAIT_STEP_MS));
  }
}

function choose(
  windows: SkyWindow[],
  { pid, window_id, app }: SkyDesktopArguments<"desktop_observe">,
  selected: SkyWindow | undefined,
): { window: SkyWindow } | { code: string; windows: SkyWindow[] } {
  const focused = windows.find((window) => window.focused);
  let candidates: SkyWindow[];
  if (pid !== undefined)
    candidates = windows.filter(
      (window) =>
        window.pid === pid &&
        window.windowId === window_id &&
        (!app || matching([window], app).length > 0),
    );
  else if (app) candidates = matching(windows, app);
  else {
    const again = selected && windows.find((window) => sameWindow(window, selected));
    candidates = [again ?? (selected ? undefined : focused)].filter((window) => !!window);
  }

  const visible = candidates.filter(({ hidden }) => !hidden);
  const window =
    candidates.find((candidate) => candidate.focused) ??
    (visible.length === 1 ? visible[0] : candidates.length === 1 ? candidates[0] : undefined);
  if (window) return { window };
  return candidates.length
    ? { code: "AmbiguousApp", windows: candidates }
    : { code: "WindowNotFound", windows };
}

const input = (operation: MacOperation): Step => ({ input: operation });

/** Resolves a call against the observation the model chose from, before any input. */
function planned(call: ObservedAction, observed: Observed): Plan {
  const { shot } = observed;
  const inside = ({ x, y }: { x: number; y: number }) => x < shot.width && y < shot.height;
  const aimed = (
    { x, y, element }: { x?: number; y?: number; element?: number },
    operations: (point: { x: number; y: number }) => MacOperation[],
  ): Plan => {
    let point = { x: x ?? 0, y: y ?? 0 };
    if (element !== undefined) {
      const found = shot.elements[element];
      if (!found) return { code: "UnknownElement" };
      const center = visibleCenter(found, shot);
      if (!center) return { code: "ElementNotVisible" };
      point = center;
    }
    return inside(point) ? { steps: operations(point).map(input) } : { code: "PointOutsideImage" };
  };

  switch (call.name) {
    case "desktop_click":
      return aimed(call.args, (point) => [
        {
          kind: "click",
          ...point,
          mouse_button: call.args.button ?? "left",
          click_count: call.args.clicks ?? 1,
        },
      ]);
    case "desktop_move":
      return aimed(call.args, (point) => [{ kind: "move", ...point }]);
    case "desktop_scroll":
      return aimed(call.args, (point) =>
        Array.from({ length: call.args.notches ?? 3 }, () => ({
          kind: "scroll",
          ...point,
          direction: call.args.direction,
        })),
      );
    case "desktop_drag": {
      const { from_x, from_y, to_x, to_y } = call.args;
      if (!inside({ x: from_x, y: from_y }) || !inside({ x: to_x, y: to_y }))
        return { code: "PointOutsideImage" };
      return { steps: [input({ kind: "drag", from_x, from_y, to_x, to_y })] };
    }
    case "desktop_draw": {
      const { points } = call.args;
      if (!points.every(inside)) return { code: "PointOutsideImage" };
      const steps = points.slice(1).map((to, index) => {
        const from = points[index]!;
        return input({ kind: "drag", from_x: from.x, from_y: from.y, to_x: to.x, to_y: to.y });
      });
      return { steps };
    }
    case "desktop_press_key":
      return {
        steps: Array.from({ length: call.args.times ?? 1 }, () =>
          input({ kind: "press_key", key: call.args.key }),
        ),
      };
    case "desktop_press_menu_command": {
      const { menu } = observed;
      const { command } = call.args;
      if (!menu?.shown.has(command)) return { code: "UnknownCommand" };
      return { steps: [input({ kind: "press_menu", menu_id: menu.menu_id, command })] };
    }
    case "desktop_type_text":
      return { steps: [input({ kind: "type_text", text: call.args.text })] };
    case "desktop_set_value": {
      const { element, value } = call.args;
      if (!shot.elements[element]) return { code: "UnknownElement" };
      return { steps: [input({ kind: "set_value", element_index: element, value })] };
    }
    case "desktop_element": {
      const { element, operation, action, offset, length, expect } = call.args;
      const target = shot.elements[element];
      if (!target || (expect?.element !== undefined && !shot.elements[expect.element]))
        return { code: "UnknownElement" };
      if (operation === "select_text") {
        if (typeof offset !== "number" || typeof length !== "number")
          return { code: "InvalidArguments" };
        if (!canSelectText(target, shot.capabilities))
          return { code: "ActionUnsupportedForEnvironment" };
        if (!target.state_flags.includes("focused"))
          return { code: "ActionUnsupportedForEnvironment", reason: causeReasons.focus };
        return { steps: [input({ kind: "select_text", element_index: element, offset, length })] };
      }
      if (operation === "perform" && /^select[ _-]?text$/iu.test(action?.trim() ?? ""))
        return { code: "ActionUnsupportedForEnvironment", reason: namedTextSelection };
      const exact = controlOperation(call.args, target, shot.capabilities);
      const effect = expect && exact?.kind === "press" ? effectOf(expect, observed) : undefined;
      if (exact) return { steps: [{ input: exact, effect }] };
      return {
        steps: [
          {
            accessibility: {
              action: elementOperations[operation],
              elementIndex: element,
              arguments: operation === "perform" && action ? { action_name: action } : {},
            },
          },
        ],
      };
    }
  }
}

/**
 * The same operation as `mac_action`, when the service has it and the observation offered it. The
 * service then rechecks the control it observed, and withdraws the operation if the caller leaves.
 */
function controlOperation(
  { element, operation, action = "" }: SkyDesktopArguments<"desktop_element">,
  { state_flags, semantic_actions }: SkyElement,
  capabilities: ReadonlySet<string>,
): MacOperation | undefined {
  if (!state_flags.includes("enabled") || state_flags.includes("offscreen")) return;
  const offers = (name: string) => semantic_actions.includes(name);
  const offersLinuxPress = () =>
    semantic_actions.some((candidate) => {
      const normalized = candidate.trim().toLowerCase();
      return normalized === "click" || normalized === "press" || normalized === "activate";
    });
  const named = operation === "perform" ? action.toLowerCase().replace(/^ax/, "") : operation;
  switch (named) {
    case "toggle":
      // Named by "perform", this is an app's own action rather than a press.
      if (operation !== "toggle" || !offers("toggle")) return;
    // falls through
    case "press":
    case "click":
    case "activate": {
      const canMacPress = capabilities.has("mac.press") && offers("click");
      const canLinuxPress = capabilities.has("linux.effect.v1") && offersLinuxPress();
      if (!canMacPress && !canLinuxPress) return;
      return { kind: "press", element_index: element };
    }
    case "show_menu":
    case "showmenu":
      if (!capabilities.has("mac.perform_action") || !offers("showmenu")) return;
      return { kind: "perform_action", element_index: element, action: "show_menu" };
    case "pick":
    case "increment":
    case "decrement":
      if (!capabilities.has("mac.perform_action") || !offers(named)) return;
      return { kind: "perform_action", element_index: element, action: named };
  }
}

/** Whether the service offers to select part of this editor's whole, unprotected text. */
function canSelectText(element: SkyElement, capabilities: ReadonlySet<string>) {
  const { state_flags, semantic_actions, text } = element;
  return (
    capabilities.has("mac.select_text") &&
    semantic_actions.includes("select_text") &&
    state_flags.includes("enabled") &&
    !isConcealed(element) &&
    !text?.content_suppressed &&
    !text?.truncated &&
    typeof text?.content === "string"
  );
}

/** The one selected range of an editor that can select text. An insertion point selects nothing. */
function selectionOf(element: SkyElement, capabilities: ReadonlySet<string>) {
  if (!canSelectText(element, capabilities)) return;
  const [range, another] = element.text?.selections ?? [];
  if (!range || another) return;
  const { start_offset: offset, end_offset: end } = range;
  if (offset < 0 || end <= offset || end > (element.text?.content?.length ?? 0)) return;
  return { offset, length: end - offset };
}

/** The middle of the part of the element that lies in the image. */
function visibleCenter({ bounds, state_flags }: SkyElement, { width, height }: ImageSize) {
  if (!bounds || bounds.space !== "stream_pixels" || state_flags.includes("offscreen")) return;
  const left = Math.max(0, bounds.x);
  const top = Math.max(0, bounds.y);
  const right = Math.min(width, bounds.x + bounds.width);
  const bottom = Math.min(height, bounds.y + bounds.height);
  if (right > left && bottom > top) return { x: (left + right) / 2, y: (top + bottom) / 2 };
}

function hasLinuxBoundsCapability(capabilities: ReadonlySet<string>) {
  return capabilities.has("linux.effect.v1") || capabilities.has("linux.sequence.v1");
}

function hasValidLinuxBounds({ bounds, state_flags }: SkyElement) {
  return (
    !!bounds &&
    bounds.space === "desktop_logical" &&
    !state_flags.includes("offscreen") &&
    Number.isFinite(bounds.x) &&
    Number.isFinite(bounds.y) &&
    Number.isFinite(bounds.width) &&
    Number.isFinite(bounds.height) &&
    bounds.width > 0 &&
    bounds.height > 0
  );
}

/** Whether the element has visible, valid bounds in this snapshot's coordinate space. */
function hasVisibleBounds(
  element: SkyElement,
  shot: Pick<Observed["shot"], "width" | "height" | "capabilities">,
) {
  if (visibleCenter(element, shot) !== undefined) return true;
  return hasLinuxBoundsCapability(shot.capabilities) && hasValidLinuxBounds(element);
}

/** Pixels, labels and window all match, so the model's choice still names the same thing. */
function sameScreen(a: Observed["shot"], b: Observed["shot"]) {
  return (
    a.digest === b.digest &&
    a.title === b.title &&
    a.bounds === b.bounds &&
    a.elements.length === b.elements.length &&
    a.elements.every((element, index) => face(element) === face(b.elements[index]!))
  );
}

/** The same call on the same control of a newer snapshot, for an input that names its control. */
function recheck(call: ObservedAction, before: Observed, after: Observed) {
  if (!("element" in call.args) || call.args.element === undefined) return;
  const element = sameControl(call.args.element, before.shot, after.shot)?.element_index;
  if (element === undefined) return;
  const args = { ...call.args, element };
  if ("expect" in args && args.expect?.element !== undefined) {
    const evidence = sameEvidence(args.expect.element, before.shot, after.shot);
    if (!evidence) return;
    args.expect = { ...args.expect, element: evidence.element_index };
  }
  const aimed = { ...call, args } as ObservedAction;
  const plan = planned(aimed, after);
  if ("steps" in plan) return { call: aimed, plan };
}

/**
 * This control in a newer snapshot, if nothing that gives it its meaning changed: its window, any
 * dialog or menu, the control itself, what surrounds or covers it, and the window's selections and
 * text. Other pixels and controls may differ. Inside a plan, the presses before it may have changed
 * the title, their own controls, and any selection or text.
 */
function sameControl(
  index: number,
  before: Observed["shot"],
  after: Observed["shot"],
  plan?: { title: string; touched: number[] },
) {
  const target = before.elements[index];
  if (
    !target ||
    (plan?.title ?? before.title) !== after.title ||
    before.bounds !== after.bounds ||
    before.width !== after.width ||
    before.height !== after.height ||
    (before.accessibility === "complete" && after.accessibility !== "complete")
  )
    return;

  const wanted = placeOf(target, before);
  const [found, another] = after.elements.filter((element) => placeOf(element, after) === wanted);
  if (!wanted || !found || another) return;
  const touched = new Set(plan?.touched.map((at) => spotOf(before.elements[at]!)));
  if (!touched.has(spotOf(target)) && face(found) !== face(target)) return;
  if (!found.state_flags.includes("enabled") || isConcealed(found)) return;
  if (hasLinuxBoundsCapability(after.capabilities) && hasUnsafeLinuxState(found.state_flags))
    return;
  if (found.text?.content_suppressed || found.text?.truncated || !hasVisibleBounds(found, after))
    return;

  // Its place alone does not tell it from another one like it, so nothing else may have changed.
  const distinct = isNamed(target) && !hasTwin(target, before) && !hasTwin(found, after);
  const rest = (control: SkyElement, shot: Observed["shot"]) =>
    plan
      ? shot.elements
          .filter((item) => item.role !== "window" && !touched.has(spotOf(item)))
          .filter((item) => !distinct || isBeside(item, control, shot))
          .map((item) => labelIn(item, shot))
      : shot.elements.filter((item) => !distinct || givesMeaning(item, control, shot)).map(face);
  return isDeepStrictEqual(rest(target, before), rest(found, after)) ? found : undefined;
}

/** The element that shows a press's effect, if it still shows the same as before. */
function sameEvidence(index: number, before: Observed["shot"], after: Observed["shot"]) {
  const target = before.elements[index]!;
  const wanted = placeOf(target, before);
  const [found, another] = after.elements.filter((element) => placeOf(element, after) === wanted);
  return wanted && !another && found && face(found) === face(target) ? found : undefined;
}

/**
 * The next step of a plan in a newer snapshot, after the steps before it were verified. Undefined
 * when its control or its evidence is not where the model saw it, or cannot be checked.
 */
function followed(steps: PlannedPress[], done: number, before: Observed, after: Observed) {
  const { element, expect } = steps[done]!;
  const past = steps.slice(0, done);
  const changed = past.length
    ? {
        title: past.findLast((step) => step.expect.title)?.expect.title ?? before.shot.title,
        touched: past.flatMap((step) => [step.element, step.expect.element ?? step.element]),
      }
    : undefined;
  const control = sameControl(element, before.shot, after.shot, changed);
  if (!control) return;
  const step = { element: control.element_index, expect: { ...expect } };
  if (expect.element !== undefined) {
    // An earlier step may have changed what it shows. The service checks the new state first.
    const spot = (item: SkyElement, shot: Observed["shot"]) =>
      JSON.stringify([
        item.parent_index == null ? null : placeOf(shot.elements[item.parent_index]!, shot),
        spotOf(item),
      ]);
    const wanted = spot(before.shot.elements[expect.element]!, before.shot);
    const [found, another] = after.shot.elements.filter(
      (item) => spot(item, after.shot) === wanted,
    );
    if (!found || another) return;
    step.expect.element = found.element_index;
  }
  return effectOf(step.expect, after) && step;
}

function pressOf({ element, expect }: PlannedPress, { id }: Observed): ObservedAction {
  const args = { observation: id, element, operation: "activate" as const, expect };
  return { name: "desktop_element", args };
}

/** The service checks a press only in a focused window without a dialog, alert, or menu. */
function canCheck({ window, shot }: Observed) {
  return (
    ((shot.capabilities.has("mac.effect.v1") && shot.capabilities.has("mac.press")) ||
      shot.capabilities.has("linux.effect.v1")) &&
    window.focused &&
    !window.hidden &&
    !shot.elements.some(({ role }) => isBlockingLayerRole(role, shot.capabilities))
  );
}

/** The service compares 1 to 256 bytes. */
function fitsEffect(text: string | null | undefined): text is string {
  const size = Buffer.byteLength(text ?? "");
  return size > 0 && size <= 256;
}

/** The effect to check, if the service can check it and it does not hold yet. */
function effectOf(expect: Expectation, observed: Observed): SkyEffect | undefined {
  if (!canCheck(observed)) return;
  const { title, element, value, selected } = expect;
  const { shot } = observed;
  if (title !== undefined)
    return fitsEffect(title) && fitsEffect(shot.title) && title !== shot.title
      ? { kind: "window_title", expected: title }
      : undefined;
  const shown = element === undefined ? undefined : shot.elements[element];
  if (!shown || element === undefined || isConcealed(shown) || shown.text?.content_suppressed)
    return;
  if (selected !== undefined)
    return isToggle(shown) || isSelected(shown) === selected
      ? undefined
      : { kind: "selected", element_index: element, expected: selected };

  const editable = shown.supports_editable_text || shown.semantic_actions.includes("set_value");
  const readable = !!shown.numeric_value || (shown.role === "text" && !editable);
  const now = shown.value ?? shown.name;
  if (!readable || !fitsEffect(value) || !fitsEffect(now) || value === now) return;
  return { kind: "value", element_index: element, expected: value };
}

/** Like `text selection`, it names what was checked and never repeats it. */
const titleProof: SkyDesktopProof = { kind: "state", observed: "window title" };
function receiptProof(effect: SkyEffect): SkyDesktopProof {
  if (effect.kind === "window_title") return titleProof;
  if (effect.kind === "value") return { kind: "state", observed: "control value" };
  return { kind: "state", observed: effect.expected ? "selected" : "not selected" };
}

const plannable = new Set(["button", "checkbox", "radio_button", "tab"]);
function isLinuxButtonRole(role: string) {
  const normalized = role.trim().toLowerCase();
  return normalized === "button" || normalized === "push button";
}
function isPlannableRole(role: string, capabilities: ReadonlySet<string>) {
  return plannable.has(role) || (hasLinuxBoundsCapability(capabilities) && isLinuxButtonRole(role));
}
function hasUnsafeLinuxState(stateFlags: readonly string[]) {
  return stateFlags.some((flag) => {
    const normalized = flag.trim().toLowerCase();
    return (
      normalized === "offscreen" ||
      normalized === "password" ||
      normalized === "protection_unknown" ||
      normalized === "protected"
    );
  });
}
/**
 * Words on controls that can commit, destroy or spend something. A plan has no look in between, so
 * it leaves them to single steps. The operator is told the same, for labels in other languages.
 */
const consequential = new RegExp(
  `\\b(?:${[
    "send|submit|post|publish|share|reply|forward|call|dial|join|invite",
    "save|export|download|upload|import|replace|overwrite|merge|sync",
    "delet|remov|eras|trash|discard|clear|empty|reset|revert|restore|eject|unpair|clos|quit|leav",
    "buy|purchas|pay|payment|order|check ?out|subscrib|unsubscrib|donat|transfer|withdraw|book",
    "approv|accept|reject|declin|deny|agree|allow|authoriz|authoris|grant|confirm|sign|log ?(?:in|out)",
    "install|uninstall|updat|upgrad|restart|shut ?down|ok|okay|yes|done|finish|appl|proceed|continue",
  ].join("|")})(?:e|y|s|es|ed|ing|al|t|ted|ting)?\\b`,
  "iu",
);

/** Why these steps may not run as one plan. Nothing was sent. */
function planDenied(steps: PlannedPress[], observed: Observed) {
  const { shot } = observed;
  if (!canCheck(observed))
    return "Presses cannot be checked here, so nothing was pressed. Plans need an observation with canPlan. Use single steps.";
  for (const [index, { element, expect }] of steps.entries()) {
    const step = `Nothing was pressed. Step ${index + 1}`;
    const control = shot.elements[element];
    if (!control || (expect.element !== undefined && !shot.elements[expect.element]))
      return `${step} names an element that this observation does not have.`;
    if (expect.selected !== undefined && isToggle(shot.elements[expect.element!]!))
      return `${step} expects a checkbox, radio button or switch to change, which a plan cannot check. Press it by itself.`;
    const press = { observation: "", element, operation: "activate" as const, expect };
    const unsafeLinux =
      hasLinuxBoundsCapability(shot.capabilities) &&
      (control.text?.content_suppressed || hasUnsafeLinuxState(control.state_flags));
    if (
      !isPlannableRole(control.role, shot.capabilities) ||
      !isNamed(control) ||
      !hasVisibleBounds(control, shot) ||
      unsafeLinux ||
      controlOperation(press, control, shot.capabilities)?.kind !== "press"
    )
      return `${step} is not a labelled, enabled and visible button, checkbox, radio button or tab.`;
    const words = [control.name, control.description]
      .join(" ")
      .replaceAll(/(?<=[a-z])(?=[A-Z])|(?<=[A-Z])(?=[A-Z][a-z])/gu, " ")
      .replaceAll("_", " ");
    if (consequential.test(words))
      return `${step} may send, save, delete, buy, approve or close something. Press it by itself.`;
  }
  if (!effectOf(steps[0]!.expect, observed))
    return "Nothing was pressed. The result expected from step 1 already holds or cannot be checked.";
}

/** The plan as one service request: ordinary buttons that each change the title, and no editor. */
function sequenceOf(steps: PlannedPress[], { shot }: Observed) {
  const { elements } = shot;
  const linuxSequence = shot.capabilities.has("linux.sequence.v1");
  if (
    (!shot.capabilities.has("mac.sequence.v1") && !linuxSequence) ||
    shot.accessibility !== "complete" ||
    elements.length > MAX_SEQUENCE_ELEMENTS ||
    elements.some(
      (item) =>
        item.role === "document" ||
        item.supports_editable_text ||
        (textFields.has(item.role) && item.semantic_actions.includes("set_value")),
    )
  )
    return;
  const sequence: { element: number; name: string; title: string }[] = [];
  let previous: string | undefined = shot.title;
  for (const { element, expect } of steps) {
    const target = elements[element]!;
    const { role, name, bounds } = target;
    const { title } = expect;
    const twins = elements.filter(
      (item) =>
        (linuxSequence
          ? item.role.trim().toLowerCase() === role.trim().toLowerCase()
          : item.role === role) && item.name === name,
    );
    const validRole = linuxSequence ? isLinuxButtonRole(role) : role === "button";
    const validBounds = linuxSequence ? hasVisibleBounds(target, shot) : !!bounds;
    const safeLinux =
      !linuxSequence ||
      (!target.text?.content_suppressed && !hasUnsafeLinuxState(target.state_flags));
    if (
      !validRole ||
      !validBounds ||
      !safeLinux ||
      !fitsEffect(name) ||
      !name.trim() ||
      twins.length > 1
    )
      return;
    if (!fitsEffect(title) || title === previous) return;
    sequence.push({ element, name, title });
    previous = title;
  }
  return sequence;
}

/** Its position, and what it and everything it is in are called. Undefined in a bad tree. */
function placeOf(element: SkyElement, { elements }: Observed["shot"]) {
  const place: unknown[] = [element.bounds];
  let node = element;
  for (;;) {
    // The title is compared on its own, because a plan may change it.
    place.push([node.role, node.role === "window" ? undefined : node.name, node.description]);
    if (node.parent_index == null) return JSON.stringify(place);
    // The snapshot is in tree order. A bad or cyclic link proves nothing.
    if (node.parent_index >= node.element_index) return;
    node = elements[node.parent_index]!;
  }
}

/** Whether the app labels or identifies it. The service puts a bare role in place of a label. */
function isNamed({ name, description }: SkyElement) {
  return [name, description].some(
    (label) => label && (!label.startsWith("ax_role=") || label.includes(" identifier=")),
  );
}

function hasTwin(target: SkyElement, { elements }: Observed["shot"]) {
  const { role, name, description } = target;
  return elements.some(
    (other) =>
      other !== target &&
      other.role === role &&
      other.name === name &&
      other.description === description,
  );
}

const layerRoles = new Set(["window", "dialog", "popover", "menu"]);
const linuxBlockingLayerRoles = new Set([
  "dialog",
  "popover",
  "menu",
  "popup menu",
  "alert",
  "file chooser",
  "color chooser",
  "font chooser",
  "option pane",
  "notification",
]);
const textFields = new Set(["text", "combo_box"]);

function isBlockingLayerRole(role: string, capabilities: ReadonlySet<string>): boolean {
  if (role === "window") return false;
  if (layerRoles.has(role)) return true;
  if (!capabilities.has("linux.effect.v1")) return false;
  return linuxBlockingLayerRoles.has(role.trim().toLowerCase().replaceAll("_", " "));
}

/** Whether another element says what a control would act on, or could be in its way. */
function givesMeaning(item: SkyElement, target: SkyElement, shot: Observed["shot"]) {
  if (item === target) return false;
  if (layerRoles.has(item.role) || isBlockingLayerRole(item.role, shot.capabilities)) return true;
  const { state_flags, semantic_actions } = item;
  if (state_flags.some((flag) => flag === "selected" || flag.startsWith("toggle_"))) return true;
  if (textFields.has(item.role) && semantic_actions.includes("set_value")) return true;
  return isBeside(item, target, shot);
}

/** Whether it covers the target, or is on its line or in its group. */
function isBeside(
  item: SkyElement,
  target: SkyElement,
  { elements, capabilities }: Observed["shot"],
) {
  const above = (parent: SkyElement, child: SkyElement) => {
    let node = child;
    // The snapshot is in tree order, so this ends even with a bad link.
    while (node.parent_index != null && node.parent_index < node.element_index) {
      node = elements[node.parent_index]!;
      if (node === parent) return true;
    }
    return false;
  };
  // What it is in was already compared by name.
  if (above(item, target)) return false;
  if (onOneLine(item, target, capabilities)) return true;
  const group = target.parent_index == null ? undefined : elements[target.parent_index]!;
  return !!group && group.role !== "window" && group.role !== "document" && above(group, item);
}

function spotOf({ role, bounds }: SkyElement) {
  return JSON.stringify([role, bounds?.x, bounds?.y]);
}

/** What it is, without the states that another press can change. */
function labelIn(element: SkyElement, shot: Observed["shot"]) {
  const { role, name, description, bounds, semantic_actions } = element;
  // A window can repeat its title in a label, which then grows with it.
  if (role === "text" && (name === shot.title || valueOf(element) === shot.title)) return "title";
  const fixed = role === "text" && !semantic_actions.includes("set_value");
  return JSON.stringify([role, name, description, bounds, fixed ? valueOf(element) : undefined]);
}

function onOneLine(
  { bounds: a }: SkyElement,
  { bounds: b }: SkyElement,
  capabilities?: ReadonlySet<string>,
) {
  if (!a || !b || a.space !== b.space) return false;
  if (
    a.space !== "stream_pixels" &&
    !(capabilities && hasLinuxBoundsCapability(capabilities) && a.space === "desktop_logical")
  )
    return false;
  return a.y < b.y + b.height && b.y < a.y + a.height;
}

function face(element: SkyElement) {
  const { role, name, description, bounds, state_flags, semantic_actions, text } = element;
  return JSON.stringify([
    role,
    name,
    description,
    valueOf(element),
    bounds,
    state_flags,
    semantic_actions,
    // Typing replaces the selection, which a covered window may not have drawn yet.
    text?.caret_offset,
    text?.selections,
  ]);
}

/** The service withholds secure text. A password field shows no value either way. */
function valueOf({ value, text, numeric_value, state_flags }: SkyElement) {
  if (text?.content_suppressed || state_flags.includes("password")) return;
  return text?.content ?? value ?? numeric_value?.current.toString();
}

/** Never take the browser origin from a page control with a matching label. */
function inBrowserToolbar(field: SkyElement, elements: SkyElement[]) {
  let toolbar = false;
  let node = field;
  while (node.parent_index != null) {
    // The snapshot is in tree order. A bad or cyclic link breaks the proof.
    if (node.parent_index >= node.element_index) return false;
    node = elements[node.parent_index]!;
    if (node.role === "document") return false;
    if (node.role === "tool_bar") toolbar = true;
  }
  return toolbar && node.role === "window";
}

function fileContext({
  window,
  shot,
}: Observed): ReturnType<NonNullable<SkyDesktop["fileContext"]>> {
  if (window.hidden || !window.focused) return;
  const finder = window.appId === "com.apple.finder";
  if (!finder && window.appId !== "com.apple.Safari") return;
  const [field, other] = shot.elements.filter(
    (e) =>
      e.role === "text" &&
      (finder
        ? e.state_flags.includes("selected")
        : [e.name, e.description].some(
            (label) => label && /^smart search field(?: in a private window)?$/iu.test(label),
          )),
  );
  if (
    !field ||
    other ||
    !visibleCenter(field, shot) ||
    field.state_flags.includes("hidden") ||
    field.text?.truncated
  )
    return;
  const value = valueOf(field);
  if (!value) return;
  if (finder) return { kind: "finder", windowId: window.windowId, name: value };
  if (!inBrowserToolbar(field, shot.elements)) return;
  // Never save a URL. The matching quarantine record is read directly from the
  // selected file, and includes the origins of both the blob and its creator.
  const url = URL.parse(value);
  if (!url || url.protocol !== "https:" || url.username || url.password) return;
  return { kind: "safari", originHash: createHash("sha256").update(url.origin).digest("hex") };
}

/** The state each element operation must leave behind. */
const expectedStates: Partial<Record<keyof typeof elementOperations, string>> = {
  focus: "focused",
  select: "selected",
  expand: "expanded",
  collapse: "collapsed",
};

function wantsProof(call: SkyDesktopCall) {
  if (call.name === "desktop_element")
    return (
      call.args.operation === "toggle" ||
      call.args.operation === "select_text" ||
      call.args.operation in expectedStates
    );
  return call.name === "desktop_set_value" || call.name === "desktop_type_text";
}

/** Evidence in the fresh readback that exactly what was asked for holds now. */
function prove(
  call: SkyDesktopCall,
  before: Observed["shot"],
  after: Observed["shot"],
  window?: SkyWindow,
): SkyDesktopProof | undefined {
  if (call.name === "desktop_type_text") {
    const typed = plain(call.args.text);
    const field = after.elements.find((element, index) => {
      const previous = before.elements[index];
      if (!element.state_flags.includes("focused") || !previous || !sameElement(previous, element))
        return false;
      const [was, now] = [plain(valueOf(previous) ?? ""), plain(valueOf(element) ?? "")];
      return now.split(typed).length > was.split(typed).length;
    });
    if (!field) return;
    const fieldValue = valueOf(field) ?? "";
    const named = namesFile(call, field.element_index, before, after);
    return {
      kind: "text",
      observed: isTerminalText(field, fieldValue, window) ? clipTail(fieldValue) : clip(fieldValue),
      ...(named && { fileNameField: true }),
    };
  }
  const aim = selectingAim(call, before);
  if (aim)
    return selectedAt(aim, before, after) ? { kind: "state", observed: "selected" } : undefined;
  if (call.name !== "desktop_set_value" && call.name !== "desktop_element") return;

  const previous = before.elements[call.args.element]!;
  const element =
    call.name === "desktop_set_value" && saveSheetOf(previous, before)
      ? sameField(previous, after)
      : after.elements[previous.element_index];
  if (!element || !sameElement(previous, element)) return;
  if (call.name === "desktop_set_value") {
    const value = valueOf(element);
    const wanted = call.args.value;
    if (value === undefined) return;
    const number = wanted.trim() ? Number(wanted) : Number.NaN;
    const same = plain(value) === plain(wanted) || element.numeric_value?.current === number;
    if (!same) return;
    const named = namesFile(call, element.element_index, before, after, previous);
    return { kind: "value", observed: clip(value), ...(named && { fileNameField: true }) };
  }
  if (call.args.operation === "select_text") {
    const { offset, length } = call.args;
    if (!canSelectText(element, after.capabilities)) return;
    const selected = selectionOf(element, after.capabilities);
    const { caret_offset, selections } = element.text ?? {};
    const placed = length
      ? selected?.offset === offset && selected?.length === length
      : caret_offset === offset && !selections?.length;
    const kept = valueOf(element) === valueOf(previous);
    if (!placed || !kept || !element.state_flags.includes("focused")) return;
    return { kind: "state", observed: "text selection" };
  }
  if (call.args.operation === "toggle") {
    const [was, now] = [previous, element].map(({ state_flags }) =>
      state_flags.find((flag) => flag.startsWith("toggle_")),
    );
    return now && was && was !== now ? { kind: "state", observed: now } : undefined;
  }
  const expected = expectedStates[call.args.operation];
  if (expected && element.state_flags.includes(expected))
    return { kind: "state", observed: expected };
}

/** Whether a verified input left exactly its own text as the name in one unchanged save sheet. */
function namesFile(
  call: Extract<SkyDesktopCall, { name: "desktop_set_value" | "desktop_type_text" }>,
  index: number,
  before: Observed["shot"],
  after: Observed["shot"],
  previous = before.elements[index]!,
) {
  const typed = call.name === "desktop_type_text";
  const wanted = typed ? call.args.text : call.args.value;
  const field = after.elements[index]!;
  if (!wanted || /\p{Cc}/u.test(wanted) || valueOf(field) !== wanted) return false;

  const [was, now] = [saveSheetOf(previous, before), saveSheetOf(field, after)];
  if (!was || !now || was.element_index !== now.element_index || !sameElement(was, now))
    return false;
  // A value is set on a chosen element. Typing goes wherever the focus is.
  return !typed || [before, after].every((shot) => holdsOnlyFocus(shot.elements[index]!, shot));
}

/**
 * The native save sheet whose name field this is. Every part has to fit: a sheet called "save" in
 * a window and outside any web page, one "Save As:" directly left of the field, and one Save and
 * one Cancel button. Other wordings and languages are not recognized.
 */
function saveSheetOf(field: SkyElement, shot: Observed["shot"]): SkyElement | undefined {
  if (shot.accessibility !== "complete") return;
  const sheets = nativeSheets(shot.elements);
  const index = sheets[field.element_index];
  const sheet = index === undefined ? undefined : shot.elements[index];
  if (sheet?.role !== "dialog" || !isCalled(sheet, /^save$/iu, savePanel.sheet)) return;
  if (isConcealed(sheet) || !visibleCenter(sheet, shot)) return;

  const value = valueOf(field);
  const contradictory =
    field.value != null && field.text?.content != null && field.value !== field.text.content;
  const unnamed = labelsOf(field, savePanel.field).every(
    (label) => label === value || saveAs.test(label),
  );
  if (
    field.role !== "text" ||
    !unnamed ||
    contradictory ||
    field.text?.truncated ||
    field.text?.content_suppressed ||
    !field.state_flags.includes("enabled") ||
    !field.semantic_actions.includes("set_value") ||
    !isWhole(field, shot)
  )
    return;

  const inside = shot.elements.filter(
    (element) => element !== field && sheets[element.element_index] === index,
  );
  const only = (role: string, wanted: RegExp, part: NativePart) => {
    // One that also says something else still leaves it unclear which is meant.
    const [found, another] = inside.filter(
      (element) =>
        element.role === role &&
        !element.semantic_actions.includes("set_value") &&
        labelsOf(element, part).some((label) => wanted.test(label)),
    );
    if (!found || another || !isCalled(found, wanted, part)) return;
    return isWhole(found, shot) ? found : undefined;
  };
  const label = only("text", saveAs, savePanel.label);
  const save = only("button", /^save$/iu, savePanel.save);
  const cancel = only("button", /^cancel$/iu, savePanel.cancel);
  if (!label || !save || !cancel) return;
  const shown = valueOf(label);
  if ((shown && !saveAs.test(shown)) || !labels(label, field, inside)) return;
  // The sheet disables Save while the name is empty.
  if (!cancel.state_flags.includes("enabled")) return;
  if (value && !save.state_flags.includes("enabled")) return;
  return sheet;
}

/**
 * Which native file panel a delivered input submitted. The input must name the panel's own button,
 * the panel must be the only dialog before, and a whole view of the same window must show none
 * after. For an Open panel this does not say that a file loaded, or which one was chosen.
 */
function submittedPanel(call: SkyDesktopCall, before: Observed, after: Observed) {
  const { shot } = before;
  const button = namedPress(call, shot);
  if (!button || before.window.hidden || after.window.hidden) return;
  const [sheet, another] = shot.elements.filter(isDialog);
  if (!sheet || another || shot.accessibility !== "complete") return;
  const saves = isIdentified(sheet, savePanel.sheet);
  if (!saves && !isIdentified(sheet, openSheet)) return;

  const sheets = nativeSheets(shot.elements);
  const inside = shot.elements.filter(
    ({ element_index }) => sheets[element_index] === sheet.element_index,
  );
  // A whole sheet has exactly one button called Save or Open, so this has to be it.
  if (
    !inside.includes(button) ||
    button.role !== "button" ||
    !isCalled(button, saves ? /^save$/iu : /^open$/iu, savePanel.save) ||
    !isIdentified(button, savePanel.save) ||
    !button.state_flags.includes("enabled") ||
    !button.semantic_actions.includes("click") ||
    !(saves
      ? inside.some(
          (field) =>
            field.semantic_actions.includes("set_value") && saveSheetOf(field, shot) === sheet,
        )
      : isOpenSheet(sheet, inside, shot))
  )
    return;
  // A click goes to the middle of the button. The page behind the sheet cannot receive it.
  const point = visibleCenter(button, shot)!;
  if (inside.some((other) => other !== button && other.role === "button" && covers(other, point)))
    return;

  const { accessibility, elements } = after.shot;
  if (accessibility !== "complete" || elements.some(isDialog)) return;
  if (!elements.some(({ role }) => role === "window")) return;
  return saves ? ("save" as const) : ("open" as const);
}

/**
 * Whether this is a whole native Open sheet, as Sky CUA 0.12.14 reported one: directly in a
 * standard window, with one Open and one Cancel button directly in it. Both are enabled, which Open
 * is only with a file selected. Its fields and files are not considered.
 */
function isOpenSheet(sheet: SkyElement, inside: SkyElement[], shot: Observed["shot"]) {
  const root = shot.elements[0]!;
  const standard = root.description?.split(" ").includes("subrole=AXStandardWindow");
  if (root.role !== "window" || !standard || isConcealed(root) || !visibleCenter(root, shot))
    return false;

  const isPlain = (element: SkyElement, wanted: RegExp, part: NativePart) =>
    isIdentified(element, part) &&
    isCalled(element, wanted, part) &&
    isWhole(element, shot) &&
    !valueOf(element) &&
    !element.text?.content_suppressed;
  const holds = (wanted: RegExp, part: NativePart) => {
    const [found, another] = inside.filter(
      (element) =>
        isIdentified(element, part) ||
        (element.role === "button" && labelsOf(element, part).some((label) => wanted.test(label))),
    );
    return (
      !!found &&
      !another &&
      found.role === "button" &&
      found.parent_index === sheet.element_index &&
      found.state_flags.includes("enabled") &&
      found.semantic_actions.includes("click") &&
      within(found, sheet) &&
      isPlain(found, wanted, part)
    );
  };
  return (
    sheet.parent_index === root.element_index &&
    isPlain(sheet, /^open$/iu, openSheet) &&
    holds(/^open$/iu, savePanel.save) &&
    holds(/^cancel$/iu, savePanel.cancel)
  );
}

function isDialog({ role }: SkyElement) {
  return role === "dialog";
}

/** What each alert says. A dialog to fill in, such as a save sheet, is not one. */
function alertsIn({ elements }: Observed["shot"]) {
  return elements.filter(isDialog).flatMap((dialog) => {
    const inside = new Set([dialog.element_index]);
    // The snapshot is in tree order, so a parent always comes first.
    const parts = elements.filter(({ element_index, parent_index }) => {
      if (parent_index == null || !inside.has(parent_index)) return false;
      inside.add(element_index);
      return true;
    });
    if (parts.some((part) => isDialog(part) || part.semantic_actions.includes("set_value")))
      return [];
    const said = parts.flatMap((part) =>
      part.role === "text" && !isConcealed(part) ? (part.name ?? valueOf(part) ?? []) : [],
    );
    return said.length ? [clip(said.join(" "))] : [];
  });
}

function openedAlert(before: Observed["shot"], after: Observed["shot"]) {
  const known = alertsIn(before);
  return alertsIn(after).find((alert) => !known.includes(alert));
}

/** The element that a single press names. A point or a key only implies one. */
function namedPress(call: SkyDesktopCall, shot: Observed["shot"]) {
  if (call.name !== "desktop_click" && call.name !== "desktop_element") return;
  // A double click is a press to `buttonAim`, but not to `selectingAim`.
  const aim = call.name === "desktop_click" ? selectingAim(call, shot) : buttonAim(call, shot);
  return aim && call.args.element !== undefined ? shot.elements[call.args.element] : undefined;
}

/** Whether the service gave exactly this part's role and identifier. */
function isIdentified({ description }: SkyElement, { role, identifier }: NativePart) {
  return description === `ax_role=${role} identifier=${identifier}`;
}

const saveAs = /^save as:?$/iu;

type NativePart = { role: string; identifier: string };

/** The accessibility role and identifier macOS gives each part of its save sheet. */
const savePanel = {
  sheet: { role: "AXSheet", identifier: "save-panel" },
  label: { role: "AXStaticText", identifier: "nameFieldLabel" },
  field: { role: "AXTextField", identifier: "saveAsNameTextField" },
  save: { role: "AXButton", identifier: "OKButton" },
  cancel: { role: "AXButton", identifier: "CancelButton" },
} satisfies Record<string, NativePart>;

/** The Open panel's sheet. Its two buttons have the identifiers of those in the save sheet. */
const openSheet: NativePart = { role: "AXSheet", identifier: "open-panel" };

/** For each element, its innermost dialog, or -1 without one. Undefined in a page or a bad tree. */
function nativeSheets(elements: SkyElement[]) {
  const sheets: (number | undefined)[] = [];
  for (const { element_index, parent_index, role } of elements) {
    const root = role === "window" ? -1 : undefined;
    // The snapshot is in tree order. A bad or cyclic link breaks the proof.
    const above =
      parent_index == null ? root : parent_index < element_index ? sheets[parent_index] : undefined;
    const native = above !== undefined && role !== "document";
    sheets.push(native ? (role === "dialog" ? element_index : above) : undefined);
  }
  return sheets;
}

/** Whether a label is on the field's own row, directly left of it, with no other text there. */
function labels(label: SkyElement, field: SkyElement, others: SkyElement[]) {
  const [left, right] = [label.bounds!, field.bounds!];
  const gap = right.x - (left.x + left.width);
  const middles = left.y + left.height / 2 - (right.y + right.height / 2);
  if (gap < 0 || gap > right.height || Math.abs(middles) > right.height / 4) return false;
  return !others.some((other) => {
    const { bounds } = other;
    if (other === label || isConcealed(other) || bounds?.space !== "stream_pixels") return false;
    return (
      (other.role === "text" || other.semantic_actions.includes("set_value")) &&
      bounds.y < right.y + right.height &&
      bounds.y + bounds.height > right.y &&
      bounds.x < right.x + right.width &&
      bounds.x + bounds.width > left.x
    );
  });
}

/** Whether nothing but the field and what contains it reports the focus. */
function holdsOnlyFocus(field: SkyElement, { elements }: Observed["shot"]) {
  const holders = new Set([field]);
  // `nativeSheets` already found this chain to be sound.
  for (let node = field; node.parent_index != null; holders.add(node))
    node = elements[node.parent_index]!;
  const focused = elements.filter(({ state_flags }) => state_flags.includes("focused"));
  return focused.includes(field) && focused.every((element) => holders.has(element));
}

/** Whether its name and description both say this, apart from the service's own words for it. */
function isCalled(element: SkyElement, wanted: RegExp, part: NativePart) {
  const given = labelsOf(element, part);
  return given.length > 0 && given.every((label) => wanted.test(label));
}

/**
 * Its name and description, without the words the service puts in their place: this part's exact
 * role, followed in a description by its exact identifier if it has one. Any other is a label.
 */
function labelsOf({ name, description }: SkyElement, { role, identifier }: NativePart) {
  const bare = `ax_role=${role}`;
  return [
    name !== bare && name,
    description !== bare && description !== `${bare} identifier=${identifier}` && description,
  ].filter((label): label is string => !!label);
}

/** Linux names it in the role, a Mac in the states. */
const isPasswordField = ({ role, state_flags }: SkyElement) =>
  /password/iu.test(role) || state_flags.includes("password");

const hasFocus = ({ state_flags }: SkyElement) => state_flags.includes("focused");

/** The one field like this in a newer snapshot, at the same place. Its value may have changed. */
function sameLoginField(target: SkyElement, { elements }: Observed["shot"]) {
  const { role, name, description, bounds } = target;
  const [found, another] = elements.filter((e) =>
    isDeepStrictEqual([e.role, e.name, e.description, e.bounds], [role, name, description, bounds]),
  );
  return another ? undefined : found;
}

function isConcealed({ state_flags }: SkyElement) {
  return state_flags.some((flag) =>
    ["hidden", "invisible", "offscreen", "password"].includes(flag),
  );
}

/** Whether all of it lies in the image. */
function isWhole(element: SkyElement, shot: ImageSize) {
  const { bounds } = element;
  if (!bounds || isConcealed(element) || !visibleCenter(element, shot)) return false;
  return (
    bounds.x >= 0 &&
    bounds.y >= 0 &&
    bounds.x + bounds.width <= shot.width &&
    bounds.y + bounds.height <= shot.height
  );
}

/** An activation names its element. A click reaches whatever is at its point. */
type Aim = { named: SkyElement } | { point: { x: number; y: number } };

/** What an input that can select an item was aimed at. Other clicks ask for something else. */
function selectingAim(call: SkyDesktopCall, shot: Observed["shot"]): Aim | undefined {
  if (call.name === "desktop_element" && call.args.operation === "activate") {
    const named = shot.elements[call.args.element];
    return named && { named };
  }
  if (call.name !== "desktop_click") return;
  const { x, y, element, button = "left", clicks = 1 } = call.args;
  if (button !== "left" || clicks !== 1) return;
  if (x !== undefined && y !== undefined) return { point: { x, y } };
  const target = element === undefined ? undefined : shot.elements[element];
  const point = target && visibleCenter(target, shot);
  return point && { point };
}

// Match a physical click, the same control's element id, and an Accessibility
// press. Never assume one button when more than one matches the point.
function buttonAim(call: SkyDesktopCall, shot: Observed["shot"]) {
  if (call.name === "desktop_click")
    return selectingAim({ ...call, args: { ...call.args, clicks: 1 } }, shot);
  if (
    call.name === "desktop_element" &&
    call.args.operation === "perform" &&
    /^(?:ax)?(?:press|click|activate)$/iu.test(call.args.action ?? "")
  ) {
    const named = shot.elements[call.args.element];
    return named && { named };
  }
  return selectingAim(call, shot);
}

function buttonAt(aim: Aim, shot: Observed["shot"]) {
  const buttons = shot.elements.filter(
    (item) =>
      /^(?:AX)?(?:push[ _]?)?button$/iu.test(item.role) &&
      !!(item.name || item.description) &&
      !item.state_flags.some((flag) => flag === "hidden" || flag === "invisible") &&
      hasVisibleBounds(item, shot) &&
      ("point" in aim ? covers(item, aim.point) : identity(item) === identity(aim.named)),
  );
  return buttons.length === 1 ? identity(buttons[0]!) : undefined;
}

// A transient animation can change the pixels while an export sheet stays open.
// The button's presence is a reason to check for results, never a success or failure signal.
function buttonRemains(call: SkyDesktopCall, before: Observed["shot"], after: Observed["shot"]) {
  const aim = buttonAim(call, before);
  if (!aim || before.title !== after.title) return false;
  const button = buttonAt(aim, before);
  return !!button && button === buttonAt(aim, after);
}

function buttonKey(call: ObservedAction, { window, shot }: Observed) {
  const aim = buttonAim(call, shot);
  const button = aim && buttonAt(aim, shot);
  if (!button) return;
  // A new value, checkbox setting or selection can change what the button does.
  // Ignore focus, the button's own feedback, element numbering and animations.
  const fields: string[] = [];
  for (const item of shot.elements) {
    const flags = item.state_flags;
    if (
      flags.some((flag) => flag === "hidden" || flag === "invisible" || flag === "password") ||
      item.text?.content_suppressed ||
      !hasVisibleBounds(item, shot)
    )
      continue;
    const settings = flags.filter((flag) => flag === "selected" || flag.startsWith("toggle_"));
    if (!settings.length && !item.semantic_actions.includes("set_value")) continue;
    const field = identity(item);
    if (field !== button) fields.push(JSON.stringify([field, settings.toSorted()]));
  }
  return createHash("sha256")
    .update(
      JSON.stringify([
        window.appId,
        window.pid,
        window.windowId,
        shot.title,
        button,
        fields.toSorted(),
      ]),
    )
    .digest("hex");
}

/**
 * Whether the item aimed at, and nothing elsewhere, went from unselected to selected. Items are
 * matched by place and content, because ids shift and several can share a label.
 */
function selectedAt(aim: Aim, before: Observed["shot"], after: Observed["shot"]) {
  const held = new Set(before.elements.filter(isSelected).map(identity));
  const gained = after.elements.filter((item) => isSelected(item) && !held.has(identity(item)));
  const chosen = new Set(gained.map(identity));
  const remaining = new Set(after.elements.map(identity));
  if ("named" in aim && !chosen.has(identity(aim.named))) return false;

  const aimedAt = (item: SkyElement) =>
    "named" in aim ? within(item, aim.named) || within(aim.named, item) : covers(item, aim.point);
  // A click can land on a control inside the item, whose own effect the selection does not show.
  const diverts = (element: SkyElement) =>
    "point" in aim &&
    covers(element, aim.point) &&
    !chosen.has(identity(element)) &&
    element.semantic_actions.some((action) => action === "click" || action === "toggle");

  return (
    gained.length > 0 &&
    gained.every((item) => {
      const contents = before.elements.filter((element) => within(element, item));
      return (
        aimedAt(item) &&
        contents.filter((element) => identity(element) === identity(item)).length === 1 &&
        contents.every((element) => remaining.has(identity(element)) && !diverts(element))
      );
    })
  );
}

/** The service reads `selected` from tabs and rows. These report on and off as a value instead. */
function isToggle({ role, state_flags }: SkyElement) {
  return (
    role === "checkbox" ||
    role === "radio_button" ||
    state_flags.some((flag) => flag.startsWith("toggle_"))
  );
}

function isSelected({ state_flags }: SkyElement) {
  return state_flags.includes("selected");
}

function identity(element: SkyElement) {
  const { role, name, description, bounds } = element;
  return JSON.stringify([role, name, description, valueOf(element), bounds]);
}

function covers({ bounds }: SkyElement, { x, y }: { x: number; y: number }) {
  return (
    bounds?.space === "stream_pixels" &&
    x >= bounds.x &&
    y >= bounds.y &&
    x < bounds.x + bounds.width &&
    y < bounds.y + bounds.height
  );
}

function within({ bounds }: SkyElement, outer: SkyElement) {
  return (
    bounds?.space === "stream_pixels" &&
    covers(outer, { x: bounds.x + bounds.width / 2, y: bounds.y + bounds.height / 2 })
  );
}

/** Element ids belong to one observation, so a later one must also look like the same control. */
function sameElement(a: SkyElement, b: SkyElement) {
  // Some controls take their label from their value.
  const named = a.name === b.name || a.name === valueOf(a);
  return a.role === b.role && named && a.bounds?.x === b.bounds?.x && a.bounds?.y === b.bounds?.y;
}

/**
 * A save sheet's name field after a readback. A list that loads above it moves its id, never its
 * place. Elsewhere a list can slide its next row into that place, so only the id will do.
 */
function sameField(previous: SkyElement, after: Observed["shot"]) {
  const element = after.elements[previous.element_index];
  if (element && sameElement(previous, element)) return element;
  if (!previous.bounds) return;
  const [moved, another] = after.elements.filter((other) => sameElement(previous, other));
  return another ? undefined : moved;
}

const plain = (text: string) => text.replace(/\r\n?/g, "\n").normalize("NFC");

const terminalPattern =
  /\b(?:terminal|console|shell|iterm2?|rex|ghostty|warp|kitty|alacritty|wezterm|hyper)\b/iu;
const addressBarLabel =
  /\b(?:address(?: and search)? bar|smart search field|enter address|location bar|url bar)\b|^(?:address|location|url)$/iu;

function isTerminalText(element: SkyElement, value: string, window?: SkyWindow) {
  if (element.role !== "text" && element.role !== "text_area") return false;
  if (/\b(?:terminal|console|shell)\b/iu.test(`${element.name ?? ""} ${element.description ?? ""}`))
    return true;
  return (
    (value.includes("\n") || element.text?.truncated) &&
    !!window &&
    terminalPattern.test(`${window.app} ${window.appId}`)
  );
}

function isAddressBar(element: SkyElement, shot: Observed["shot"]) {
  if (!textFields.has(element.role) || !isVisible(element, shot) || isConcealed(element))
    return false;
  if (![element.name, element.description].some((label) => label && addressBarLabel.test(label)))
    return false;
  // Stay outside web page documents so in-page inputs never pose as browser chrome.
  let node = element;
  while (node.parent_index != null) {
    if (node.parent_index >= node.element_index) return false;
    node = shot.elements[node.parent_index]!;
    if (node.role === "document") return false;
  }
  return true;
}

function clip(text: string) {
  return text.length > MAX_LABEL_CHARS ? `${text.slice(0, MAX_LABEL_CHARS)}…` : text;
}

function clipTail(text: string, max = MAX_LABEL_CHARS) {
  if (text.length <= max) return text;
  let start = text.length - max;
  if (/[\uDC00-\uDFFF]/.test(text.charAt(start))) start++;
  return `…${text.slice(start)}`;
}

function overlap(a: SkyWindow["bounds"], b: SkyWindow["bounds"]) {
  if (!a || !b) return false;
  return a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;
}

/** Where a window is in the picture of its display, rounded to whole pixels. */
function boxIn(window: SkyScreen["bounds"], { width, height, bounds }: SkyScreen) {
  const across = width / bounds.width;
  const down = height / bounds.height;
  return [
    (window.x - bounds.x) * across,
    (window.y - bounds.y) * down,
    window.width * across,
    window.height * down,
  ].map(Math.round) as [number, number, number, number];
}

/**
 * TextEdit offers only formats of the document's kind to save in. The title of the menu command
 * that switches it can lag behind, but only an editable rich text window has font controls.
 */
function textKind({ appId }: SkyWindow, { elements, accessibility }: Observed["shot"]) {
  if (
    appId.toLowerCase() !== "com.apple.textedit" ||
    !elements.some((element) =>
      isIdentified(element, { role: "AXTextArea", identifier: "First Text View" }),
    )
  )
    return;
  const sheets = nativeSheets(elements);
  // Typeface, style, size and line spacing. The popover of the window's title adds one or two.
  const boxes = elements.filter(({ role }, at) => role === "combo_box" && sheets[at] === -1);
  let kind = "This one has no font controls, so it is plain text now unless it is read-only.";
  if (boxes.length > 2)
    kind =
      "This one is rich text now: it has font controls. Make Plain Text in the Format menu (Shift+Cmd+T) switches it while no dialog is open.";
  else if (accessibility !== "complete") kind = "The kind of this one could not be read here.";
  return "TextEdit saves a document only in formats of its current kind. " + kind;
}

function describe({ pid, windowId, appId, app, title, focused, hidden, display }: SkyWindow) {
  return {
    pid,
    window_id: windowId,
    app: clip(app),
    bundle_id: clip(appId),
    title: clip(title),
    focused,
    hidden,
    display,
  };
}

const webBrowser = (id: string) =>
  `For websites use ${id}, the default browser of this computer, even if another one is in front or looks alike. If it isn't open, open it with desktop_launch_app. If it has several profiles, use the owner's personal one. Use another browser or profile only when the owner means that one.`;

/** A window may report the name of its desktop entry with or without `.desktop`. */
const entryName = (id: string) => id.toLowerCase().replace(/\.desktop$/u, "");

/** Windows that accompany another result, with a count of those that do not fit. */
function attached(windows: SkyWindow[]) {
  const windowsOmitted = Math.max(0, windows.length - MAX_WINDOWS);
  return {
    windows: windows.slice(0, MAX_WINDOWS).map(describe),
    ...(windowsOmitted && { windowsOmitted }),
  };
}

/**
 * What is in front of a window and behind it. The model keeps only its newest results, so a look
 * at one window would otherwise cost it the order of all of them.
 */
function around(windows: SkyWindow[], target: SkyWindow) {
  if (!target.bounds) return;
  const at = windows.indexOf(target);
  const touching = (part: SkyWindow[]) =>
    part
      .filter((window) => !window.hidden && overlap(window.bounds, target.bounds))
      .slice(0, MAX_WINDOWS)
      .map(describe);
  return {
    inFront: touching(windows.slice(0, at).toReversed()),
    behind: touching(windows.slice(at + 1)),
  };
}

function view(observed: Observed, png: Uint8Array, find?: string) {
  const { id, window, shot } = observed;
  const { width, height, accessibility } = shot;
  const listed = listElements(shot, find, window);
  const notes = [textKind(window, shot), listed.note].filter(Boolean).join(" ");
  return {
    id,
    window: describe({ ...window, title: shot.title }),
    width,
    height,
    ...listed,
    ...(notes && { note: notes }),
    accessibility,
    ...(canCheck(observed) && { canPlan: true as const }),
    png,
  };
}

/** Labelled or operable elements in window order, with secure text already withheld. */
function eligible({ elements, capabilities }: Observed["shot"], find: string | undefined) {
  const wanted = find?.toLowerCase();
  return elements.flatMap((element) => {
    const label = element.name || element.description;
    const shown = valueOf(element);
    // Some controls take their label from their value.
    const value = shown === label ? undefined : shown;
    const actions = element.semantic_actions.filter(
      (action) => action !== "select_text" || canSelectText(element, capabilities),
    );
    if (!label && !value && !actions.length) return [];
    if (
      wanted &&
      ![element.role, label, value].some((text) => text?.toLowerCase().includes(wanted))
    )
      return [];
    const states = element.state_flags.filter(
      (flag) => !["ax", "enabled", "focusable"].includes(flag),
    );
    return {
      element,
      label,
      value,
      truncated: shown !== undefined && element.text?.truncated,
      actions,
      states,
      selection: selectionOf(element, capabilities),
    };
  });
}

function boxOf({ bounds }: SkyElement) {
  if (bounds?.space !== "stream_pixels") return;
  const { x, y, width, height } = bounds;
  return [x, y, width, height].map(Math.round) as [number, number, number, number];
}

const isMenuTool = (name: string) =>
  name === "desktop_list_menu_commands" || name === "desktop_press_menu_command";

/** Menu titles use either form of an ellipsis, and a model can write the other one. */
const plainly = (text: string) => text.replaceAll("...", "…").toLowerCase();

const menuRows = (menu: SkyMenu) =>
  menu.commands.map(({ path, enabled, mark, shortcut }, id): SkyDesktopMenuCommand => ({
    id,
    command: path.join(" > "),
    ...(shortcut && { shortcut }),
    ...(mark && { mark }),
    ...(!enabled && { disabled: true }),
  }));

/** One page of the commands that contain `find`, in menu order. */
function pageMenu(menu: SkyMenu, find: string | undefined, skip: number) {
  const wanted = find && plainly(find);
  const rows = menuRows(menu)
    .filter(
      ({ command, shortcut }) =>
        !wanted || plainly(`${command}\n${shortcut ?? ""}`).includes(wanted),
    )
    .slice(skip);
  const page = pageRows(rows, menu);
  return { ...page, ...(page.remaining && { next: skip + page.commands.length }) };
}

/** As many commands as fit, and what to know about the menus they came from. */
function pageRows(rows: SkyDesktopMenuCommand[], menu: SkyMenu) {
  let left = MAX_ELEMENT_CHARS;
  const end = rows.findIndex((row, index) => {
    left -= JSON.stringify(row).length + 1;
    return left < 0 && index > 0;
  });
  const commands = end < 0 ? rows : rows.slice(0, end);
  const remaining = rows.length - commands.length;
  const notes = [
    !menu.focused &&
      "This window does not have the keyboard, so disabled and mark can describe another window of the app. They are checked again before a press.",
    !menu.complete && "The app did not show all of its menus, so a command can be missing here.",
  ].filter((text) => typeof text === "string");
  return {
    commands,
    remaining,
    ...(notes.length && { note: notes.join(" ") }),
  };
}

/** One page of captured elements, in id order. An element larger than a page spans several. */
function pageElements(
  shot: Observed["shot"],
  { find, element: first, offset }: Place,
): { elements: SkyDesktopElement[]; remaining: number; next?: Place } {
  const { layers } = overlayLayout(shot);
  const rest = eligible(shot, find).filter(({ element }) => element.element_index >= first);
  const page: SkyDesktopElement[] = [];
  let left = MAX_ELEMENT_CHARS - 1;
  for (const [position, item] of rest.entries()) {
    const from = position ? 0 : offset;
    const layer = layers[item.element.element_index];
    const whole = detail(item, from, Number.POSITIVE_INFINITY, layer);
    const size = JSON.stringify(whole).length + 1;
    if (size <= left) {
      page.push(whole);
      left -= size;
      continue;
    }
    const next = { find, element: item.element.element_index, offset: from };
    const remaining = rest.length - position;
    if (page.length) return { elements: page, remaining, next };
    const to = largestFit(item, from, layer);
    return {
      elements: [detail(item, from, to, layer)],
      remaining,
      next: { ...next, offset: to },
    };
  }
  return { elements: page, remaining: 0 };
}

type Eligible = ReturnType<typeof eligible>[number];

/** The label, the value and the actions count as one sequence, which `from` and `to` cut. */
function detail(
  { element, label, value, truncated, actions, states, selection }: Eligible,
  from = 0,
  to = Number.POSITIVE_INFINITY,
  layer?: OverlayLayer,
): SkyDesktopElement {
  const name = label ?? "";
  const content = value ?? "";
  const valueEnd = name.length + content.length;
  const part = <T extends { slice(start: number, end: number): T }>(whole: T, at: number) =>
    whole.slice(Math.max(0, from - at), Math.max(0, to - at));
  const labelPart = part(name, 0);
  const valuePart = part(content, name.length);
  // No operation accepts an action name long enough to be cut here.
  const actionPart = part(actions, valueEnd).map(clip);
  const box = from ? undefined : boxOf(element);
  return {
    id: element.element_index,
    role: clip(element.role),
    ...(labelPart && { label: labelPart }),
    ...(valuePart && { value: valuePart }),
    ...(truncated && { truncated: true }),
    ...(!from && states.length && { states }),
    ...(!from && layer && { layer }),
    ...(actionPart.length && { actions: actionPart }),
    ...(!from && selection && { selection }),
    ...(box && { box }),
    ...(from && { continued: true as const }),
    ...(to < valueEnd + actions.length && { partial: true as const }),
  };
}

/** The furthest cut of one element that still fits a page. It always moves forward. */
function largestFit(item: Eligible, from: number, layer?: OverlayLayer) {
  const text = `${item.label ?? ""}${item.value ?? ""}`;
  let low = from + 1;
  let high = text.length + item.actions.length;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (JSON.stringify(detail(item, from, middle, layer)).length + 2 <= MAX_ELEMENT_CHARS)
      low = middle;
    else high = middle - 1;
  }
  // Keep the two halves of a character such as an emoji together.
  const splits = /[\uD800-\uDBFF]/.test(text.charAt(low - 1));
  return splits && low - 1 > from ? low - 1 : low;
}

const collections = new Set(["browser", "grid", "list", "table", "tree"]);
const hiddenFlags = new Set(["hidden", "invisible", "offscreen"]);
const closedFlags = new Set(["collapsed", "hidden", "invisible", "offscreen"]);

type OverlayLayer = "menu" | "popover";
type OverlayKind = "dialog" | OverlayLayer;

function isHidden({ state_flags }: SkyElement) {
  return state_flags.some((flag) => hiddenFlags.has(flag));
}

function isVisible(element: SkyElement, shot: Observed["shot"]) {
  return !isHidden(element) && hasVisibleBounds(element, shot);
}

/**
 * Ranks each element by its containing open overlay (dialog, popover or menu) and marks open
 * menu/popover membership. Without an open menu or popover, keeps the exact dialog ranking:
 * 2 for the active dialog's controls, 1 inside a collection in it, and 0 for the rest.
 */
function overlayLayout(shot: Observed["shot"]) {
  const { elements } = shot;
  // The snapshot is in tree order. A parent that does not come first places nothing.
  const parents = elements.map(({ element_index, parent_index }) =>
    parent_index != null && parent_index < element_index ? parent_index : undefined,
  );
  const inMenuBar: boolean[] = [];
  const parentBlocked: boolean[] = [];
  const closedContainer: boolean[] = [];
  const candidateKind: (OverlayLayer | undefined)[] = [];
  const dialogs: (number | undefined)[] = [];

  for (const [index, element] of elements.entries()) {
    const parent = parents[index];
    const { role, state_flags, bounds } = element;
    const menuBar = role === "menu_bar" || (parent !== undefined && inMenuBar[parent]!);
    inMenuBar.push(menuBar);
    dialogs.push(role === "dialog" ? index : parent === undefined ? undefined : dialogs[parent]);

    const blocked =
      parent !== undefined &&
      (parentBlocked[parent]! ||
        closedContainer[parent]! ||
        elements[parent]!.state_flags.some((flag) => closedFlags.has(flag)));
    parentBlocked.push(blocked);

    const isPopup = role === "menu" || role === "popover";
    const closed =
      isPopup &&
      (menuBar ||
        blocked ||
        state_flags.some((flag) => closedFlags.has(flag)) ||
        (bounds != null && !hasVisibleBounds(element, shot)));
    closedContainer.push(closed);
    candidateKind.push(isPopup && !closed ? role : undefined);
  }

  // A candidate menu or popover is open only when it has at least one visible descendant.
  const hasVisibleDescendant = Array<boolean>(elements.length).fill(false);
  const openKind: (OverlayLayer | undefined)[] = Array(elements.length);
  for (let index = elements.length - 1; index >= 0; index--) {
    const kind = candidateKind[index];
    const parent = parents[index];
    if (kind !== undefined) {
      if (hasVisibleDescendant[index]) {
        openKind[index] = kind;
        if (parent !== undefined && !parentBlocked[index]) hasVisibleDescendant[parent] = true;
      }
      continue;
    }
    if (
      parent !== undefined &&
      !parentBlocked[index] &&
      !closedContainer[index] &&
      (hasVisibleDescendant[index] || isVisible(elements[index]!, shot))
    )
      hasVisibleDescendant[parent] = true;
  }

  const activeDialog = dialogs.findLast((dialog, index) => {
    const element = elements[index]!;
    return (
      dialog !== undefined &&
      element.state_flags.includes("focused") &&
      hasVisibleBounds(element, shot)
    );
  });

  const closedSubtree: boolean[] = [];
  const popupOwner: (number | undefined)[] = [];
  const layers: (OverlayLayer | undefined)[] = [];
  const implicitMenus = new Map<number, number>();
  for (const [index, element] of elements.entries()) {
    const parent = parents[index];
    const closed =
      parentBlocked[index]! ||
      closedContainer[index]! ||
      (candidateKind[index] !== undefined && openKind[index] === undefined) ||
      (parent !== undefined && closedSubtree[parent]!);
    closedSubtree.push(closed);
    if (closed) {
      popupOwner.push(undefined);
      layers.push(undefined);
      continue;
    }
    const kind = openKind[index];
    if (kind !== undefined) {
      popupOwner.push(index);
      layers.push(kind);
      continue;
    }
    const inherited = parent === undefined ? undefined : popupOwner[parent];
    const inheritedLayer = parent === undefined ? undefined : layers[parent];
    if (
      element.role === "menu_item" &&
      parent !== undefined &&
      !inMenuBar[index] &&
      (inheritedLayer !== "menu" || elements[parent]!.role === "menu_item") &&
      isVisible(element, shot)
    ) {
      const id = -(parent + 1);
      if (!implicitMenus.has(id)) implicitMenus.set(id, index);
      popupOwner.push(id);
      layers.push("menu");
      continue;
    }
    popupOwner.push(inherited);
    layers.push(isHidden(element) ? undefined : inheritedLayer);
  }

  const hasOpenPopup = openKind.some((kind) => kind !== undefined) || implicitMenus.size > 0;
  if (!hasOpenPopup) {
    const ranks: number[] = [];
    for (const [index, { role }] of elements.entries()) {
      const parent = parents[index];
      const above = parent === undefined ? 0 : ranks[parent]!;
      const opens = activeDialog === undefined ? role === "dialog" : index === activeDialog;
      const listed = parent !== undefined && collections.has(elements[parent]!.role);
      ranks.push(opens ? 2 : listed ? Math.min(above, 1) : above);
    }
    return { ranks, top: ranks.map((rank) => rank === 2), layers };
  }

  type Overlay = {
    id: number;
    kind: OverlayKind;
    parent: number | undefined;
    depth: number;
    focused: boolean;
    order: number;
  };
  const overlays = new Map<number, Overlay>();
  const owner: (number | undefined)[] = [];
  const inCollection: boolean[] = [];

  for (const [index, element] of elements.entries()) {
    const parent = parents[index];
    if (closedSubtree[index]) {
      owner.push(undefined);
      inCollection.push(false);
      continue;
    }
    const parentOverlay = parent === undefined ? undefined : owner[parent];
    const kind = openKind[index];
    const opensDialog =
      element.role === "dialog" && (activeDialog === undefined || index === activeDialog);
    const popup = popupOwner[index];
    let current = parentOverlay;
    if (kind !== undefined) {
      current = index;
      overlays.set(index, {
        id: index,
        kind,
        parent: parentOverlay,
        depth: 0,
        focused: false,
        order: index,
      });
    } else if (opensDialog) {
      current = index;
      overlays.set(index, {
        id: index,
        kind: "dialog",
        parent: parentOverlay,
        depth: 0,
        focused: false,
        order: index,
      });
    } else if (popup !== undefined && popup < 0) {
      current = popup;
      if (!overlays.has(popup))
        overlays.set(popup, {
          id: popup,
          kind: "menu",
          parent: parentOverlay,
          depth: 0,
          focused: false,
          order: implicitMenus.get(popup)!,
        });
    }
    owner.push(current);
    const entered = current !== parentOverlay;
    inCollection.push(
      !entered &&
        parent !== undefined &&
        (inCollection[parent]! || collections.has(elements[parent]!.role)),
    );
    if (
      current !== undefined &&
      element.state_flags.includes("focused") &&
      isVisible(element, shot)
    )
      overlays.get(current)!.focused = true;
  }

  for (const overlay of overlays.values()) {
    let ancestor = overlay.parent;
    while (ancestor !== undefined) {
      const above = overlays.get(ancestor);
      if (!above) break;
      if (overlay.kind !== "menu" || above.kind === "menu") overlay.depth++;
      ancestor = above.parent;
    }
  }

  const ordered = [...overlays.values()].toSorted(
    (a, b) =>
      Number(a.kind === "menu") - Number(b.kind === "menu") ||
      a.depth - b.depth ||
      Number(a.focused) - Number(b.focused) ||
      a.order - b.order,
  );
  const tiers = new Map(ordered.map((overlay, position) => [overlay.id, position + 1]));
  const topId = ordered.at(-1)?.id;
  const ranks = elements.map((_, index) => {
    const id = owner[index];
    if (id === undefined) return 0;
    const tier = tiers.get(id)!;
    return inCollection[index] ? tier * 2 - 1 : tier * 2;
  });
  const top = elements.map((_, index) => owner[index] === topId && !inCollection[index]);
  return { ranks, top, layers };
}

/**
 * Labelled or operable elements, in window order. All share one text budget: as many as possible
 * are listed at least briefly, then the rest of the budget adds detail. What holds the selection
 * or the focus, and any open overlay, comes first in both, then what is visible. The visible
 * controls of the frontmost open dialog, menu or popover get their detail before the window behind
 * it is listed at all.
 */
function listElements(shot: Observed["shot"], find: string | undefined, window?: SkyWindow) {
  const { ranks, top, layers } = overlayLayout(shot);
  const useful = eligible(shot, find).map((item) => {
    const { element, label, value, truncated, actions, states, selection } = item;
    const box = boxOf(element);
    const layer = layers[element.element_index];
    const terminal = value !== undefined && isTerminalText(element, value, window);
    const valueLimit = terminal ? MAX_TERMINAL_CHARS : MAX_LABEL_CHARS;
    const shownValue =
      value === undefined ? undefined : terminal ? clipTail(value, valueLimit) : clip(value);
    const addressBar = value !== undefined && isAddressBar(element, shot);
    const short: SkyDesktopElement = {
      id: element.element_index,
      role: clip(element.role),
      ...(label && { label: clip(label) }),
      ...((!label || addressBar || terminal) && shownValue && { value: shownValue }),
      ...(truncated && { truncated: true }),
      ...(states.length && { states }),
      ...(layer && { layer }),
    };
    const full: SkyDesktopElement = {
      ...short,
      ...(shownValue && { value: shownValue }),
      ...(actions.length && { actions }),
      ...(selection && { selection }),
      ...(box && { box }),
    };
    const brief: SkyDesktopElement = { ...short, brief: true };
    const fullSize = JSON.stringify(full).length + 1;
    const briefSize = JSON.stringify(brief).length + 1;
    const complete = fullSize <= briefSize;
    const visible = isVisible(element, shot);
    return {
      full,
      listed: complete ? full : brief,
      size: complete ? fullSize : briefSize,
      cut:
        (!!label && label.length > MAX_LABEL_CHARS) ||
        (value !== undefined && value.length > valueLimit),
      detail: complete ? 0 : fullSize - briefSize,
      visible,
      rank: visible ? ranks[element.element_index]! : 0,
      top: visible && top[element.element_index]!,
      holds:
        element.role === "dialog" ||
        addressBar ||
        states.includes("selected") ||
        states.includes("focused"),
    };
  });

  const placed = useful.toSorted(
    (a, b) => b.rank - a.rank || Number(b.visible) - Number(a.visible),
  );
  const ranked = placed.toSorted((a, b) => Number(b.holds) - Number(a.holds));
  let left = MAX_ELEMENT_CHARS - 1;
  const spend = (size: number, keep = 0) => {
    if (left - size < keep) return false;
    left -= size;
    return true;
  };
  // Selecting everything in a long list must not crowd out the controls around it.
  const chosen = new Set(
    ranked.filter(({ holds, size }) => holds && spend(size, MAX_ELEMENT_CHARS / 2)),
  );
  const list = (items: typeof useful, keep?: number) => {
    for (const item of items) if (!chosen.has(item) && spend(item.size, keep)) chosen.add(item);
  };
  const expand = (items: typeof useful, keep?: number) => {
    for (const item of items)
      if (chosen.has(item) && item.listed !== item.full && spend(item.detail, keep))
        item.listed = item.full;
  };
  const controls = ranked.filter((item) => item.top);
  // Even with very many controls, the first ones get their detail and other elements some room.
  list(controls, MAX_ELEMENT_CHARS / 4);
  expand(controls, MAX_ELEMENT_CHARS / 8);
  list(placed);
  expand(ranked);

  const listed = [...chosen].map((item) => item.listed).toSorted((a, b) => a.id - b.id);
  const omitted = useful.length - listed.length;
  const notes = [
    listed.some(({ brief }) => brief) &&
      "Elements marked brief may also have a value, actions, a text selection and a box. Their ids still work.",
    [...chosen].some(({ cut }) => cut) && "Longer labels and values are cut.",
    omitted && `${omitted} more elements are not listed.`,
  ].filter((text) => typeof text === "string");
  if (notes.length)
    notes.push("Use desktop_inspect_elements for more detail from this observation.");
  if (listed.some(({ truncated }) => truncated))
    notes.push(
      "Elements marked truncated contain only an excerpt. The missing text was not captured.",
    );
  return { elements: listed, omitted, ...(notes.length && { note: notes.join(" ") }) };
}
