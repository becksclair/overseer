import type { OperatorCatalog, OperatorModelSelection } from "@overseer/operator-contract";
import { z } from "zod";

/**
 * The typed-subagent configuration (ADR 0001 §4, ADR 0002 §1): named `(provider, model, effort)`
 * tandems and the subagent types that use them. This first version supports one static tandem
 * for `quietPrep` on the brain's provider; anything else is refused rather than ignored.
 */
const tandemName = z.string().regex(/^[a-z0-9][a-z0-9-]{0,47}$/u, "tandem names are a-z, 0-9, -");

const tandemSchema = z.strictObject({
  provider: z.literal("openai-codex"),
  model: z.string().min(1).max(128),
  effort: z.enum(["low", "medium", "high"]),
  description: z.string().min(1).max(500),
});

const subagentsConfigSchema = z.strictObject({
  version: z.literal(1),
  // Version 1 supports exactly one static tandem, so no unvalidated entry can sit beside it.
  tandems: z
    .record(tandemName, tandemSchema)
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
  const model = catalog.providers
    .find((provider) => provider.instanceId === tandem.provider)
    ?.models.find((candidate) => candidate.id === tandem.model);
  if (!model)
    throw new Error(
      `OVERSEER_SUBAGENTS_CONFIG: tandem ${name} names unknown model ${tandem.model}`,
    );
  const efforts = model.options.find((option) => option.id === "reasoningEffort")?.values ?? [];
  if (!efforts.includes(tandem.effort))
    throw new Error(
      `OVERSEER_SUBAGENTS_CONFIG: ${tandem.model} does not take effort ${tandem.effort}`,
    );
  return {
    quietPrep: {
      tandem: name,
      model: {
        instanceId: tandem.provider,
        model: tandem.model,
        options: [{ id: "reasoningEffort", value: tandem.effort }],
      },
    },
  };
}
