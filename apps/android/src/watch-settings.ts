import type { PluginListenerHandle } from "@capacitor/core";

/** What `WatchUpdate.java` says about the watch and the update. */
export type WatchState = {
  phase:
    | "idle"
    | "checking"
    | "guide"
    | "pairing"
    | "connecting"
    | "sending"
    | "installing"
    | "confirm"
    | "starting"
    | "done"
    | "failed";
  step?: "developer" | "options" | "network" | "debugging" | "pair" | "code" | "hotspot";
  /** The version that this phone carries. */
  available?: string;
  watch?: string;
  /** What the watch reports. Absent while no Overseer answers there. */
  installed?: string;
  isCurrent: boolean;
  isLooking: boolean;
  /** It goes through wireless debugging instead of Android's own link. */
  isOverWifi: boolean;
  isHotspot: boolean;
  /** The watch did not show up on the Wi-Fi that this phone is on. */
  isApart: boolean;
  isMissing: boolean;
  isWaiting: boolean;
  isWrongCode: boolean;
  percent: number;
  reason?: string;
  detail?: string;
};

export type WatchUpdatePlugin = {
  look(): Promise<WatchState>;
  start(): Promise<void>;
  cancel(): Promise<void>;
  next(): Promise<void>;
  back(): Promise<void>;
  enterCode(options: { code: string }): Promise<void>;
  openHotspotSettings(): Promise<void>;
  addListener(
    event: "changed",
    listener: (state: WatchState) => void,
  ): Promise<PluginListenerHandle>;
};

type Tap = "look" | "start" | "cancel" | "next" | "back" | "openHotspotSettings";

export type WatchView = {
  tone: "ready" | "action" | "fallback" | "off";
  title: string;
  detail: string;
  /** Between 0 and 100 where it is known. */
  percent?: number;
  asksCode?: boolean;
  /** The first one is what the owner most likely wants. */
  taps: { tap: Tap; label: string }[];
};

const STOP = { tap: "cancel", label: "Stop" } as const;
const BACK = { tap: "back", label: "Back" } as const;
const LOOK = { tap: "look", label: "Check again" } as const;
const RETRY = { tap: "start", label: "Try again" } as const;
const HOTSPOT = { tap: "openHotspotSettings", label: "Open hotspot settings" } as const;

const done = (label: string) => ({ tap: "next", label }) as const;

function guide(state: WatchState): WatchView {
  const step = (title: string, detail: string, ...taps: WatchView["taps"]): WatchView => ({
    tone: "action",
    title,
    detail,
    taps: [...taps, STOP],
  });

  switch (state.step) {
    case "developer":
      return step(
        "Turn on developer options on the watch",
        "On the watch, open Settings › About watch › Software information and tap Software version five times.",
        done("Done"),
      );
    case "options":
      return step(
        "Switch on two developer options",
        "On the watch, open Settings › Developer options. Switch on ADB debugging and Turn off automatic Wi-Fi.",
        done("Both are on"),
        BACK,
      );
    case "network":
      return state.isHotspot
        ? step(
            "Connect the watch to this phone's hotspot",
            "On the watch, open Settings › Connections › Wi-Fi and choose this phone's hotspot. Its name and password are in the hotspot settings here.",
            done("It is connected"),
            HOTSPOT,
            BACK,
          )
        : step(
            "Connect the watch to the same Wi-Fi as this phone",
            "On the watch, open Settings › Connections › Wi-Fi and choose the network that this phone is on.",
            done("It is connected"),
            BACK,
          );
    case "debugging":
      if (state.isWaiting)
        return {
          tone: "off",
          title: "Looking for the watch",
          detail: "Keep its screen on. It goes on by itself once the watch shows up.",
          taps: [BACK, STOP],
        };
      return step(
        state.isMissing
          ? "The watch has not shown up"
          : "Switch on Wireless debugging on the watch",
        `${state.isMissing ? "Check that it is on this phone's hotspot. Then switch Wireless debugging off and on again." : ""} On the watch, open Settings › Developer options › Wireless debugging and switch it on. If it asks about this network, tick Always allow and tap Allow.`.trim(),
        done("It is on"),
        BACK,
      );
    case "pair":
      return step(
        "Show the pairing code on the watch",
        "On the watch, open Settings › Developer options › Wireless debugging › Pair new device.",
      );
    case "code":
      return {
        ...step(
          state.isWrongCode ? "The code did not match" : "Enter the code from the watch",
          state.isWrongCode
            ? "Enter the six digits that the watch shows now."
            : "Enter the six digits that the watch shows. This is only needed once.",
        ),
        asksCode: true,
      };
    default:
      return state.isApart
        ? step(
            "Switch on this phone's hotspot",
            "The watch cannot be found on this Wi-Fi. Many hotel and guest networks keep devices apart. On the hotspot they reach each other.",
            HOTSPOT,
            { tap: "back", label: "Try this Wi-Fi again" },
          )
        : step(
            "Switch on this phone's hotspot",
            "This phone is not on Wi-Fi. The watch can connect to its hotspot instead.",
            HOTSPOT,
          );
  }
}

const failed = (title: string, next: string): WatchView => ({
  tone: "fallback",
  title,
  detail: next,
  taps: [RETRY],
});

function failure({ reason, detail }: WatchState): WatchView {
  switch (reason) {
    case "in_call":
      return failed("A call is going on through the watch", "End it, then update the watch.");
    case "newer":
      return failed(
        "The watch has a newer version",
        `It has ${detail}. Update Overseer on this phone first.`,
      );
    case "storage":
      return failed(
        "The watch has no room for the update",
        "Remove an app, photos or music from the watch, then try again.",
      );
    case "declined":
      return failed(
        "The update was declined on the watch",
        "Try again and choose Install when the watch asks.",
      );
    case "link_lost":
      return failed(
        "The connection to the watch was lost",
        "Keep the watch close to this phone with Bluetooth on, then try again.",
      );
    case "silent":
      return failed(
        "The watch stopped answering",
        "Restart the watch and open Overseer on it, then try again.",
      );
    case "wifi_lost":
      return failed(
        "The Wi-Fi connection to the watch was lost",
        "Keep the watch close to this phone and its screen on, then try again.",
      );
    case "refused":
      return failed(
        "The watch did not accept the app",
        `If Overseer is already on the watch, remove it there and try again. The watch said: ${detail}`,
      );
    default:
      return failed("The watch could not be updated", `Try again. What went wrong: ${detail}`);
  }
}

function finished(state: WatchState): WatchView {
  const tidy = state.isOverWifi
    ? " Later updates go over Bluetooth. You can switch Wireless debugging and Turn off automatic Wi-Fi off again on the watch."
    : "";
  if (!state.isCurrent)
    return {
      tone: "action",
      title: `Overseer ${state.available} is installed on the watch`,
      detail: `It has not connected to this phone yet. Open Overseer on the watch, then check again.${tidy}`,
      taps: [LOOK],
    };
  return {
    tone: "ready",
    title: `The watch has Overseer ${state.installed}`,
    detail: `The update is done.${tidy}`,
    taps: [LOOK],
  };
}

function idle(state: WatchState): WatchView {
  const { available, watch, installed } = state;
  if (!available)
    return {
      tone: "off",
      title: "This build does not carry the watch app",
      detail: "Install a release of Overseer on this phone to update the watch from here.",
      taps: [],
    };
  if (state.isLooking)
    return { tone: "off", title: "Asking the watch", detail: "This takes a moment.", taps: [] };
  if (state.isCurrent)
    return {
      tone: "ready",
      title: "The watch is up to date",
      detail: "It has the same version as this phone.",
      taps: [LOOK],
    };
  if (installed)
    return {
      tone: "action",
      title: "The watch has another version",
      detail: `Update it to ${available}, the version of this phone.`,
      taps: [{ tap: "start", label: "Update watch app" }, LOOK],
    };
  if (watch)
    return {
      tone: "action",
      title: "Overseer did not answer on the watch",
      detail:
        "It is not installed there, or too old to be updated by itself. Installing it takes a few steps on the watch, shown here one by one.",
      taps: [{ tap: "start", label: "Install watch app" }, LOOK],
    };
  return {
    tone: "off",
    title: "No watch is connected",
    detail:
      "Switch on Bluetooth on this phone and the watch, then check again. Without Bluetooth, the app can still be installed over Wi-Fi.",
    taps: [LOOK, { tap: "start", label: "Install over Wi-Fi" }],
  };
}

const busy = (title: string, detail: string, percent?: number, canStop = true): WatchView => ({
  tone: "off",
  title,
  detail,
  percent,
  taps: canStop ? [STOP] : [],
});

export function watchView(state: WatchState): WatchView {
  switch (state.phase) {
    case "idle":
      return idle(state);
    case "checking":
      return busy(
        "Looking for the watch",
        state.isOverWifi
          ? "Checking whether it can be reached over Wi-Fi."
          : "Asking which version it has.",
      );
    case "guide":
      return guide(state);
    case "pairing":
      return busy("Pairing with the watch", "Leave the code on its screen.");
    case "connecting":
      return busy("Connecting to the watch", "Keep its screen on.");
    case "sending":
      return busy(
        "Sending the app to the watch",
        state.isOverWifi
          ? "Keep the watch's screen on and Overseer open here."
          : "Keep the watch close and Overseer open here. Over Bluetooth this can take a few minutes.",
        state.percent,
      );
    case "installing":
      return busy("The watch is installing the app", "It starts by itself.", undefined, false);
    case "confirm":
      return {
        tone: "action",
        title: "Confirm the update on the watch",
        detail: "Tap Install there. If it does not ask, open its notification “Update ready”.",
        taps: [STOP],
      };
    case "starting":
      return busy("Starting Overseer on the watch", "Checking its version.", undefined, false);
    case "done":
      return finished(state);
    case "failed":
      return failure(state);
  }
}

function element<K extends keyof HTMLElementTagNameMap>(tag: K, className = "") {
  const created = document.createElement(tag);
  created.className = className;
  return created;
}

/** A screen reader reads out every change, also one to the same text. */
function write(target: HTMLElement, text: string) {
  if (target.textContent !== text) target.textContent = text;
}

/** Fills the watch page of the settings. Returns what to call when the owner opens it. */
export function mountWatchSettings(
  root: HTMLElement,
  plugin: WatchUpdatePlugin,
  showError: (error: unknown) => void,
) {
  const versions = element("dl", "watch-versions");
  const fact = (name: string) => {
    const term = element("dt");
    term.textContent = name;
    const value = element("dd");
    versions.append(term, value);
    return value;
  };
  const watch = fact("Watch");
  const installed = fact("On the watch");
  const available = fact("On this phone");

  const status = element("div", "phone-audio-status");
  status.setAttribute("role", "status");
  const title = element("strong", "phone-audio-status__title");
  const detail = element("p", "phone-audio-status__detail");
  status.append(title, detail);

  const progress = element("div", "watch-progress");
  const bar = element("progress");
  bar.max = 100;
  bar.setAttribute("aria-label", "Sent to the watch");
  const percent = element("span");
  progress.append(bar, percent);

  const code = element("label", "phone-line-field");
  const digits = element("input");
  digits.inputMode = "numeric";
  digits.autocomplete = "off";
  digits.maxLength = 6;
  digits.placeholder = "123456";
  code.append("Pairing code", digits);

  const taps = element("div", "watch-taps");
  root.classList.add("phone-line-card");
  root.append(versions, status, progress, code, taps);

  let labels = "";
  function render(state: WatchState) {
    const view = watchView(state);
    write(watch, state.watch ?? "Not connected");
    write(installed, state.installed ?? (state.watch ? "Not known" : "–"));
    write(available, state.available ?? "–");

    status.dataset.tone = view.tone;
    write(title, view.title);
    write(detail, view.detail);

    const sent = view.percent ?? -1;
    progress.hidden = sent < 0;
    bar.value = Math.max(sent, 0);
    write(percent, `${sent} %`);

    if (code.hidden && view.asksCode) digits.value = "";
    code.hidden = !view.asksCode;
    digits.setAttribute("aria-invalid", String(state.isWrongCode));

    // A button that is replaced while a finger is on it does nothing.
    const wanted = JSON.stringify(view.taps);
    if (wanted === labels) return;
    labels = wanted;
    taps.replaceChildren(
      ...view.taps.map(({ tap, label }, at) => {
        const button = element(
          "button",
          at || tap === "cancel" ? "button" : "button button--primary",
        );
        button.type = "button";
        button.textContent = label;
        button.addEventListener("click", () => void plugin[tap]().catch(showError));
        return button;
      }),
    );
  }

  digits.addEventListener("input", () => {
    digits.value = digits.value.replace(/\D/g, "");
    if (digits.value.length < 6) return;
    void plugin.enterCode({ code: digits.value }).catch(showError);
    digits.value = "";
  });

  progress.hidden = code.hidden = true;
  void plugin.addListener("changed", render).catch(showError);
  return () => void plugin.look().then(render).catch(showError);
}
