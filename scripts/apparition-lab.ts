import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { labDatabase } from "./lab-wall.ts";

/** Where the lab's display server listens on this computer. */
export const APPARITION_PORT = 49294;

export async function setupApparitionLab(home: string, directory: string) {
  const plugin = join(home, ".overseer", "plugins", "apparition");
  const bearer = (await readFile(join(directory, "apparition.jwt"), "utf8")).trim();
  if (!/^[\w.-]+$/.test(bearer)) throw new Error("Missing lab bearer");
  await mkdir(plugin, { recursive: true, mode: 0o700 });
  await writeFile(
    join(plugin, "plugin.json"),
    JSON.stringify({
      $schema: "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json",
      name: "apparition",
      version: "0.0.1",
      description: "Compose and present interactive scenes on lab displays.",
    }),
    { flag: "wx", mode: 0o600 },
  );
  await writeFile(
    join(plugin, "mcp.json"),
    JSON.stringify({
      $schema: "https://agent-plugins.org/schemas/1.0.0/mcp.schema.json",
      mcpServers: {
        apparition: {
          type: "streamable-http",
          url: `http://127.0.0.1:${APPARITION_PORT}/mcp`,
          headers: { Authorization: "Bearer " + bearer },
        },
      },
    }),
    { flag: "wx", mode: 0o600 },
  );
}

export function labUsage(ledger: Database) {
  return ledger
    .query<{ tokens: number; usd: number }, []>(
      "SELECT coalesce(sum(total_tokens),0) AS tokens,coalesce(sum(cost_usd),0)+(SELECT coalesce(sum(cost_usd),0) FROM voice_call_usage) AS usd FROM usage_events",
    )
    .get()!;
}

// Cancel on an unavailable meter. Include wall time because voice usage settles at hangup.
export function guardLabCall(database: string, stop: () => void) {
  const start = Date.now();
  function sample() {
    // The daemon writes this folder while the call runs.
    const ledger = new Database(labDatabase(database), { readonly: true });
    try {
      ledger.exec("PRAGMA busy_timeout=1000");
      return labUsage(ledger);
    } finally {
      ledger.close();
    }
  }
  let latest = sample();
  const interval = setInterval(() => {
    try {
      const usage = sample();
      latest = usage;
      if (Date.now() - start < 240_000 && usage.tokens < 350_000 && usage.usd < 1) return;
    } catch (error) {
      console.error("Lost lab usage meter", error instanceof Error ? error.name : "unknown");
    }
    clearInterval(interval);
    console.error("Lab call stopped at safety limit", latest, Date.now() - start);
    stop();
  }, 500);
  return () => clearInterval(interval);
}
