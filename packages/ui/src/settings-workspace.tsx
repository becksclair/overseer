import { LearnedSkillsSetting, type LearnedSkillsApi } from "./chat/learned-skills.tsx";
import { MemoryCheckSetting, checkTexts, type MemoryCheckApi } from "./chat/memory-check.tsx";
import { effortLabel } from "@overseer/protocol";
import { settingsScopeFeed, type SettingsScope } from "./voice-defaults.ts";
import {
  ArrowLeft,
  AudioLines,
  Blocks,
  Brain,
  BookOpenText,
  Camera,
  ChartNoAxesColumn,
  Check,
  ChevronDown,
  History,
  Images,
  KeyRound,
  LockKeyhole,
  MessagesSquare,
  MonitorSmartphone,
  Users,
  Phone,
  Radio,
  Server,
  Settings2,
  Smartphone,
  Watch,
  X,
  type LucideIcon,
} from "lucide-react";
import { createPortal } from "react-dom";
import { createRoot } from "react-dom/client";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuTrigger,
} from "./dropdown-menu.tsx";
import { AppearanceToggle } from "./halo-shell.tsx";
import { moveSelection, revealPane, selectionTop, useRevealedValue } from "./workspace-motion.ts";

function SummaryValue({ as: Tag = "dd", children }: { as?: "dd" | "h3" | "p"; children: string }) {
  const element = useRevealedValue<HTMLHeadingElement & HTMLParagraphElement>(children);
  return <Tag ref={element}>{children}</Tag>;
}

// Show only the service's acknowledged defaults while a pick is pending or rejected.
export function SessionSummary({ active, session, next }: SettingsScope & { active: boolean }) {
  const identity = session ?? next;
  if (!identity) return null;
  const { personaId, personaName } = identity;
  const effort = next?.effort;
  return (
    <aside className="settings-summary" aria-label="Who you talk to">
      <div className="settings-person">
        <div className="settings-portrait" data-persona={personaId} aria-hidden="true" />
        <div>
          <div className="settings-kicker">
            {session ? (active ? "In this call" : "Right now") : "Next time you talk"}
          </div>
          <SummaryValue as="h3">{personaName}</SummaryValue>
          {identity.voice && <SummaryValue as="p">{identity.voice}</SummaryValue>}
        </div>
      </div>
      {next && (
        <div className="settings-next">
          <div className="settings-kicker">{session ? "Next time you talk" : "Defaults"}</div>
          <dl>
            {session && (
              <>
                <dt>Persona</dt>
                <SummaryValue>{next.personaName}</SummaryValue>
                <dt>Voice</dt>
                <SummaryValue>{next.voice ?? "Persona default"}</SummaryValue>
              </>
            )}
            {!session && (
              <>
                <dt>Pacing</dt>
                <SummaryValue>{next.pacing}</SummaryValue>
              </>
            )}
            {next.brain && (
              <>
                <dt>Brain</dt>
                <SummaryValue>{next.brain}</SummaryValue>
              </>
            )}
            {effort && (
              <>
                <dt>Effort</dt>
                <SummaryValue>{effortLabel(effort)}</SummaryValue>
              </>
            )}
            {next.chat && (
              <>
                <dt>Chat</dt>
                <SummaryValue>{next.chat}</SummaryValue>
              </>
            )}
            {next.chat && next.chatEffort && (
              <>
                <dt>Chat effort</dt>
                <SummaryValue>{effortLabel(next.chatEffort)}</SummaryValue>
              </>
            )}
          </dl>
        </div>
      )}
      <p className="settings-resume">
        <LockKeyhole aria-hidden="true" size={15} />
        A call or task that is going on keeps its persona and voice.
      </p>
    </aside>
  );
}

const icons: Record<string, LucideIcon> = {
  voice: AudioLines,
  memory: Brain,
  standing: BookOpenText,
  workers: Users,
  pictures: Images,
  history: History,
  chat: MessagesSquare,
  pairing: Smartphone,
  watch: Watch,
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
  version,
}: {
  sections: Section[];
  selected: Section;
  mobile: boolean;
  active: boolean;
  version: string;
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
          <AppearanceToggle />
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
            {version && <DropdownMenuLabel>Overseer {version}</DropdownMenuLabel>}
          </DropdownMenuContent>
        </DropdownMenu>
        {!mobile && (
          <>
            <AppearanceToggle />
            <button type="button" aria-label="Close settings" data-close-panel>
              <X size={20} aria-hidden="true" />
            </button>
          </>
        )}
      </div>
    </>
  );
}

const COMPACT = "(max-width: 729px)";
const EXTERNAL_PANELS = ".devices-panel, .plugins-panel, .standing-panel";
const SURFACES = `#settings-rail, #settings-switcher, #settings-panel, .settings-panel, .usage-panel, ${EXTERNAL_PANELS}`;
const SETTINGS_BUTTON = '.halo-header [data-halo-page="settings"]';

/** Both shells supply real navigation buttons for their capabilities. The compact
 * menu invokes the same buttons so that panel-specific loading and permission
 * checks run exactly once, including after a resize. */
export function mountSettingsWorkspace(
  panel: HTMLElement,
  isCalling: () => boolean,
  checks: MemoryCheckApi & LearnedSkillsApi,
) {
  const host = document.documentElement;
  const rail = document.getElementById("settings-rail")!;
  const compact = document.getElementById("settings-switcher")!;
  const summary = document.getElementById("settings-summary")!;
  const scope = document.getElementById("settings-scope")!;
  const title = document.getElementById("settings-section-title")!;
  const root = createRoot(compact);
  createRoot(panel.querySelector('[data-settings-page="memory"]')!).render(
    <>
      <MemoryCheckSetting api={checks} />
      <LearnedSkillsSetting api={checks} />
    </>,
  );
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
  let clicked: Element | undefined;
  let frame = 0;

  function reveal(selected: Section, last: Section | undefined) {
    const small = matchMedia(COMPACT).matches;
    const step = last && sections.indexOf(selected) < sections.indexOf(last) ? -1 : 1;
    const [x, y] = !last ? [14, 0] : small ? [step * 12, 0] : [0, step * 9];
    if (!last && !small) revealPane(rail, -9, 0);
    if (selected.external) {
      for (const element of document.querySelectorAll(
        `:is(${EXTERNAL_PANELS}):not(.usage-panel) > *`,
      ))
        if (element.checkVisibility({ visibilityProperty: true })) revealPane(element, x, y);
      return;
    }
    revealPane(panel.querySelector(".halo-section-heading"), x, y);
    for (const element of pages) {
      if (element.dataset.settingsPage !== selected.id) continue;
      if (element === summary) revealPane(summary, last ? 8 : 12, 0, last ? 30 : 35);
      else revealPane(element, x, y);
    }
  }

  function restoreFocus() {
    const focused = document.activeElement;
    if (clicked && !clicked.closest(SURFACES)) return;
    if (focused && focused !== document.body && !focused.closest(SURFACES)) return;
    const target = returnTo?.isConnected
      ? returnTo
      : [...document.querySelectorAll<HTMLElement>(SETTINGS_BUTTON)].find((button) =>
          button.checkVisibility({ visibilityProperty: true }),
        );
    target?.focus({ preventScroll: true });
  }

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
      cancelAnimationFrame(frame);
      delete host.dataset.settingsPage;
      rail.hidden = true;
      root.render(null);
      if (!location) restoreFocus();
      return;
    }
    const active = isCalling();
    const memory = sections.find((item) => item.id === "memory")!;
    memory.title = checkTexts[checks.language() ?? "en"].title;
    memory.button.firstChild!.textContent = memory.title;
    if (selected === memory) title.textContent = memory.title;
    scope.hidden = selected === memory;
    if (previous !== selected) {
      if (!previous) {
        returnTo =
          document.activeElement instanceof HTMLElement && document.activeElement !== document.body
            ? document.activeElement
            : undefined;
      }
      const last = previous;
      const markFrom = last && selectionTop(last.button);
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
          ? "Next time you talk"
          : ["chat", "watch", "pairing", "access", "camera"].includes(selected.id)
            ? "This device"
            : "Service";
      panel.scrollTop = 0;
      if (!previous && location === "settings") panel.focus({ preventScroll: true });
      previous = selected;
      if (markFrom !== undefined) moveSelection(selected.button, markFrom);
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => reveal(selected, last));
    }
    root.render(
      <>
        <SectionSwitcher
          sections={sections}
          selected={selected}
          mobile={mobile}
          active={active}
          version={rail.querySelector(".app-version")?.textContent ?? ""}
        />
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
  // Safari does not focus a clicked button, so focus alone cannot show where the user went.
  document.addEventListener(
    "click",
    (event) => {
      clicked = event.target instanceof Element ? event.target : undefined;
      setTimeout(() => (clicked = undefined));
    },
    true,
  );
  document.addEventListener("keydown", (event) => {
    if (
      !previous ||
      document.querySelector("#analysis-companion-root:not([hidden])") ||
      event.key !== "Escape" ||
      event.defaultPrevented ||
      event.isComposing
    )
      return;
    if (
      document.querySelector(
        'dialog[open], :popover-open, [role="listbox"][data-state="open"], [role="menu"][data-state="open"], [role="alertdialog"][data-state="open"], [role="dialog"][data-state="open"]',
      )
    )
      return;
    event.preventDefault();
    rail.querySelector<HTMLButtonElement>("[data-close-panel]")!.click();
  });
  const observer = new MutationObserver(sync);
  observer.observe(host, {
    attributes: true,
    attributeFilter: ["data-panel", "data-persona", "data-activity"],
  });
  observer.observe(panel, { attributes: true, attributeFilter: ["hidden"] });
  settingsScopeFeed.subscribe(sync);
  sync();
}
