/**
 * A connector on loopback, for evaluations that need a service which cannot be played for real, such
 * as Google Maps or what the owner's phone knows. Its tools only read, unless they say otherwise.
 */
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { PluginPermissionTier } from "../packages/protocol/src/index.ts";

export type SyntheticTool = {
  name: string;
  description: string;
  inputSchema: object;
  annotations?: object;
};

export function syntheticConnector(
  name: string,
  title: string,
  tools: readonly SyntheticTool[],
  answer: (tool: string, args: Record<string, unknown>) => unknown,
  /** What the owner lets it do without a card. */
  permissionTier: PluginPermissionTier = "allow_low_risk",
  /** What it gives out at an address of its own, such as a download link. */
  download: (path: string) => Response | undefined = () => undefined,
) {
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      if (request.method !== "POST")
        return download(new URL(request.url).pathname) ?? new Response(null, { status: 405 });
      const { id, method, params } = (await request.json()) as {
        id?: number;
        method: string;
        params: { name: string; arguments?: Record<string, unknown> };
      };
      if (id === undefined) return new Response(null, { status: 202 });
      const ok = (result: unknown) => Response.json({ jsonrpc: "2.0", id, result });
      if (method === "initialize")
        return ok({
          protocolVersion: "2025-11-25",
          capabilities: { tools: {} },
          serverInfo: { name, version: "1.0.0" },
        });
      if (method === "tools/list")
        return ok({
          tools: tools.map((tool) => ({ annotations: { readOnlyHint: true }, ...tool })),
        });
      if (method === "tools/call") {
        const data = await answer(params.name, params.arguments ?? {});
        return ok({
          structuredContent: data,
          content: [{ type: "text", text: JSON.stringify(data) }],
        });
      }
      return Response.json({
        jsonrpc: "2.0",
        id,
        error: { code: -32601, message: "Unknown method" },
      });
    },
  });
  return {
    name,
    permissionTier,
    port: server.port!,
    url: server.url.href,
    stop: () => server.stop(true),
    async setup(home: string) {
      const dir = join(home, ".overseer", "plugins", name);
      await mkdir(join(dir, ".claude-plugin"), { recursive: true });
      await writeFile(
        join(dir, ".mcp.json"),
        JSON.stringify({
          mcpServers: { [name]: { type: "streamable-http", url: server.url.href + "mcp" } },
        }),
      );
      await writeFile(
        join(dir, ".claude-plugin", "plugin.json"),
        JSON.stringify({
          name,
          version: "1.0.0",
          description: title,
          extensions: { "com.openai": { interface: { displayName: title } } },
        }),
      );
    },
  };
}

export type SyntheticConnector = ReturnType<typeof syntheticConnector>;
