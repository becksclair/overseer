import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";

/**
 * Stands in for `sky-cua-client mcp`: line-delimited JSON-RPC, with the observation artifact
 * written before the response. Its scenario and its record of what it received live in the
 * directory given as the first argument.
 */
export type SkyCuaScenario = {
  result?: unknown;
  artifact?: { path: string; data: string };
  delayMs?: number;
  raw?: "oversized" | "malformed" | "exit";
  silentInitialize?: boolean;
};

if (import.meta.main) {
  const [directory = "", ...args] = process.argv.slice(2);
  const scenario = JSON.parse(
    readFileSync(join(directory, "scenario.json"), "utf8"),
  ) as SkyCuaScenario;
  const record = (entry: unknown) =>
    appendFileSync(join(directory, "record.jsonl"), `${JSON.stringify(entry)}\n`);
  record({ pid: process.pid, args, cwd: process.cwd(), env: process.env });

  for await (const line of createInterface({ input: process.stdin })) {
    const message = JSON.parse(line) as { id?: number; method: string; params?: unknown };
    record({ method: message.method, params: message.params });
    const reply = (result: unknown) =>
      process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: message.id, result })}\n`);

    if (message.method === "initialize" && !scenario.silentInitialize)
      reply({
        protocolVersion: "2025-06-18",
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: "sky-cua", version: "0.1.0" },
      });
    if (message.method !== "tools/call") continue;

    await Bun.sleep(scenario.delayMs ?? 0);
    if (scenario.artifact) {
      mkdirSync(dirname(scenario.artifact.path), { recursive: true, mode: 0o700 });
      writeFileSync(scenario.artifact.path, Buffer.from(scenario.artifact.data, "base64"));
    }
    if (scenario.raw === "exit") process.exit(1);
    else if (scenario.raw === "malformed") process.stdout.write("/private/secret.webp\n");
    else if (scenario.raw === "oversized") process.stdout.write("x".repeat(17 * 1024 * 1024));
    else reply(scenario.result);
  }
}
