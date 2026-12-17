import { isForegroundModel } from "@overseer/brain-operator";
import type { OperatorCatalog, OperatorModelSelection } from "@overseer/operator-contract";
import { z } from "zod";

/** Foreground tasks, quietPrep and scheduled learning opt in independently (ADR 0002). */
const tandemName = z.string().regex(/^[a-z0-9][a-z0-9-]{0,47}$/u, "tandem names are a-z, 0-9, -");

const tandemSchema = z.strictObject({
  provider: z.enum(["openai-codex", "ollama-cloud", "anthropic", "fireworks"]),
  model: z.string().min(1).max(128),
  effort: z.enum(["low", "medium", "high"]),
  description: z.string().min(1).max(500),
});

// Keep only the resolved tuple in the claim. The name and description belong to the TOML.
const learningTandem = tandemSchema
  .omit({ description: true })
  .extend({ provider: z.literal("openai-codex") })
  .readonly();

const adaptiveSchema = z.strictObject({
  picker: z.literal("decisions"),
  candidates: z.array(tandemName),
});

const quietPrepSchema = z
  .strictObject({
    tandem: tandemName,
    adaptive: adaptiveSchema.optional(),
    fallbackTandem: tandemName.optional(),
  })
  .refine(
    (route) => !route.adaptive || !route.fallbackTandem,
    "A fallback tandem is for a static route only",
  );

const pluginRouteSchema = z.strictObject({
  tandem: tandemName,
});

const subagentsConfigSchema = z
  .strictObject({
    version: z.literal(1),
    tandems: z.record(tandemName, tandemSchema),
    subagents: z
      .strictObject({
        quietPrep: quietPrepSchema.optional(),
        plugin: pluginRouteSchema.optional(),
      })
      .refine((s) => !!s.quietPrep || !!s.plugin, "Configure at least one subagent route")
      .optional(),
    foreground: z.strictObject({ tandem: tandemName, adaptive: adaptiveSchema }).optional(),
    routines: z.strictObject({ learning: z.strictObject({ tandem: tandemName }) }).optional(),
  })
  .refine(
    ({ subagents, foreground, routines }) => !!subagents || !!foreground || !!routines,
    "Configure at least one route",
  );

export type SubagentsConfig = {
  learning?: z.infer<typeof learningTandem>;
  foreground?: TandemSelection;
  plugin?: {
    tandem: string;
    model: OperatorModelSelection;
  };
  quietPrep?: {
    tandem: string;
    /** The static tandem's selection: the only one, or the adaptive picker's default. */
    model: OperatorModelSelection;
    /** Present when the Decisions picker chooses each child's tandem from these candidates. */
    adaptive?: TandemSelection;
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
  const { tandems, subagents, foreground, routines } = parsed.data;
  const quiet = subagents?.quietPrep;
  const config: SubagentsConfig = {};
  const used = new Set<string>();
  const source = "OVERSEER_SUBAGENTS_CONFIG";

  function named(name: string, role: string) {
    if (!Object.hasOwn(tandems, name)) throw new Error(`${source}: unknown ${role} ${name}`);
    used.add(name);
    return tandems[name]!;
  }

  // Only a route's own candidates reach its picker. Two routes may share a tandem.
  function selection(lane: string, name: string, candidates: string[]) {
    return adaptiveCandidates(
      {
        static: name,
        candidates,
        tandems: Object.fromEntries(candidates.map((key) => [key, named(key, "candidate")])),
      },
      catalog,
      `${source}: ${lane} adaptive selection`,
    );
  }

  if (routines) {
    const name = routines.learning.tandem;
    const { provider, model, effort } = named(name, "learning tandem");
    if (provider !== "openai-codex")
      throw new Error(`${source}: learning requires an openai-codex tandem`);
    config.learning = learningTandem.parse({ provider, model, effort });
    resolveModel(source, name, config.learning, catalog);
  }
  if (foreground) {
    const route = selection("foreground", foreground.tandem, foreground.adaptive.candidates);
    if (route.static.model.instanceId !== "openai-codex")
      throw new Error(`${source}: foreground requires openai-codex candidates`);
    if (route.candidates.some((t) => t.model.model !== route.static.model.model))
      throw new Error(`${source}: foreground candidates must use the same model`);
    config.foreground = route;
  }
  if (subagents?.plugin) {
    const { tandem } = subagents.plugin;
    const entry = named(tandem, "plugin tandem");
    if (entry.provider === "fireworks") {
      if (!isForegroundModel(entry.model)) {
        throw new Error(`${source}: unknown fireworks plugin model ${entry.model}`);
      }
      if (entry.effort !== "high") {
        throw new Error(`${source}: fireworks plugin tandem requires effort high`);
      }
      config.plugin = {
        tandem,
        model: {
          instanceId: "fireworks",
          model: entry.model,
          options: [{ id: "reasoningEffort", value: "high" }],
        },
      };
    } else if (entry.provider === "openai-codex") {
      config.plugin = {
        tandem,
        model: resolveTandem(source, tandem, entry, catalog).model,
      };
    } else {
      throw new Error(`${source}: plugin subagents require an openai-codex or fireworks tandem`);
    }
  }
  if (quiet?.adaptive) {
    const adaptive = selection("quietPrep", quiet.tandem, quiet.adaptive.candidates);
    config.quietPrep = { tandem: quiet.tandem, model: adaptive.static.model, adaptive };
  } else if (quiet) {
    const { tandem, fallbackTandem } = quiet;
    const model = resolveTandem(source, tandem, named(tandem, "tandem"), catalog).model;
    config.quietPrep = { tandem, model };
    if (fallbackTandem) {
      if (fallbackTandem === tandem)
        throw new Error(`${source}: quietPrep names unknown fallback ${fallbackTandem}`);
      const fallback = named(fallbackTandem, "fallback");
      if (fallback.provider === model.instanceId)
        throw new Error(`${source}: the fallback tandem must use another provider`);
      config.quietPrep.fallback = {
        tandem: fallbackTandem,
        model: resolveTandem(source, fallbackTandem, fallback, catalog).model,
      };
    }
  }
  if (Object.keys(tandems).length !== used.size)
    throw new Error(`${source}: Define exactly the tandems used by the configured routes`);
  return config;
}

/** A tandem resolved against the brain catalog: its model and effort as one selection. */
export type ResolvedTandem = { name: string; description: string; model: OperatorModelSelection };

function resolveTandem(
  source: string,
  name: string,
  tandem: z.infer<typeof tandemSchema>,
  catalog: OperatorCatalog,
): ResolvedTandem {
  return {
    name,
    description: tandem.description,
    model: resolveModel(source, name, tandem, catalog),
  };
}

/** Recheck the claim against the installed catalog, independent of today's routes. */
export function claimedLearningModel(
  value: unknown,
  catalog: OperatorCatalog,
): OperatorModelSelection {
  try {
    return resolveModel("Learning run", "learning", learningTandem.parse(value), catalog);
  } catch {
    // Keep untrusted stored values out of the run's durable diagnostic.
    throw new Error("Invalid or unsupported claimed learning tandem");
  }
}

function resolveModel(
  source: string,
  name: string,
  tandem: Omit<z.infer<typeof tandemSchema>, "description">,
  catalog: OperatorCatalog,
): OperatorModelSelection {
  const model = catalog.providers
    .find((provider) => provider.instanceId === tandem.provider)
    ?.models.find((candidate) => candidate.id === tandem.model);
  if (!model) throw new Error(`${source}: tandem ${name} names unknown model ${tandem.model}`);
  const efforts = model.options.find((option) => option.id === "reasoningEffort")?.values ?? [];
  if (!efforts.includes(tandem.effort))
    throw new Error(`${source}: ${tandem.model} does not take effort ${tandem.effort}`);
  return {
    instanceId: tandem.provider,
    model: tandem.model,
    options: [{ id: "reasoningEffort", value: tandem.effort }],
  };
}

/** A validated static tandem and the candidates a picker may choose between for one route. */
export type TandemSelection = {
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
  .refine(({ tandems }) => new Set(Object.values(tandems).map((t) => t.provider)).size === 1, {
    message: "Candidates must use the same provider",
    path: ["tandems"],
  })
  .refine(
    ({ tandems }) =>
      new Set(Object.values(tandems).map((t) => `${t.provider}/${t.model}/${t.effort}`)).size ===
      Object.keys(tandems).length,
    { message: "Each candidate must be a different tandem", path: ["tandems"] },
  );

/**
 * The daemon selects one provider and checks its credential before it asks the picker.
 * All candidates, including the default, must run on that provider.
 */
export function adaptiveCandidates(
  input: unknown,
  catalog: OperatorCatalog,
  source = "adaptive selection",
): TandemSelection {
  const parsed = candidatesSchema.safeParse(input);
  if (!parsed.success) throw new Error(`${source} is invalid: ${z.prettifyError(parsed.error)}`);
  const { tandems, candidates } = parsed.data;
  const resolved = candidates.map((name) => resolveTandem(source, name, tandems[name]!, catalog));
  return {
    static: resolved.find((tandem) => tandem.name === parsed.data.static)!,
    candidates: resolved,
  };
}
