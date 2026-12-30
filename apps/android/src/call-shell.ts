import { callUsageRollupSchema } from "@overseer/protocol";
import {
  formatCallTime,
  receiptForCall,
  summarizeCallCost,
  type UsageCurrentCall,
} from "@overseer/ui/call-cost";
import type { DrawerAttention, DrawerMode } from "./chat-drawer.ts";

export type CallPhase = "idle" | "permission" | "connecting" | "active" | "ending";
export type CallLayout = "phone" | "wide" | "stacked";
export type CallGeometry = {
  layout: CallLayout;
  /** The orb sits beside the name and controls. */
  side: boolean;
  /** The keyboard left no room for the page header. */
  tight: boolean;
  /** Height of the compact call header above an open conversation. */
  head: number;
};

export function resolveCallGeometry(width: number, height: number): CallGeometry {
  const phone = width < 680 || (height < 490 && width < 1000);
  return {
    layout: phone ? "phone" : height > width && height >= 880 ? "stacked" : "wide",
    side: phone && ((width > height && height < 590) || height < 420),
    tight: phone && height < 300,
    head: height < 425 ? 84 : 108,
  };
}

/** Ignore cost updates from other sessions and previous calls in this conversation. */
export function currentCallCost(rollup: unknown, call: UsageCurrentCall | undefined) {
  if (!call) return;
  const parsed = callUsageRollupSchema.safeParse(rollup);
  const own = receiptForCall(parsed.data, call);
  return own && summarizeCallCost(own);
}

type Persona = { id?: string; name?: string };

export function mountCallShell(options: {
  stage: HTMLElement;
  /** Holds the composer; a focused field here pins the layout while the keyboard is up. */
  conversation: HTMLElement;
  orb: HTMLElement;
  name: HTMLElement;
  meter: HTMLElement;
  onMeterClose: () => void;
  time: HTMLElement;
  cost: HTMLElement;
  /** Spoken qualifiers for the cost, such as an estimate. */
  costNote: HTMLElement;
  announcer: HTMLElement;
  /** Pending cards, most urgent first. Their own visibility is the source of truth. */
  attention: readonly { element: HTMLElement; kind: DrawerAttention }[];
  drawer: {
    setMode(mode: DrawerMode, startCall?: boolean): void;
    setAttention(attention: DrawerAttention | undefined): void;
  };
  onFieldChange?: (field: "dark" | "compact" | undefined) => void;
  now?: () => number;
}) {
  const root = document.documentElement;
  const now = options.now ?? (() => performance.now());
  let phase: CallPhase = "idle";
  let enrolled = false;
  let geometry = resolveCallGeometry(window.innerWidth, window.innerHeight);
  let viewport = { width: window.innerWidth, height: window.innerHeight };
  let drawerOpen = false;
  let call: UsageCurrentCall | undefined;
  let startedAt: number | undefined;
  let clock: ReturnType<typeof setInterval> | undefined;
  let attention: DrawerAttention | undefined;
  let returnFocus = false;

  const inCall = () => phase === "connecting" || phase === "active" || phase === "ending";
  /** The field belongs to the enrolled app, so it stays between calls. */
  const shown = () => enrolled || inCall();
  const phoneField = () => shown() && geometry.layout === "phone";
  const compact = () => phoneField() && drawerOpen;

  function renderClock() {
    if (startedAt !== undefined) options.time.textContent = formatCallTime(now() - startedAt);
  }

  function setCost(cost?: ReturnType<typeof summarizeCallCost>) {
    options.cost.textContent = cost?.short ?? "";
    options.cost.hidden = !cost;
    options.costNote.textContent = cost?.full ?? "";
  }

  function renderField() {
    if (compact()) options.stage.dataset.haloLayout = "compact";
    else delete options.stage.dataset.haloLayout;
    options.onFieldChange?.(phoneField() ? (drawerOpen ? "compact" : "dark") : undefined);
  }

  function renderLayout(startCall = false) {
    const split = shown() && geometry.layout !== "phone";
    root.dataset.shell = split ? "wide" : "phone";
    if (inCall()) root.dataset.call = phase;
    else delete root.dataset.call;

    if (shown()) {
      root.dataset.callLayout = geometry.layout;
      root.toggleAttribute("data-call-side", geometry.side);
      root.toggleAttribute("data-call-tight", geometry.tight);
      root.style.setProperty("--call-head", geometry.head + "px");
    } else {
      delete root.dataset.callLayout;
      root.toggleAttribute("data-call-side", false);
      root.toggleAttribute("data-call-tight", false);
      root.style.removeProperty("--call-head");
    }
    options.drawer.setMode(split ? "split" : "sheet", startCall);
    renderField();
  }

  function resize() {
    const next = { width: window.innerWidth, height: window.innerHeight };
    const active = document.activeElement;
    const typing =
      active !== null &&
      options.conversation.contains(active) &&
      active.matches("textarea, input, [contenteditable]");
    // The software keyboard shortens the viewport. Typing must not swap the layout underneath it,
    // so compare with the last size that had no keyboard rather than the previous step.
    const keyboard = typing && next.width === viewport.width && next.height < viewport.height;
    if (!keyboard) viewport = next;
    const measured = resolveCallGeometry(next.width, next.height);
    geometry = keyboard ? { ...measured, layout: geometry.layout } : measured;
    if (geometry.layout !== "phone") geometry = { ...geometry, side: false, tight: false };
    if (shown()) renderLayout();
  }

  function renderAttention() {
    const next = options.attention.find(
      ({ element }) => !element.hidden && element.dataset.visible !== "false",
    )?.kind;
    if (next === attention) return;
    attention = next;
    options.drawer.setAttention(next);
    options.announcer.textContent =
      !inCall() || !next ? "" : next === "question" ? "Question waiting." : "Request to review.";
  }

  window.addEventListener("resize", resize);
  const cards = new MutationObserver(renderAttention);
  for (const { element } of options.attention)
    cards.observe(element, { attributes: true, attributeFilter: ["hidden", "data-visible"] });

  document.addEventListener("overseer-usage-updated", (event) => {
    const cost = currentCallCost(
      (event as CustomEvent<{ rollup?: unknown } | undefined>).detail?.rollup,
      call,
    );
    if (cost) setCost(cost);
  });

  options.meter.addEventListener("click", () => {
    returnFocus = true;
  });
  document.addEventListener("overseer-panel-change", (event) => {
    if (!returnFocus || (event as CustomEvent<string | undefined>).detail) return;
    returnFocus = false;
    requestAnimationFrame(() => {
      if (!options.meter.hidden) options.meter.focus({ preventScroll: true });
    });
  });

  root.dataset.shell = "phone";
  setCost();
  options.meter.hidden = true;

  return {
    get inCall() {
      return inCall();
    },
    get compact() {
      return compact();
    },
    headHeight: () => geometry.head,

    setEnrolled(next: boolean) {
      if (enrolled === next) return;
      enrolled = next;
      renderLayout();
    },

    setPhase(next: CallPhase) {
      const wasInCall = inCall();
      phase = next;
      if (inCall() && !wasInCall) {
        viewport = { width: window.innerWidth, height: window.innerHeight };
        geometry = resolveCallGeometry(viewport.width, viewport.height);
        renderLayout(true);
      } else if (wasInCall || inCall()) renderLayout();

      if (phase === "active" && clock === undefined) {
        startedAt ??= now();
        renderClock();
        options.meter.hidden = false;
        clock = setInterval(renderClock, 1000);
      }
      if (phase === "ending" && clock !== undefined) {
        clearInterval(clock);
        clock = undefined;
      }
      if (!inCall() && wasInCall) {
        clearInterval(clock);
        clock = startedAt = undefined;
        call = undefined;
        options.meter.hidden = true;
        options.onMeterClose();
        returnFocus = false;
        setCost();
      }
    },

    /** The call was already up before the app showed it. */
    startedAgo(ms: number) {
      startedAt = now() - ms;
    },

    trackCost(identity: UsageCurrentCall) {
      call = identity;
      setCost();
    },

    setPersona({ id, name }: Persona) {
      for (const element of [root, options.stage]) {
        if (id) element.dataset.persona = id;
        else delete element.dataset.persona;
      }
      options.name.textContent = name ?? "";
    },

    drawerOpened(open: boolean) {
      drawerOpen = open;
      renderField();
    },

    animateDrawer(apply: () => void) {
      const before = options.orb.getBoundingClientRect();
      apply();
      const after = options.orb.getBoundingClientRect();
      if (
        !before.width ||
        !after.width ||
        window.matchMedia("(prefers-reduced-motion: reduce)").matches
      )
        return;
      const timing = { duration: 340, easing: "cubic-bezier(.23,.82,.25,1)" };
      const x = before.x + before.width / 2 - after.x - after.width / 2;
      const y = before.y + before.height / 2 - after.y - after.height / 2;
      for (const animation of options.orb.getAnimations()) animation.cancel();
      options.orb.animate(
        [
          { transform: `translate(${x}px, ${y}px) scale(${before.width / after.width})` },
          { transform: "none" },
        ],
        timing,
      );
      for (const element of options.stage.querySelectorAll(
        ".halo-name, .voice-caption, .voice-controls",
      ))
        element.animate([{ opacity: 0 }, { opacity: 1 }], timing);
    },
  };
}
