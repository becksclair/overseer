import { History, Moon, ScanEye, Settings, Sun } from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";
import { animatePane, revealPane } from "./workspace-motion.ts";

export type Appearance = "light" | "dark";

/** The appearance on screen: the saved choice where a client stores one, else its window's. */
export function isDark() {
  const choice = document.documentElement.dataset.appearance;
  return choice ? choice === "dark" : matchMedia("(prefers-color-scheme: dark)").matches;
}

function watchAppearance(changed: () => void) {
  const system = matchMedia("(prefers-color-scheme: dark)");
  system.addEventListener("change", changed);
  document.addEventListener("overseer-appearance-change", changed);
  return () => {
    system.removeEventListener("change", changed);
    document.removeEventListener("overseer-appearance-change", changed);
  };
}

export function useDark() {
  return useSyncExternalStore(watchAppearance, isDark, () => true);
}

/** Each client applies and saves the choice its own way. */
export function onAppearanceChoice(apply: (next: Appearance) => void) {
  document.addEventListener("overseer-appearance-choose", (event) =>
    apply((event as CustomEvent<Appearance>).detail),
  );
}

export function AppearanceToggle() {
  const dark = useDark();
  const next: Appearance = dark ? "light" : "dark";
  const Icon = dark ? Sun : Moon;
  return (
    <button
      type="button"
      className="appearance-toggle"
      aria-label={`Switch to ${next} mode`}
      title={`Switch to ${next} mode`}
      onClick={() =>
        document.dispatchEvent(new CustomEvent("overseer-appearance-choose", { detail: next }))
      }
    >
      <Icon key={next} aria-hidden="true" />
    </button>
  );
}

function useWorkspaceMotion(panel: string | undefined, dark: boolean) {
  const previous = useRef({ panel, dark });
  useLayoutEffect(() => {
    const before = previous.current;
    previous.current = { panel, dark };
    if (
      document.documentElement.dataset.analysisMode ||
      document.querySelector("#analysis-mode-toggle[aria-busy=true]")
    )
      return;

    const conversation = "#conversation-panel, #chat-drawer";
    if (before.dark !== dark) {
      const panes =
        panel === "sessions"
          ? "#sessions-panel"
          : panel
            ? "#settings-rail, #settings-panel, .settings-panel, .usage-panel, .plugins-panel, .standing-panel, .devices-panel"
            : conversation;
      for (const pane of document.querySelectorAll(panes))
        if (pane.checkVisibility({ visibilityProperty: true }))
          animatePane(pane, [{ opacity: 0.6 }, { opacity: 1 }], { duration: 175 });
    } else if (before.panel && !panel) {
      if (before.panel !== "sessions") revealPane(document.querySelector(".voice-stage"), -8, 0);
      revealPane(document.querySelector(conversation), 12, 0, 25);
    }
  }, [panel, dark]);
}

/**
 * The header of every Overseer client. The host page supplies `#halo-navigation` at the start of
 * its header and renders this at the end. `data-shell` on the root picks the arrangement: tabs
 * beside the brand when the call and conversation share the window, icons on a phone.
 */
export function HaloNavigation({
  panel,
  onPanel,
}: {
  panel: string | undefined;
  onPanel: (panel?: "sessions" | "settings") => void;
}) {
  useWorkspaceMotion(panel, useDark());
  useEffect(() => {
    if (!panel) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (
        event.key !== "Escape" ||
        event.defaultPrevented ||
        event.isComposing ||
        [
          ...document.querySelectorAll(
            'dialog[open], :popover-open, [role="listbox"], [role="menu"], [role="alertdialog"]',
          ),
        ].some((layer) => layer.checkVisibility())
      )
        return;
      event.preventDefault();
      onPanel();
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [panel, onPanel]);
  const sessions = panel === "sessions";
  const settings = panel !== undefined && !sessions;
  const sessionsButton = (
    <button
      type="button"
      data-halo-page="sessions"
      aria-label="Sessions"
      title="Sessions"
      aria-expanded={sessions}
      aria-controls="sessions-panel"
      onClick={() => onPanel(sessions ? undefined : "sessions")}
    >
      <History aria-hidden="true" />
      <span>Sessions</span>
    </button>
  );
  const openSettings = () => {
    if (!settings) onPanel("settings");
  };
  return (
    <>
      {createPortal(
        <>
          <span className="halo-brand">
            <ScanEye aria-hidden="true" />
            Overseer
          </span>
          {sessionsButton}
          <div className="halo-tabs">
            <button
              type="button"
              data-halo-page="call"
              aria-current={!panel ? "page" : undefined}
              onClick={() => onPanel()}
            >
              Call
            </button>
            <button
              type="button"
              data-halo-page="settings"
              aria-current={settings ? "page" : undefined}
              onClick={openSettings}
            >
              Settings
            </button>
          </div>
        </>,
        document.getElementById("halo-navigation")!,
      )}
      <AppearanceToggle />
      <div className="halo-shortcuts">
        <button
          type="button"
          data-halo-page="settings"
          aria-label="Settings"
          title="Settings"
          aria-current={settings ? "page" : undefined}
          onClick={openSettings}
        >
          <Settings aria-hidden="true" />
        </button>
        {sessionsButton}
      </div>
    </>
  );
}
