import { settingsScopeFeed, type SettingsScope } from "./voice-defaults.ts";
import {
  ArrowLeft,
  AudioLines,
  Blocks,
  BookOpenText,
  Camera,
  ChartNoAxesColumn,
  Check,
  ChevronDown,
  KeyRound,
  LockKeyhole,
  MessagesSquare,
  MonitorSmartphone,
  Phone,
  Radio,
  Server,
  Settings2,
  Smartphone,
  X,
  type LucideIcon,
} from "lucide-react";
import { createPortal } from "react-dom";
import { createRoot } from "react-dom/client";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "./dropdown-menu.tsx";

// Show only the service's acknowledged defaults while a pick is pending or rejected.
export function SessionSummary({ active, session, next }: SettingsScope & { active: boolean }) {
  const identity = session ?? next;
  if (!identity) return null;
  const { personaId, personaName } = identity;
  const effort = next?.effort;
  return (
    <aside className="settings-summary" aria-label="Session settings">
      <div className="settings-person">
        <div className="settings-portrait" data-persona={personaId} aria-hidden="true">
          {personaId !== "sky" && personaId !== "kate-public" && <AudioLines />}
        </div>
        <div>
          <div className="settings-kicker">
            {session ? (active ? "In this call" : "Current session") : "New sessions"}
          </div>
          <h3>{personaId === "base" ? "Overseer" : personaName}</h3>
          {identity.voice && <p>{identity.voice}</p>}
        </div>
      </div>
      {next && (
        <div className="settings-next">
          <div className="settings-kicker">{session ? "Next session" : "Defaults"}</div>
          <dl>
            {session && (
              <>
                <dt>Persona</dt>
                <dd>{next.personaId === "base" ? "Overseer" : next.personaName}</dd>
                <dt>Voice</dt>
                <dd>{next.voice ?? "Persona default"}</dd>
              </>
            )}
            {!session && (
              <>
                <dt>Pacing</dt>
                <dd>{next.pacing}</dd>
              </>
            )}
            {next.brain && (
              <>
                <dt>Brain</dt>
                <dd>{next.brain}</dd>
              </>
            )}
            {effort && (
              <>
                <dt>Effort</dt>
                <dd>
                  {effort === "xhigh"
                    ? "Extra High"
                    : effort.charAt(0).toUpperCase() + effort.slice(1)}
                </dd>
              </>
            )}
          </dl>
        </div>
      )}
      <p className="settings-resume">
        <LockKeyhole aria-hidden="true" size={15} />
        Resuming a session keeps its original persona and voice.
      </p>
    </aside>
  );
}

const icons: Record<string, LucideIcon> = {
  voice: AudioLines,
  standing: BookOpenText,
  chat: MessagesSquare,
  pairing: Smartphone,
  camera: Camera,
  access: Radio,
  devices: MonitorSmartphone,
  "phone-line": Phone,
  plugins: Blocks,
  onepassword: KeyRound,
  usage: ChartNoAxesColumn,
  connection: Server,
  system: Settings2,
};

type Section = {
  id: string;
  title: string;
  Icon: LucideIcon;
  button: HTMLButtonElement;
  external: boolean;
};

function SectionSwitcher({
  sections,
  selected,
  mobile,
  active,
}: {
  sections: Section[];
  selected: Section;
  mobile: boolean;
  active: boolean;
}) {
  return (
    <>
      {sections.map(({ id, Icon, button }) =>
        createPortal(<Icon size={19} aria-hidden="true" />, button, id),
      )}
      {mobile && (
        <div className="settings-mobile-heading">
          <button type="button" data-close-panel>
            <ArrowLeft size={18} aria-hidden="true" />
            {active ? "Call" : "Back"}
          </button>
          <strong>Settings</strong>
        </div>
      )}
      <div className="settings-picker">
        <DropdownMenu>
          <DropdownMenuTrigger
            className="settings-picker-trigger"
            aria-label={`Settings section, ${selected.title}`}
          >
            <selected.Icon size={18} aria-hidden="true" />
            {selected.title}
            <ChevronDown size={18} aria-hidden="true" />
          </DropdownMenuTrigger>
          <DropdownMenuContent
            className="settings-section-list"
            align="start"
            sideOffset={0}
            collisionPadding={8}
          >
            {sections.map(({ id, title, button, Icon }) => (
              <DropdownMenuItem
                key={id}
                onSelect={() => button.click()}
                aria-current={id === selected.id ? "page" : undefined}
              >
                <Icon size={18} aria-hidden="true" />
                {title}
                {id === selected.id && <Check size={18} aria-hidden="true" />}
              </DropdownMenuItem>
            ))}
          </DropdownMenuContent>
        </DropdownMenu>
        {!mobile && (
          <button type="button" aria-label="Close settings" data-close-panel>
            <X size={20} aria-hidden="true" />
          </button>
        )}
      </div>
    </>
  );
}

/** Both shells supply real navigation buttons for their capabilities. The compact
 * menu invokes the same buttons so that panel-specific loading and permission
 * checks run exactly once, including after a resize. */
export function mountSettingsWorkspace(panel: HTMLElement, isCalling: () => boolean) {
  const host = document.documentElement;
  const rail = document.getElementById("settings-rail")!;
  const compact = document.getElementById("settings-switcher")!;
  const summary = document.getElementById("settings-summary")!;
  const scope = document.getElementById("settings-scope")!;
  const title = document.getElementById("settings-section-title")!;
  const root = createRoot(compact);
  const sections = Array.from(
    rail.querySelectorAll<HTMLButtonElement>("button[data-section]"),
    (button) => {
      const id = button.dataset.section!;
      return {
        id,
        title: button.innerText.trim(),
        button,
        Icon: icons[id] ?? Settings2,
        external: button.hasAttribute("data-open-" + id),
      };
    },
  );
  const pages = panel.querySelectorAll<HTMLElement>("[data-settings-page]");
  const mobile = panel.id === "settings-panel";
  const first = sections[0]!;
  let page = first;
  let previous: Section | undefined;
  let returnTo: HTMLElement | undefined;

  function sync() {
    const location = host.dataset.panel;
    const selected =
      location === "settings"
        ? page
        : sections.find((item) => item.external && item.id === location);
    if (!selected || panel.hidden) {
      if (!previous) return;
      previous = undefined;
      page = first;
      delete host.dataset.settingsPage;
      rail.hidden = true;
      root.render(null);
      if (!location) returnTo?.focus({ preventScroll: true });
      return;
    }
    const active = isCalling();
    if (previous !== selected) {
      if (!previous) {
        returnTo =
          document.activeElement instanceof HTMLElement && document.activeElement !== document.body
            ? document.activeElement
            : (document.querySelector<HTMLElement>(
                '#app-chrome-root button[aria-label="Open voice settings"], #app-chrome-root button[aria-label="Open Overseer menu"]',
              ) ?? undefined);
      }
      host.dataset.settingsPage = selected.id;
      rail.hidden = false;
      for (const section of sections) {
        if (section === selected) section.button.setAttribute("aria-current", "page");
        else section.button.removeAttribute("aria-current");
      }
      for (const element of pages) {
        element.toggleAttribute("data-inactive", element.dataset.settingsPage !== selected.id);
      }
      title.textContent = selected.title;
      scope.textContent =
        selected.id === "voice"
          ? "New sessions"
          : ["chat", "pairing", "access", "camera"].includes(selected.id)
            ? "This device"
            : "Service";
      panel.scrollTop = 0;
      if (!previous && location === "settings") panel.focus({ preventScroll: true });
      previous = selected;
    }
    root.render(
      <>
        <SectionSwitcher sections={sections} selected={selected} mobile={mobile} active={active} />
        {selected.id === "voice" &&
          createPortal(<SessionSummary {...settingsScopeFeed.get()} active={active} />, summary)}
      </>,
    );
  }

  for (const section of sections) {
    if (section.external) continue;
    section.button.addEventListener("click", () => {
      page = section;
      if (host.dataset.panel !== "settings") {
        host.dataset.panel = "settings";
        document.dispatchEvent(new CustomEvent("overseer-panel-change", { detail: "settings" }));
      }
      sync();
    });
  }
  document.addEventListener("keydown", (event) => {
    if (
      !previous ||
      document.querySelector("#analysis-companion-root:not([hidden])") ||
      event.key !== "Escape" ||
      event.defaultPrevented ||
      event.isComposing
    )
      return;
    // Leave the first Escape to the nested picker, menu or confirmation. The
    // permanent session list is itself a listbox, even behind the editor.
    if (
      document.querySelector(
        'dialog[open], :popover-open, [role="listbox"][data-state="open"], [role="menu"][data-state="open"], [role="alertdialog"][data-state="open"], [role="dialog"][data-state="open"]',
      )
    )
      return;
    event.preventDefault();
    rail.querySelector<HTMLButtonElement>("[data-close-panel]")!.click();
  });
  // Some platform shortcuts and disconnect paths bypass the menu.
  const observer = new MutationObserver(sync);
  observer.observe(host, {
    attributes: true,
    attributeFilter: ["data-panel", "data-persona", "data-activity"],
  });
  observer.observe(panel, { attributes: true, attributeFilter: ["hidden"] });
  settingsScopeFeed.subscribe(sync);
  sync();
}
