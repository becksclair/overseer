import { mkdir } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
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

/** The scheduled review's command line: `history next [threadId] [--local] | done <sourceRef>`. */
async function main() {
  const args = process.argv.slice(2);
  // --local reads actions from the ledger alone, with no T3 credential or connection.
  const local = args.includes("--local");
  const [command, value, ...rest] = args.filter((arg) => arg !== "--local");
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
  if (!valid)
    throw new Error(
      "Usage: history next [threadId] [--local] | done <sourceRef> [--wrote <skill>@<sha256> | --skipped]",
    );
  const root = process.env.OVERSEER_PROJECT_DIR || join(homedir(), "projects", "overseer");
  const ledgerPath = process.env.OVERSEER_DATABASE ?? join(root, ".overseer", "overseer.sqlite");
  const workspace = process.env.OVERSEER_T3_WORKSPACE ?? join(homedir(), ".overseer", "operator");
  const statePath =
    process.env.OVERSEER_LEARNING_STATE ?? join(workspace, ".overseer-learning", "reviewed.sqlite");
  await mkdir(dirname(statePath), { recursive: true, mode: 0o700 });
  const db = openHistory(ledgerPath, statePath);
  try {
    if (command === "done") {
      if (disposition) await acknowledge(db, workspace, value!, disposition);
      else markReviewed(db, value!);
      return;
    }
    if (local) {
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

if (import.meta.main) await main();
