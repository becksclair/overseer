import type { OperatorCatalog, OperatorModelSelection } from "@overseer/operator-contract";
import { z } from "zod";

/**
 * The typed-subagent configuration (ADR 0001 §4, ADR 0002 §1): named `(provider, model, effort)`
 * tandems and the subagent types that use them. This first version supports one static tandem
 * for `quietPrep`, on the brain's provider or on Ollama Cloud; anything else is refused rather
 * than ignored.
 */
const tandemName = z.string().regex(/^[a-z0-9][a-z0-9-]{0,47}$/u, "tandem names are a-z, 0-9, -");

const tandemSchema = z.strictObject({
  provider: z.literal("openai-codex"),
  model: z.string().min(1).max(128),
  effort: z.enum(["low", "medium", "high"]),
  description: z.string().min(1).max(500),
});

/** The static `quietPrep` tandem may also run on Ollama Cloud (ADR 0002 §3), with its own key. */
const staticTandemSchema = tandemSchema.extend({
  provider: z.enum(["openai-codex", "ollama-cloud"]),
});

const subagentsConfigSchema = z.strictObject({
  version: z.literal(1),
  // Version 1 supports exactly one static tandem, so no unvalidated entry can sit beside it.
  tandems: z
    .record(tandemName, staticTandemSchema)
    .refine((tandems) => Object.keys(tandems).length === 1, "Define exactly one tandem"),
  subagents: z.strictObject({
    quietPrep: z.strictObject({ tandem: tandemName }),
  }),
});

export type SubagentsConfig = {
  quietPrep: { tandem: string; model: OperatorModelSelection };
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
  return {
    quietPrep: {
      tandem: name,
      model: resolveTandem("OVERSEER_SUBAGENTS_CONFIG", name, tandem, catalog).model,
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
 * candidates, each defined once and runnable, including the static tandem used whenever the
 * picker gives no usable answer. Internal for now: no public configuration version carries it.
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
