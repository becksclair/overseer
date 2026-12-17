import type { OperatorModelSelection } from "@overseer/operator-contract";
import { isOperatorReasoningOption } from "@overseer/protocol";

/** Effort levels a skill may request, normalized from frontmatter values. */
export const SKILL_EFFORT_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh"] as const;
export type SkillEffortLevel = (typeof SKILL_EFFORT_LEVELS)[number];

/** Reasoning efforts understood by the operator contract's requested model schema. */
export type OperatorEffortValue = "none" | "minimal" | "low" | "medium" | "high" | "xhigh";

/** Normalized execution override parsed from a skill's YAML frontmatter. */
export type SkillModelEffortOverride = Readonly<{
  model?: string;
  effort?: SkillEffortLevel;
}>;

export type ParsedSkillModelEffort = {
  /** Normalized override, absent when the skill requests no execution change. */
  override?: SkillModelEffortOverride;
  /** Normalized model override, if present and valid. `inherit` resolves to undefined. */
  model?: string;
  /** Normalized effort override, if present and valid. */
  effort?: SkillEffortLevel;
  /** Local diagnostics for ignored or conflicting values. Never fatal to skill loading. */
  warnings: string[];
};

const MAX_MODEL_LENGTH = 256;
const MODEL_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:/@+-]*$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasControlCharacters(value: string): boolean {
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index);
    if (code <= 0x1f || (code >= 0x7f && code <= 0x9f)) return true;
  }
  return false;
}

/** Normalize an effort value; `max` is an alias for `xhigh`. */
export function normalizeSkillEffort(value: unknown): SkillEffortLevel | undefined {
  if (typeof value !== "string") return undefined;
  const normalized = value.trim().toLowerCase();
  if (normalized === "max") return "xhigh";
  return SKILL_EFFORT_LEVELS.find((level) => level === normalized);
}

function normalizeSkillThinking(value: unknown): SkillEffortLevel | undefined {
  if (typeof value === "boolean") return value ? "medium" : "off";
  return normalizeSkillEffort(value);
}

function normalizeSkillModel(value: unknown): { model?: string; invalid: boolean } {
  if (typeof value !== "string") return { invalid: true };
  const trimmed = value.trim();
  if (trimmed.toLowerCase() === "inherit") return { invalid: false };
  if (
    trimmed.length === 0 ||
    trimmed.length > MAX_MODEL_LENGTH ||
    hasControlCharacters(trimmed) ||
    !MODEL_PATTERN.test(trimmed)
  )
    return { invalid: true };
  return { model: trimmed, invalid: false };
}

/**
 * Parse optional `model`, `effort`, and `thinking` keys from parsed YAML frontmatter.
 * Invalid or conflicting overrides are ignored with a warning so the skill still loads.
 */
export function parseSkillModelEffort(frontmatter: unknown): ParsedSkillModelEffort {
  if (!isRecord(frontmatter)) return { warnings: [] };
  const warnings: string[] = [];
  let model: string | undefined;

  if (frontmatter.model !== undefined) {
    const parsed = normalizeSkillModel(frontmatter.model);
    if (parsed.invalid) warnings.push('Ignored invalid "model" frontmatter override.');
    else model = parsed.model;
  }

  let effort: SkillEffortLevel | undefined;
  const hasEffort = frontmatter.effort !== undefined;
  const hasThinking = frontmatter.thinking !== undefined;
  if (hasEffort && hasThinking) {
    warnings.push('Skill frontmatter sets both "effort" and "thinking"; ignored both overrides.');
  } else if (hasEffort) {
    effort = normalizeSkillEffort(frontmatter.effort);
    if (effort === undefined) warnings.push('Ignored invalid "effort" frontmatter override.');
  } else if (hasThinking) {
    effort = normalizeSkillThinking(frontmatter.thinking);
    if (effort === undefined) warnings.push('Ignored invalid "thinking" frontmatter override.');
  }

  const override: SkillModelEffortOverride | undefined =
    model !== undefined || effort !== undefined
      ? {
          ...(model !== undefined && { model }),
          ...(effort !== undefined && { effort }),
        }
      : undefined;

  return {
    ...(override !== undefined && { override }),
    ...(model !== undefined && { model }),
    ...(effort !== undefined && { effort }),
    warnings,
  };
}

/** Convert a normalized skill effort to the operator contract's requested effort value. */
export function skillEffortToOperatorEffort(effort: SkillEffortLevel): OperatorEffortValue {
  return effort === "off" ? "none" : effort;
}

function withReasoningEffort(
  options: OperatorModelSelection["options"],
  value: OperatorEffortValue,
): OperatorModelSelection["options"] {
  const reasoningIndex = options.findIndex((option) => isOperatorReasoningOption(option.id));
  if (reasoningIndex >= 0)
    return options.map((option, index) =>
      index === reasoningIndex ? { ...option, value } : { ...option },
    );
  return [...options.map((option) => ({ ...option })), { id: "reasoningEffort", value }];
}

/** Compute the effective selection for one turn with an activated skill's override applied. */
export function applySkillModelOverride(
  base: OperatorModelSelection,
  override: SkillModelEffortOverride | undefined,
): OperatorModelSelection {
  const model = override?.model ?? base.model;
  const options =
    override?.effort === undefined
      ? base.options.map((option) => ({ ...option }))
      : withReasoningEffort(base.options, skillEffortToOperatorEffort(override.effort));
  return { ...base, model, options };
}

/**
 * Turn-scoped override state. `run` restores the previous selection when the turn finishes,
 * throws, or rejects due to an abort.
 */
export class SkillModelOverrideScope {
  readonly #base: OperatorModelSelection;
  #current: OperatorModelSelection;

  constructor(base: OperatorModelSelection) {
    this.#base = base;
    this.#current = base;
  }

  get base(): OperatorModelSelection {
    return this.#base;
  }

  get current(): OperatorModelSelection {
    return this.#current;
  }

  /** Apply an override and make it current until restored or replaced. */
  activate(override: SkillModelEffortOverride | undefined): OperatorModelSelection {
    this.#current = applySkillModelOverride(this.#base, override);
    return this.#current;
  }

  /** Restore the base selection. */
  restore(): OperatorModelSelection {
    this.#current = this.#base;
    return this.#current;
  }

  /** Run a turn with the override applied, always restoring the previous selection afterward. */
  async run<T>(
    override: SkillModelEffortOverride | undefined,
    turn: (selection: OperatorModelSelection) => Promise<T> | T,
  ): Promise<T> {
    const previous = this.#current;
    const effective = applySkillModelOverride(previous, override);
    this.#current = effective;
    try {
      return await turn(effective);
    } finally {
      this.#current = previous;
    }
  }
}

/** Convenience wrapper around `SkillModelOverrideScope` for one turn. */
export function withSkillModelOverride<T>(
  base: OperatorModelSelection,
  override: SkillModelEffortOverride | undefined,
  turn: (selection: OperatorModelSelection) => Promise<T> | T,
): Promise<T> {
  return new SkillModelOverrideScope(base).run(override, turn);
}
