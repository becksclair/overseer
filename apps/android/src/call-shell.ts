import { callUsageRollupSchema } from "@overseer/protocol";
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

const pad = (value: number) => String(value).padStart(2, "0");

export function formatCallTime(milliseconds: number): string {
  const total = Math.max(0, Math.floor(milliseconds / 1000));
  const hours = Math.floor(total / 3600);
  const clock = `${pad(Math.floor((total % 3600) / 60))}:${pad(total % 60)}`;
  return hours ? `${hours}:${clock}` : clock;
}

const usd = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" });

export type CallCost = { text: string; note?: string };

/** The cost of this call, or nothing while the provider has no usable figure. */
export function currentCallCost(rollup: unknown, callId: string | undefined): CallCost | undefined {
  const parsed = callUsageRollupSchema.safeParse(rollup);
  if (!parsed.success || !callId || parsed.data.logicalCallId !== callId) return;
  const { totalCostUsd: amount, costBasis: basis } = parsed.data;
  if (!Number.isFinite(amount) || (basis?.missing && !basis.reported && !basis.estimated)) return;
  const small = amount > 0 && amount < 0.01;
  const notes = [basis?.estimated && "estimated", basis?.missing && "some usage has no price"];
  const note = notes.filter(Boolean).join(", ");
  return {
    // The header has room for marks, not words. The note carries their meaning.
    text: `${small ? "< $0.01" : (basis?.estimated ? "~" : "") + usd.format(amount)}${basis?.missing ? "+" : ""}`,
    ...(note ? { note } : {}),
  };
}

type Persona = { id?: string; name?: string };

export function mountCallShell(options: {
  stage: HTMLElement;
  /** Holds the composer; a focused field here pins the layout while the keyboard is up. */
  conversation: HTMLElement;
  orb: HTMLElement;
  name: HTMLElement;
  meter: HTMLElement;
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
  let geometry = resolveCallGeometry(window.innerWidth, window.innerHeight);
  let viewport = { width: window.innerWidth, height: window.innerHeight };
  let drawerOpen = false;
  let callId: string | undefined;
  let startedAt: number | undefined;
  let clock: ReturnType<typeof setInterval> | undefined;
  let attention: DrawerAttention | undefined;
  let returnFocus = false;

  const inCall = () => phase === "connecting" || phase === "active" || phase === "ending";
  const compact = () => inCall() && geometry.layout === "phone" && drawerOpen;

  function renderClock() {
    if (startedAt !== undefined) options.time.textContent = formatCallTime(now() - startedAt);
  }

  function setCost(cost?: CallCost) {
    options.cost.textContent = cost?.text ?? "";
    options.cost.hidden = !cost;
    options.costNote.textContent = cost?.note ?? "";
  }

  function renderField() {
    if (compact()) options.stage.dataset.haloLayout = "compact";
    else delete options.stage.dataset.haloLayout;
    options.onFieldChange?.(
      inCall() && geometry.layout === "phone" ? (drawerOpen ? "compact" : "dark") : undefined,
    );
  }

  function renderLayout(startCall = false) {
    if (inCall()) {
      root.dataset.call = phase;
      root.dataset.callLayout = geometry.layout;
      root.toggleAttribute("data-call-side", geometry.side);
      root.toggleAttribute("data-call-tight", geometry.tight);
      root.style.setProperty("--call-head", geometry.head + "px");
    } else {
      delete root.dataset.call;
      delete root.dataset.callLayout;
      root.toggleAttribute("data-call-side", false);
      root.toggleAttribute("data-call-tight", false);
      root.style.removeProperty("--call-head");
    }
    options.drawer.setMode(
      !inCall() ? "sheet" : geometry.layout === "phone" ? "call" : "split",
      startCall,
    );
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
    if (inCall()) renderLayout();
  }

  function renderAttention() {
    const next = options.attention.find(({ element }) => !element.hidden)?.kind;
    if (next === attention) return;
    attention = next;
    options.drawer.setAttention(next);
    options.announcer.textContent =
      !inCall() || !next ? "" : next === "question" ? "Question waiting." : "Request to review.";
  }

  window.addEventListener("resize", resize);
  const cards = new MutationObserver(renderAttention);
  for (const { element } of options.attention)
    cards.observe(element, { attributes: true, attributeFilter: ["hidden"] });

  document.addEventListener("overseer-usage-updated", (event) => {
    const cost = currentCallCost(
      (event as CustomEvent<{ rollup?: unknown } | undefined>).detail?.rollup,
      callId,
    );
    if (cost) setCost(cost);
  });

  options.meter.addEventListener("click", () => {
    returnFocus = true;
  });
  document.addEventListener("overseer-panel-change", (event) => {
    if (!returnFocus || (event as CustomEvent<string | undefined>).detail) return;
    returnFocus = false;
    // The field is hidden behind a panel until the root attribute change is painted.
    requestAnimationFrame(() => {
      if (!options.meter.hidden) options.meter.focus({ preventScroll: true });
    });
  });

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

    setPhase(next: CallPhase) {
      const wasInCall = inCall();
      phase = next;
      if (inCall() && !wasInCall) {
        viewport = { width: window.innerWidth, height: window.innerHeight };
        geometry = resolveCallGeometry(viewport.width, viewport.height);
        renderLayout(true);
      } else if (wasInCall || inCall()) renderLayout();

      if (phase === "active" && startedAt === undefined) {
        startedAt = now();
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
        clock = startedAt = callId = undefined;
        options.meter.hidden = true;
        returnFocus = false;
        setCost();
      }
    },

    /** Cost updates can arrive while the call is still connecting. */
    trackCost(id: string) {
      callId = id;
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

    /** Carry the portrait between the full field and the compact header with the drawer. */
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
