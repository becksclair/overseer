import type { OperatorCatalog, OperatorModelSelection } from "@overseer/operator-contract";
import { z } from "zod";

/**
 * The typed-subagent configuration (ADR 0001 §4, ADR 0002 §1-2): named `(provider, model, effort)`
 * tandems and the subagent types that use them. This first version supports `quietPrep` only:
 * one static tandem on the brain's provider, Ollama Cloud or Anthropic, or, with `adaptive`, two to four
 * brain tandems that a Decisions picker chooses between once per child. A static tandem may name a
 * `fallbackTandem` on another of those providers, tried once when the first refuses before
 * sending (ADR 0002 §4). Anything else is refused rather than ignored.
 */
const tandemName = z.string().regex(/^[a-z0-9][a-z0-9-]{0,47}$/u, "tandem names are a-z, 0-9, -");

const tandemSchema = z.strictObject({
  provider: z.literal("openai-codex"),
  model: z.string().min(1).max(128),
  effort: z.enum(["low", "medium", "high"]),
  description: z.string().min(1).max(500),
});

/** The static `quietPrep` tandem may also run on Ollama Cloud or Anthropic (ADR 0002 §3), each with its own key. */
const staticTandemSchema = tandemSchema.extend({
  provider: z.enum(["openai-codex", "ollama-cloud", "anthropic"]),
});

const subagentsConfigSchema = z
  .strictObject({
    version: z.literal(1),
    tandems: z.record(tandemName, staticTandemSchema),
    subagents: z.strictObject({
      quietPrep: z.strictObject({
        tandem: tandemName,
        // Named explicitly, so adaptive routing is never enabled by a candidate list alone.
        adaptive: z
          .strictObject({ picker: z.literal("decisions"), candidates: z.array(tandemName) })
          .optional(),
        fallbackTandem: tandemName.optional(),
      }),
    }),
  })
  .refine(
    ({ subagents }) =>
      subagents.quietPrep.adaptive === undefined ||
      subagents.quietPrep.fallbackTandem === undefined,
    { message: "A fallback tandem is for a static route only", path: ["subagents", "quietPrep"] },
  )
  // A static route defines exactly its tandem and any fallback, so no unvalidated entry can sit
  // beside them; an adaptive one defines exactly its candidates, checked with them below.
  .refine(
    ({ tandems, subagents }) =>
      subagents.quietPrep.adaptive !== undefined ||
      Object.keys(tandems).length === (subagents.quietPrep.fallbackTandem === undefined ? 1 : 2),
    { message: "Define exactly the quietPrep tandem and its fallback", path: ["tandems"] },
  );

export type SubagentsConfig = {
  quietPrep: {
    tandem: string;
    /** The static tandem's selection: the only one, or the adaptive picker's default. */
    model: OperatorModelSelection;
    /** Present when the Decisions picker chooses each child's tandem from these candidates. */
    adaptive?: QuietPrepCandidates;
    /** A static route's backup on another provider, for a refusal before anything was sent. */
    fallback?: { tandem: string; model: OperatorModelSelection };
  };
};

/**
 * Reads and checks `OVERSEER_SUBAGENTS_CONFIG`. Unset means no subagents are configured, and
 * every lane behaves as before. A file that is missing, malformed, or names a model or effort the
 * brain cannot run stops startup.
 */
export async function subagentsConfigFromEnvironment(
  environment: NodeJS.ProcessEnv,
  catalog: () => Promise<OperatorCatalog>,
): Promise<SubagentsConfig | undefined> {
  const path = environment.OVERSEER_SUBAGENTS_CONFIG;
  if (path === undefined || path === "") return undefined;
  let text: string;
  try {
    text = await Bun.file(path).text();
  } catch (error) {
    throw new Error(`OVERSEER_SUBAGENTS_CONFIG cannot be read: ${(error as Error).message}`, {
      cause: error,
    });
  }
  return parseSubagentsConfig(text, await catalog());
}

export function parseSubagentsConfig(text: string, catalog: OperatorCatalog): SubagentsConfig {
  let raw: unknown;
  try {
    raw = Bun.TOML.parse(text);
  } catch (error) {
    throw new Error(`OVERSEER_SUBAGENTS_CONFIG is not valid TOML: ${(error as Error).message}`, {
      cause: error,
    });
  }
  const parsed = subagentsConfigSchema.safeParse(raw);
  if (!parsed.success)
    throw new Error(`OVERSEER_SUBAGENTS_CONFIG is invalid: ${z.prettifyError(parsed.error)}`);
  const { tandems, subagents } = parsed.data;
  const name = subagents.quietPrep.tandem;
  const tandem = tandems[name];
  if (!tandem) throw new Error(`OVERSEER_SUBAGENTS_CONFIG: quietPrep names unknown tandem ${name}`);
  const adaptive = subagents.quietPrep.adaptive;
  if (adaptive) {
    let selection: QuietPrepCandidates;
    try {
      selection = quietPrepCandidates(
        { tandems, static: name, candidates: adaptive.candidates },
        catalog,
      );
    } catch (error) {
      throw new Error(`OVERSEER_SUBAGENTS_CONFIG: ${(error as Error).message}`, { cause: error });
    }
    return { quietPrep: { tandem: name, model: selection.static.model, adaptive: selection } };
  }
  const model = resolveTandem("OVERSEER_SUBAGENTS_CONFIG", name, tandem, catalog).model;
  const fallbackName = subagents.quietPrep.fallbackTandem;
  if (fallbackName === undefined) return { quietPrep: { tandem: name, model } };
  const fallback = tandems[fallbackName];
  if (!fallback || fallbackName === name)
    throw new Error(`OVERSEER_SUBAGENTS_CONFIG: quietPrep names unknown fallback ${fallbackName}`);
  // Another provider, so one refusal cannot be retried on the credential that just refused it.
  if (fallback.provider === tandem.provider)
    throw new Error("OVERSEER_SUBAGENTS_CONFIG: the fallback tandem must use another provider");
  return {
    quietPrep: {
      tandem: name,
      model,
      fallback: {
        tandem: fallbackName,
        model: resolveTandem("OVERSEER_SUBAGENTS_CONFIG", fallbackName, fallback, catalog).model,
      },
    },
  };
}

/** A tandem resolved against the brain catalog: its model and effort as one selection. */
export type ResolvedTandem = { name: string; description: string; model: OperatorModelSelection };

function resolveTandem(
  source: string,
  name: string,
  tandem: z.infer<typeof staticTandemSchema>,
  catalog: OperatorCatalog,
): ResolvedTandem {
  const model = catalog.providers
    .find((provider) => provider.instanceId === tandem.provider)
    ?.models.find((candidate) => candidate.id === tandem.model);
  if (!model) throw new Error(`${source}: tandem ${name} names unknown model ${tandem.model}`);
  const efforts = model.options.find((option) => option.id === "reasoningEffort")?.values ?? [];
  if (!efforts.includes(tandem.effort))
    throw new Error(`${source}: ${tandem.model} does not take effort ${tandem.effort}`);
  return {
    name,
    description: tandem.description,
    model: {
      instanceId: tandem.provider,
      model: tandem.model,
      options: [{ id: "reasoningEffort", value: tandem.effort }],
    },
  };
}

/** A validated static tandem and the candidates a picker may choose between for `quietPrep`. */
export type QuietPrepCandidates = {
  readonly static: ResolvedTandem;
  readonly candidates: readonly ResolvedTandem[];
};

const candidatesSchema = z
  .strictObject({
    tandems: z.record(tandemName, tandemSchema),
    static: tandemName,
    candidates: z.array(tandemName).min(2).max(4),
  })
  .refine(({ candidates }) => new Set(candidates).size === candidates.length, {
    message: "Candidates must be distinct",
    path: ["candidates"],
  })
  .refine(({ candidates, static: name }) => candidates.includes(name), {
    message: "The static tandem must be a candidate",
    path: ["static"],
  })
  .refine(
    ({ tandems, candidates }) =>
      Object.keys(tandems).length === candidates.length &&
      candidates.every((name) => Object.hasOwn(tandems, name)),
    { message: "Define exactly the candidate tandems", path: ["tandems"] },
  )
  .refine(
    ({ tandems }) =>
      new Set(Object.values(tandems).map((t) => `${t.provider}/${t.model}/${t.effort}`)).size ===
      Object.keys(tandems).length,
    { message: "Each candidate must be a different tandem", path: ["tandems"] },
  );

/**
 * Validates an adaptive `quietPrep` selection against the brain catalog: two to four distinct
 * candidates on the brain's provider, each defined once and runnable, including the static tandem
 * used whenever the picker gives no usable answer.
 */
export function quietPrepCandidates(input: unknown, catalog: OperatorCatalog): QuietPrepCandidates {
  const source = "quietPrep adaptive selection";
  const parsed = candidatesSchema.safeParse(input);
  if (!parsed.success) throw new Error(`${source} is invalid: ${z.prettifyError(parsed.error)}`);
  const { tandems, candidates } = parsed.data;
  const resolved = candidates.map((name) => resolveTandem(source, name, tandems[name]!, catalog));
  return {
    static: resolved.find((tandem) => tandem.name === parsed.data.static)!,
    candidates: resolved,
  };
}
