import type { OperatorToolBinding } from "@overseer/operator-contract";
import type { PhoneAuthState, PhoneCallDirection, TrustTier } from "@overseer/protocol";

/** Tool names explicitly allowlisted while a phone call is in `owner_locked` state. */
export const OWNER_LOCKED_ALLOWED_TOOL_NAMES = ["end_phone_call"] as const;

/** Base tool names explicitly allowlisted in `external_public` phone calls (default-deny). */
export const EXTERNAL_PUBLIC_BASE_ALLOWED_TOOL_NAMES = [
  // Phone call controls (Track 1B)
  "end_phone_call",
  "send_dtmf",
  // Safe personal-data tools (Track 1D)
  "read_personal_reference",
  "phone_calendar_list",
  "pa_calendar_create_event",
  "append_now_followup",
  "lookup_personal_context",
  // Narrow read-only courier verification
  "verify_expected_delivery",
  // Unprivileged public web verification (Track 1C)
  "public_web_search",
  "public_web_fetch",
] as const;

/** Conditional tool allowed in `external_public` ONLY when outbound errand context permits. */
export const OUTBOUND_OWNER_ESCALATION_TOOL_NAME = "escalate_to_owner" as const;

const OWNER_LOCKED_ALLOWLIST: ReadonlySet<string> = new Set(OWNER_LOCKED_ALLOWED_TOOL_NAMES);
const EXTERNAL_PUBLIC_BASE_ALLOWLIST: ReadonlySet<string> = new Set(
  EXTERNAL_PUBLIC_BASE_ALLOWED_TOOL_NAMES,
);
const EXTERNAL_PUBLIC_WITH_ESCALATION_ALLOWLIST: ReadonlySet<string> = new Set([
  ...EXTERNAL_PUBLIC_BASE_ALLOWED_TOOL_NAMES,
  OUTBOUND_OWNER_ESCALATION_TOOL_NAME,
]);

export type ExternalPhonePolicyContext = Readonly<{
  trustTier: TrustTier;
  authState?: PhoneAuthState;
  /** True only for outbound errands where mid-call escalation to Bex is explicitly allowed. */
  allowOwnerEscalation?: boolean;
}>;

/**
 * The names that the daemon bound to its own read-only sources, for this one binding. She reads them
 * on every call with somebody else, whoever placed it. Nothing of it is there while the line waits
 * for the owner's phrase.
 */
type OwnerReads = ReadonlySet<string> | undefined;

export type ExternalPhoneToolDecision = { allowed: true } | { allowed: false; reason: string };

export type ExternalPhoneBindOptions = {
  trustTier: TrustTier;
  authState?: PhoneAuthState;
  allowOwnerEscalation?: boolean;
  /** Who placed the call. A call that nobody has said this of came in. */
  callDirection?: PhoneCallDirection;
  /** Dynamic context resolver re-checked at tool invocation time (e.g., reading PhoneTrustGate). */
  currentContext?: () => ExternalPhonePolicyContext;
  /** Phone-safe tool bindings (e.g., skyphone controls, safe personal-data, public web verify). */
  phoneBindings?: readonly (OperatorToolBinding | undefined)[];
};

/**
 * Returns true whenever the effective policy context is sandboxed (not full owner trust).
 *
 * Fail-closed rule: if `authState` is explicitly `"owner_locked"` or `"external_public"`,
 * the session stays sandboxed even if a caller erroneously sets `trustTier: "owner"`.
 */
export function isSandboxedPhoneContext(context: ExternalPhonePolicyContext): boolean {
  if (context.authState === "owner_locked" || context.authState === "external_public") {
    return true;
  }
  return context.trustTier !== "owner";
}

function resolveRestrictedMode(
  context: ExternalPhonePolicyContext,
): "owner" | "owner_locked" | "external_public" {
  if (context.authState === "owner_locked") return "owner_locked";
  if (context.authState === "external_public") return "external_public";
  if (context.trustTier !== "owner") {
    // Fail closed when `external_phone` is specified without an explicit authState.
    return "owner_locked";
  }
  return "owner";
}

/**
 * Default-deny tool sandbox for `external_phone` and `owner_locked` phone sessions.
 *
 * Enforces allowlisting at BOTH:
 * 1. Registration time (`filterTools` / `wrapBinding().tools`) so blocked tools are never
 *    advertised to the model.
 * 2. Execution time (`wrapBinding().invoke` / `isToolAllowed`) so direct or spoofed tool
 *    invocations are rejected with `{ kind: "denied", reason }`.
 */
export class ExternalPhoneToolPolicy {
  allowedToolSet(context: ExternalPhonePolicyContext): ReadonlySet<string> | "all" {
    const mode = resolveRestrictedMode(context);
    if (mode === "owner") return "all";
    if (mode === "owner_locked") return OWNER_LOCKED_ALLOWLIST;
    return context.allowOwnerEscalation === true
      ? EXTERNAL_PUBLIC_WITH_ESCALATION_ALLOWLIST
      : EXTERNAL_PUBLIC_BASE_ALLOWLIST;
  }

  isToolAllowed(
    toolName: string,
    context: ExternalPhonePolicyContext,
    ownerReads?: OwnerReads,
  ): ExternalPhoneToolDecision {
    if (typeof toolName !== "string" || toolName.length === 0 || toolName.trim() !== toolName) {
      return { allowed: false, reason: "Invalid tool name" };
    }
    const mode = resolveRestrictedMode(context);
    if (mode === "owner") return { allowed: true };
    if (mode === "owner_locked") {
      if (OWNER_LOCKED_ALLOWLIST.has(toolName)) return { allowed: true };
      return {
        allowed: false,
        reason: `Tool "${toolName}" is blocked while owner phone authentication is locked (only end_phone_call is permitted).`,
      };
    }
    const allowlist =
      context.allowOwnerEscalation === true
        ? EXTERNAL_PUBLIC_WITH_ESCALATION_ALLOWLIST
        : EXTERNAL_PUBLIC_BASE_ALLOWLIST;
    if (allowlist.has(toolName) || ownerReads?.has(toolName)) return { allowed: true };
    if (toolName === OUTBOUND_OWNER_ESCALATION_TOOL_NAME) {
      return {
        allowed: false,
        reason: `Tool "${toolName}" is only permitted when outbound errand escalation is enabled.`,
      };
    }
    return {
      allowed: false,
      reason: `Tool "${toolName}" is blocked by the external_phone default-deny tool sandbox.`,
    };
  }

  /** Registration-time filter: strips every tool outside the active allowlist. */
  filterTools<T extends { name: string }>(
    tools: readonly T[],
    context: ExternalPhonePolicyContext,
    ownerReads?: OwnerReads,
  ): T[] {
    const allowed = this.allowedToolSet(context);
    if (allowed === "all") return [...tools];
    const reads = context.authState === "external_public" ? ownerReads : undefined;
    return tools.filter(({ name }) => allowed.has(name) || reads?.has(name));
  }

  /**
   * Wraps an `OperatorToolBinding` with registration-time and execution-time enforcement.
   *
   * When sandboxed, desktop hooks, window observation verifiers, and skill overrides are stripped
   * (and dynamically gated if initially in owner mode), `.tools` exposes only allowlisted tools,
   * and `.invoke(...)` re-evaluates `getContext()` on every call before delegating.
   *
   * When `options.latchRestricted` is true, a binding created while sandboxed cannot widen its
   * privilege ceiling mid-run (a fresh dispatch/generation is required after passphrase unlock),
   * while a downgrade from owner to sandboxed still takes effect immediately.
   */
  wrapBinding(
    binding: OperatorToolBinding,
    getContext: () => ExternalPhonePolicyContext,
    options?: { latchRestricted?: boolean; ownerReads?: OwnerReads },
  ): OperatorToolBinding {
    const filterTools = this.filterTools.bind(this);
    const isToolAllowed = this.isToolAllowed.bind(this);
    const initialContext = getContext();
    const initialMode = resolveRestrictedMode(initialContext);
    const initialSandboxed = initialMode !== "owner";
    const latchRestricted = options?.latchRestricted === true;
    const ownerReads = options?.ownerReads;

    const effectiveContext = (): ExternalPhonePolicyContext => {
      const live = getContext();
      if (!latchRestricted || !initialSandboxed) return live;
      const liveMode = resolveRestrictedMode(live);
      // Never widen privileges mid-run on a binding that started sandboxed.
      if (liveMode === "owner") return initialContext;
      if (initialMode === "owner_locked" && liveMode === "external_public") return initialContext;
      if (
        initialMode === "external_public" &&
        initialContext.allowOwnerEscalation !== true &&
        live.allowOwnerEscalation === true
      ) {
        return { ...live, allowOwnerEscalation: false };
      }
      return live;
    };

    const guardedDesktop =
      !initialSandboxed && binding.desktop
        ? {
            ...binding.desktop,
            isCurrent: () =>
              !isSandboxedPhoneContext(effectiveContext()) && binding.desktop!.isCurrent(),
            beforeSend: async () =>
              !isSandboxedPhoneContext(effectiveContext()) && (await binding.desktop!.beforeSend()),
            ...(binding.desktop.openWith
              ? {
                  openWith: () =>
                    isSandboxedPhoneContext(effectiveContext()) ? [] : binding.desktop!.openWith!(),
                }
              : {}),
          }
        : undefined;

    const guardedVerifyObservation =
      !initialSandboxed && binding.verifyObservation
        ? async () =>
            !isSandboxedPhoneContext(effectiveContext()) && (await binding.verifyObservation!())
        : undefined;

    return {
      ...(guardedDesktop ? { desktop: guardedDesktop } : {}),
      ...(guardedVerifyObservation ? { verifyObservation: guardedVerifyObservation } : {}),
      ...(!initialSandboxed && binding.getSkillOverride
        ? {
            getSkillOverride: () => {
              if (isSandboxedPhoneContext(effectiveContext())) return undefined;
              return binding.getSkillOverride?.();
            },
          }
        : {}),
      get tools() {
        return Object.freeze(filterTools(binding.tools, effectiveContext(), ownerReads));
      },
      async invoke(name, args, call) {
        const ctx = effectiveContext();
        const decision = isToolAllowed(name, ctx, ownerReads);
        if (!decision.allowed) {
          return { kind: "denied", reason: decision.reason };
        }
        const registered = filterTools(binding.tools, ctx, ownerReads);
        if (!registered.some((tool) => tool.name === name)) {
          return {
            kind: "denied",
            reason: `Tool "${name}" is not available in this session.`,
          };
        }
        return binding.invoke(name, args, call);
      },
    };
  }
}

export const externalPhoneToolPolicy = new ExternalPhoneToolPolicy();

/**
 * Combines multiple `OperatorToolBinding`s into a single flat binding while rejecting
 * duplicate tool names so a later binding cannot shadow an earlier tool.
 *
 * Reads child `.tools` dynamically so child bindings with dynamic getters stay accurate.
 */
export function combineOperatorToolBindings(
  bindings: readonly (OperatorToolBinding | undefined)[],
): OperatorToolBinding {
  const active = bindings.filter((b): b is OperatorToolBinding => b !== undefined);

  const snapshot = () => {
    const tools: OperatorToolBinding["tools"][number][] = [];
    const ownerByToolName = new Map<string, OperatorToolBinding>();
    for (const binding of active) {
      for (const tool of binding.tools) {
        if (ownerByToolName.has(tool.name)) {
          throw new Error(`Duplicate tool registration "${tool.name}" in external phone bindings`);
        }
        ownerByToolName.set(tool.name, binding);
        tools.push(tool);
      }
    }
    return { tools: Object.freeze(tools), ownerByToolName };
  };

  // Validate upfront so duplicate tool names fail immediately at composition time.
  snapshot();

  return {
    get tools() {
      return snapshot().tools;
    },
    async invoke(name, args, call) {
      const { ownerByToolName } = snapshot();
      const owner = ownerByToolName.get(name);
      if (!owner) {
        return { kind: "denied", reason: `Unknown tool "${name}".` };
      }
      return owner.invoke(name, args, call);
    },
  };
}
