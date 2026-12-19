import { consumeComputerObservation, type OperatorToolBinding } from "@overseer/operator-contract";
import type { DesktopPhrase } from "@overseer/provider-openai";
import type { DesktopOwner } from "./desktop-access.ts";
import { isOverseerApp, type DesktopPreviewWindow } from "./desktop-preview.ts";
import type { SkyDesktopObservation, SkyDesktopResult } from "./sky-desktop.ts";

type Scroll = Extract<DesktopPhrase, { kind: "scroll" }>;
type Command = Extract<DesktopPhrase, { kind: "key" }>["command"];
type View = Omit<SkyDesktopObservation, "png">;

/** Apps where every key below does what it says. Any other app is left to the Brain. */
const macBrowsers = new Set(
  `com.apple.safari com.apple.safaritechnologypreview
   com.google.chrome com.google.chrome.beta com.google.chrome.dev com.google.chrome.canary
   com.brave.browser com.brave.browser.beta com.brave.browser.nightly
   org.mozilla.firefox org.mozilla.firefoxdeveloperedition org.mozilla.nightly
   com.microsoft.edgemac com.vivaldi.vivaldi org.chromium.chromium`.split(/\s+/u),
);
const linuxBrowsers = new Set(
  `brave-browser brave-browser-beta brave-browser-nightly
   google-chrome google-chrome-beta google-chrome-unstable
   chromium chromium-browser org.chromium.chromium
   firefox org.mozilla.firefox firefox-esr firefox-developer-edition
   microsoft-edge vivaldi-stable zen zen-browser`.split(/\s+/u),
);
const browsers = new Set([...macBrowsers, ...linuxBrowsers]);
const tabbed = new Set([...browsers, "com.apple.finder", "com.apple.terminal"]);
const macOnlyApps = new Set([
  "com.apple.safari",
  "com.apple.safaritechnologypreview",
  "com.apple.finder",
  "com.apple.terminal",
  "com.google.chrome",
  "com.google.chrome.beta",
  "com.google.chrome.dev",
  "com.google.chrome.canary",
  "com.brave.browser",
  "com.brave.browser.beta",
  "com.brave.browser.nightly",
  "com.microsoft.edgemac",
  "com.vivaldi.vivaldi",
]);

const UNCHANGED = "I sent that, but nothing changed on screen.";
const UNCHANGED_YET = "I sent that, but nothing has changed on screen yet.";
const UNSURE = "I sent that, but I couldn't tell whether it worked.";
const macCommands: Record<Command, { key: string; done: string; same: string }> = {
  next_tab: { key: "Cmd+Shift+]", done: "Moved to the next tab.", same: UNCHANGED },
  previous_tab: { key: "Cmd+Shift+[", done: "Moved to the previous tab.", same: UNCHANGED },
  back: { key: "Cmd+[", done: "Went back.", same: UNCHANGED_YET },
  forward: { key: "Cmd+]", done: "Went forward.", same: UNCHANGED_YET },
  reload: {
    key: "Cmd+R",
    done: "I sent the reload.",
    same: "I sent the reload. The page looks the same.",
  },
};
const linuxCommands: Record<Command, { key: string; done: string; same: string }> = {
  next_tab: { key: "Ctrl+Tab", done: "Moved to the next tab.", same: UNCHANGED },
  previous_tab: { key: "Ctrl+Shift+Tab", done: "Moved to the previous tab.", same: UNCHANGED },
  back: { key: "Alt+Left", done: "Went back.", same: UNCHANGED_YET },
  forward: { key: "Alt+Right", done: "Went forward.", same: UNCHANGED_YET },
  reload: {
    key: "Ctrl+R",
    done: "I sent the reload.",
    same: "I sent the reload. The page looks the same.",
  },
};

function commandFor(appId: string, command: Command) {
  const app = appId.toLowerCase();
  const isLinuxApp =
    (!macOnlyApps.has(app) && linuxBrowsers.has(app) && !macBrowsers.has(app)) ||
    (process.platform === "linux" && !macOnlyApps.has(app));
  return isLinuxApp ? linuxCommands[command] : macCommands[command];
}

/** Wheel notches of 3 lines. The half and full page are estimates. */
const notches = { step: 3, half: 4, page: 7 } satisfies Record<Scroll["amount"], number>;

function knows(appId: string, phrase: DesktopPhrase) {
  const app = appId.toLowerCase();
  if (isOverseerApp(app)) return false;
  if (phrase.kind !== "key") return true;
  return (phrase.command.endsWith("_tab") ? tabbed : browsers).has(app);
}

/** A video or a clock changes the picture too, so only a new title or tab shows where a key led. */
function place({ window, elements }: View) {
  const tabs = elements.filter(
    ({ role, states }) => /tab/iu.test(role) && states?.includes("selected"),
  );
  return JSON.stringify([window.title, tabs.map(({ label }) => label)]);
}

/** Pages such as document editors can take the navigation keys as edits. */
function editing({ elements }: View) {
  return elements.some(
    ({ role, states, actions, brief }) =>
      states?.includes("focused") &&
      (brief || actions?.includes("set_value") || /text|combo|search/iu.test(role)),
  );
}

/**
 * Runs the few phrases that need no Brain turn. The caller supplies the same desktop binding the
 * Brain gets, which keeps the grant, speech hold, Stop and telemetry in force for every input.
 */
export function createDesktopPhrases() {
  let last: { owner: DesktopOwner; scroll: Scroll; pid: number; windowId: number } | undefined;
  const repeats = (from: typeof last, owner: DesktopOwner, pid: number, windowId: number) =>
    from?.owner === owner && from.pid === pid && from.windowId === windowId;

  function fits(phrase: DesktopPhrase, owner: DesktopOwner, view: View, previous: typeof last) {
    const { window, elements, accessibility } = view;
    if (!window.focused || window.hidden || !knows(window.bundle_id, phrase)) return false;
    if (elements.some(({ role }) => role === "dialog")) return false;
    if (phrase.kind === "again") return repeats(previous, owner, window.pid, window.window_id);
    if (phrase.kind === "scroll" || phrase.command.endsWith("_tab")) return true;
    return accessibility === "complete" && !editing(view);
  }

  return {
    /** A first look at the last known front window, before the request is taken from the judge. */
    allows(owner: DesktopOwner, phrase: DesktopPhrase, front?: DesktopPreviewWindow) {
      if (!front) return phrase.kind === "scroll";
      if (phrase.kind === "again" && !repeats(last, owner, front.pid, front.windowId)) return false;
      return knows(front.appId, phrase);
    },
    /** Other desktop work came between, so "again" no longer has anything to repeat. */
    forget() {
      last = undefined;
    },
    /**
     * Undefined means no input was attempted and the Brain can take the request. Once one was,
     * this is its only attempt, and a missing answer leaves the explanation to the host.
     */
    async run(
      phrase: DesktopPhrase,
      owner: DesktopOwner,
      binding: OperatorToolBinding,
      signal: AbortSignal,
    ): Promise<{ answer?: string } | undefined> {
      const invoke = async (name: string, args: object) => {
        const call = { toolCallId: crypto.randomUUID(), signal };
        const result = await consumeComputerObservation(
          await binding.invoke(name, args, call),
          async ({ data }) => data as SkyDesktopResult,
          "desktop",
        );
        if (!result) throw new Error("Missing desktop result");
        return result;
      };

      // Whatever happens to this request, "again" must not reach past it.
      const previous = last;
      last = undefined;
      const look = await invoke("desktop_observe", {});
      if (look.kind !== "observation" || !fits(phrase, owner, look.observation, previous)) return;
      const { id: observation, window, width, height } = look.observation;
      // The check above lets "again" through only with a scroll to repeat.
      const scroll = phrase.kind === "scroll" ? phrase : previous?.scroll;

      let result: SkyDesktopResult;
      if (phrase.kind === "key")
        result = await invoke("desktop_press_key", {
          observation,
          key: commandFor(window.bundle_id, phrase.command).key,
        });
      else
        result = await invoke("desktop_scroll", {
          observation,
          x: Math.floor(width / 2),
          y: Math.floor(height / 2),
          direction: scroll!.direction,
          notches: notches[scroll!.amount],
        });

      const unchanged = result.kind === "action" && result.effect === "unchanged";
      // A refused or uncertain input can't support a report, so this sets the host's explanation.
      if (!binding.desktop?.canReport?.(unchanged ? "observed" : "effect")) return {};
      if (result.kind !== "action" || !result.completed || result.effect === "unknown") return {};
      if (phrase.kind === "key") {
        const { done, same } = commandFor(window.bundle_id, phrase.command);
        if (unchanged) return { answer: same };
        const led = result.observation && place(result.observation) !== place(look.observation);
        return { answer: led || phrase.command === "reload" ? done : UNSURE };
      }
      if (unchanged)
        return { answer: result.note ? "It doesn't scroll any further that way." : UNCHANGED };
      last = { owner, scroll: scroll!, pid: window.pid, windowId: window.window_id };
      return { answer: `Scrolled ${scroll!.direction}.` };
    },
  };
}
