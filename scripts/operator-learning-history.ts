import { mkdir } from "node:fs/promises";
import { dirname } from "node:path";
import {
  acknowledge,
  type Disposition,
  markReviewed,
  nextEvidence,
  openHistory,
  type Page,
} from "../apps/control/src/learning/history.ts";
import {
  defaultT3CredentialPath,
  readT3Credential,
  T3McpClient,
  t3AccessToken,
} from "../packages/t3-operator/src/index.ts";
import {
  assertNoWorkspaceSymlinkAlias,
  extractScopeFlags,
  formatCliError,
  resolveCliScope,
} from "./operator-learning-skill.ts";

const USAGE =
  "Usage: history next [threadId] [--local] [scope] | done <sourceRef> [--wrote <skill>@<sha256> | --skipped] [scope]";

function parseHistoryArgs(argv: string[]) {
  const { rest: afterScope, scope } = extractScopeFlags(argv, USAGE);
  let database: string | undefined;
  let local = false;
  const positional: string[] = [];

  for (let index = 0; index < afterScope.length; index++) {
    const token = afterScope[index]!;
    if (token === "--local") {
      local = true;
    } else if (token === "--database") {
      if (database !== undefined) throw new Error("Duplicate --database flag");
      const value = afterScope[index + 1];
      if (value === undefined || value.startsWith("--"))
        throw new Error(`Missing value for --database\n\n${USAGE}`);
      database = value;
      index++;
    } else {
      positional.push(token);
    }
  }

  const [command, value, ...rest] = positional;
  // done may name its disposition: a skill write to verify, or a deliberate skip.
  const wrote =
    rest.length === 2 && rest[0] === "--wrote"
      ? rest[1]!.match(/^([^@\s]+)@([0-9a-f]{64})$/)
      : null;
  const disposition: Disposition | undefined = wrote
    ? { wrote: { skill: wrote[1]!, sha256: wrote[2]! } }
    : rest.length === 1 && rest[0] === "--skipped"
      ? { skipped: true }
      : undefined;
  const valid =
    command === "next"
      ? !rest.length
      : command === "done" && !!value && !local && (!rest.length || !!disposition);
  if (!valid) throw new Error(USAGE);

  return { command, value, local, disposition, database, scope };
}

/**
 * The scheduled review's history command line. Owner-deployed bundles preserve baked paths and T3
 * access; source invocations isolate to a non-production profile with local-only evidence reads
 * unless `--production-owner` is passed explicitly.
 */
async function main() {
  const { command, value, local, disposition, database, scope } = parseHistoryArgs(
    process.argv.slice(2),
  );
  const resolved = resolveCliScope(scope, {
    runtimeLedgerPath: database,
    allowInstalled: true,
  });
  await assertNoWorkspaceSymlinkAlias(resolved.workspace);

  await mkdir(dirname(resolved.statePath), { recursive: true, mode: 0o700 });
  const db = openHistory(resolved.ledgerPath, resolved.statePath);
  try {
    if (command === "done") {
      if (disposition) await acknowledge(db, resolved.workspace, value!, disposition);
      else markReviewed(db, value!);
      return;
    }
    // Isolated source/dev/test invocations never read T3 credentials or contact T3.
    if (local || !resolved.allowT3) {
      console.log(JSON.stringify(await nextEvidence(db, "local", value ?? null)));
      return;
    }
    const path = process.env.OVERSEER_T3_CREDENTIAL ?? defaultT3CredentialPath();
    const credential = await readT3Credential(path);
    const client = new T3McpClient({
      origin: process.env.OVERSEER_T3_ORIGIN ?? credential.origin,
      accessToken: t3AccessToken(path),
      clientName: "overseerd",
    });
    console.log(
      JSON.stringify(
        await nextEvidence(
          db,
          (threadId, afterPosition) =>
            client.call<Page>("t3_thread_read", {
              threadId,
              view: "activity",
              afterPosition,
              limit: 100,
              maxCharsPerItem: 256,
              runLimit: 1,
            }),
          value ?? null,
        ),
      ),
    );
  } finally {
    db.close();
  }
}

if (import.meta.main)
  await main().catch((error: unknown) => {
    console.error(formatCliError(error));
    process.exit(1);
  });
