import { expect, test } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { syntheticConnector } from "./synthetic-connector.ts";

test("a stand-in installs as a plugin whose tools only read and answer", async () => {
  const home = await mkdtemp(join(tmpdir(), "synthetic-connector-"));
  const connector = syntheticConnector(
    "town-maps",
    "Town Maps",
    [{ name: "find", description: "Find a place.", inputSchema: { type: "object" } }],
    (tool, args) => ({ tool, args }),
  );
  try {
    await connector.setup(home);
    const { mcpServers } = JSON.parse(
      await readFile(join(home, ".overseer", "plugins", "town-maps", ".mcp.json"), "utf8"),
    ) as { mcpServers: Record<string, { url: string }> };
    const post = (body: object) =>
      fetch(mcpServers["town-maps"]!.url, { method: "POST", body: JSON.stringify(body) });
    const rpc = async (method: string, params: object = {}) =>
      ((await (await post({ id: 1, method, params })).json()) as { result: unknown }).result;

    expect((await post({ method: "notifications/initialized" })).status).toBe(202);
    expect(await rpc("tools/list")).toMatchObject({
      tools: [{ name: "find", annotations: { readOnlyHint: true } }],
    });
    expect(await rpc("tools/call", { name: "find", arguments: { near: "home" } })).toMatchObject({
      structuredContent: { tool: "find", args: { near: "home" } },
    });
  } finally {
    connector.stop();
    await rm(home, { recursive: true, force: true });
  }
});
