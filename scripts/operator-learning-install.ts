import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import {
  DEFAULT_ISOLATED_PROFILE,
  LearningProfileError,
  PRODUCTION_LEARNING_PROFILE,
} from "../apps/control/src/learning/library.ts";
import { ensureLearningSkill } from "../packages/t3-operator/src/index.ts";
import {
  assertNoWorkspaceSymlinkAlias,
  formatCliError,
  resolveCliScope,
} from "./operator-learning-skill.ts";

async function replaceFile(path: string, content: Uint8Array | string) {
  const temporary = `${path}-${crypto.randomUUID()}.tmp`;
  try {
    await writeFile(temporary, content, { mode: 0o600 });
    await rename(temporary, path);
  } finally {
    await rm(temporary, { force: true });
  }
}

/**
 * Install the scheduled job's reader independently of the source checkout. Production bundle
 * authority requires explicit `{ productionOwner: true }`; otherwise the bundle stays isolated to
 * its own baked paths with no ambient overrides or T3 access.
 */
export async function installOperatorLearning(
  workspace: string,
  database: string,
  options: { productionOwner?: boolean; profile?: string } = {},
) {
  const resolvedWorkspace = resolve(workspace);
  const resolvedDatabase = resolve(database);
  const directory = join(resolvedWorkspace, ".overseer-learning");
  const isolated = options.productionOwner !== true;
  const profile =
    options.profile ?? (isolated ? DEFAULT_ISOLATED_PROFILE : PRODUCTION_LEARNING_PROFILE);
  const baked = {
    profile,
    isolated,
    workspace: resolvedWorkspace,
    ledgerPath: resolvedDatabase,
    statePath: join(directory, "reviewed.sqlite"),
  };
  const bannerLines = [
    `globalThis[Symbol.for("overseer.installedLearning")] = Object.freeze(${JSON.stringify(baked)});`,
    ...(isolated
      ? []
      : [
          `process.env.OVERSEER_DATABASE ??= ${JSON.stringify(baked.ledgerPath)};`,
          `process.env.OVERSEER_LEARNING_STATE ??= ${JSON.stringify(baked.statePath)};`,
          `process.env.OVERSEER_T3_WORKSPACE ??= ${JSON.stringify(baked.workspace)};`,
        ]),
  ];
  const bundle = async (entrypoint: string) => {
    const build = await Bun.build({
      entrypoints: [join(import.meta.dir, entrypoint)],
      target: "bun",
      banner: bannerLines.join("\n"),
    });
    if (!build.success) throw new AggregateError(build.logs, `Could not bundle ${entrypoint}`);
    return build.outputs[0]!.text();
  };
  const history = await bundle("operator-learning-history.ts");
  const skill = await bundle("operator-learning-skill.ts");
  await mkdir(resolvedWorkspace, { recursive: true, mode: 0o700 });
  await ensureLearningSkill(resolvedWorkspace);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  await replaceFile(join(directory, "history.js"), history);
  await replaceFile(join(directory, "skill.js"), skill);
  const instructions = join(directory, "scheduled-review.md");
  await replaceFile(
    instructions,
    await readFile(join(import.meta.dir, "operator-learning-review.md")),
  );
  return instructions;
}

/** Resolve install target paths: isolated by default from source; explicit `--production-owner` for production. */
export async function resolveInstallTarget(
  args: string[],
  env: NodeJS.ProcessEnv = process.env,
): Promise<{ workspace: string; database: string; isolated: boolean; profile: string }> {
  const { values } = parseArgs({
    args,
    options: {
      workspace: { type: "string" },
      database: { type: "string" },
      profile: { type: "string" },
      "profile-root": { type: "string" },
      "production-owner": { type: "boolean", default: false },
    },
  });
  const productionOwner = values["production-owner"] === true;
  if (!productionOwner && values.workspace !== undefined) {
    throw new LearningProfileError(
      "--workspace requires --production-owner; use --profile and --profile-root for isolated installs",
      "production_denied",
    );
  }
  const resolved = resolveCliScope(
    {
      productionOwner,
      ...(values.profile !== undefined ? { profile: values.profile } : {}),
      ...(values["profile-root"] !== undefined ? { profileRoot: values["profile-root"] } : {}),
    },
    {
      env:
        productionOwner && values.workspace !== undefined
          ? { ...env, OVERSEER_T3_WORKSPACE: values.workspace }
          : env,
      ...(values.database !== undefined ? { runtimeLedgerPath: values.database } : {}),
    },
  );
  await assertNoWorkspaceSymlinkAlias(resolved.workspace);
  return {
    workspace: resolved.workspace,
    database: resolved.ledgerPath,
    isolated: resolved.isolated,
    profile: resolved.profile,
  };
}

if (import.meta.main)
  await resolveInstallTarget(process.argv.slice(2))
    .then(async ({ workspace, database, isolated, profile }) => {
      const instructions = await installOperatorLearning(workspace, database, {
        productionOwner: !isolated,
        profile,
      });
      console.log(
        `Installed. T3 scheduled task prompt: Read ${instructions} and carry out this review.`,
      );
    })
    .catch((error: unknown) => {
      console.error(formatCliError(error));
      process.exit(1);
    });
