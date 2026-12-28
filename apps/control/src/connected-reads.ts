import type { OperatorToolBinding } from "@overseer/operator-contract";
import { z } from "zod";
import type { BrainSubagentCoordinator } from "./brain-subagents.ts";
import type { PortableMcpPool } from "./portable-mcp-pool.ts";
import { pluginSources } from "./source-labels.ts";

const list = {
  name: "list_connected_reads",
  description:
    "List connected apps and servers. Give a plugin name to see its read tools and their argument schemas, including calendars, messages, mail, maps or files.",
  inputSchema: z.strictObject({ plugin: z.string().optional() }),
  validateRawArguments: true,
} as const;
const read = {
  name: "read_connected_app",
  description:
    "Read a connected app using a plugin, server, tool and JSON arguments from list_connected_reads. Use '{}' for no arguments.",
  inputSchema: z.strictObject({
    plugin: z.string(),
    server: z.string(),
    tool: z.string(),
    argumentsJson: z.string(),
  }),
  validateRawArguments: true,
} as const;

/** Use the same installed servers and read-only dispatch as the daemon's background lookups.
 * Descriptions and schemas from a server stay inside an outside result, like the records themselves. */
export function connectedReads(
  apps: Pick<BrainSubagentCoordinator, "listPlugins">,
  pool: Pick<PortableMcpPool, "listTools" | "callReadOnlyTool">,
  current: () => boolean,
): OperatorToolBinding {
  const unavailable = { kind: "unavailable", reason: "The connected app could not be read." };
  return {
    tools: [list, read],
    async invoke(name, args, { signal }) {
      const active = () => !signal?.aborted && current();
      const query = name === list.name && list.inputSchema.safeParse(args).data;
      const request = name === read.name && read.inputSchema.safeParse(args).data;
      if (!query && !request) return { kind: "denied", reason: "Invalid app read." };
      const plugin = request ? request.plugin : query && query.plugin;
      try {
        const appsNow = await apps.listPlugins(undefined, undefined, { includeDisabled: false });
        const servers = appsNow.flatMap((app) =>
          app.enabled && (!plugin || plugin === app.name)
            ? app.mcpServers.map(({ name: server }) => ({ plugin: app.name, server }))
            : [],
        );
        if (!active()) return unavailable;
        if (!plugin) return { kind: "untrusted", source: "daemon", data: { servers } };
        const result = (data: unknown) => ({
          kind: "untrusted",
          source: "portable-mcp",
          sourceLabels: pluginSources(plugin),
          data,
        });
        const catalog = async (id: (typeof servers)[number]) =>
          (await pool.listTools(id, { signal, background: "cancel" })).filter(
            (tool) =>
              tool.annotations?.readOnlyHint &&
              !tool.annotations.destructiveHint &&
              !tool.sendsMessage,
          );
        if (!request) {
          const listings = await Promise.all(
            servers.map(async (id) => {
              try {
                const tools = (await catalog(id)).map(
                  ({ name: tool, description, inputSchema }) => ({
                    name: tool,
                    description,
                    inputSchema,
                  }),
                );
                return { ...id, tools };
              } catch {
                return { ...id, unavailable: true };
              }
            }),
          );
          return result({ servers: listings });
        }
        const id = servers.find(({ server }) => server === request.server);
        if (!id || !(await catalog(id)).some((tool) => tool.name === request.tool))
          return unavailable;
        const input = JSON.parse(request.argumentsJson);
        const answer = await pool.callReadOnlyTool(id, request.tool, input, {
          signal,
          authorize: active,
        });
        return answer.isError || !active() ? unavailable : result(answer.data);
      } catch {
        return unavailable;
      }
    },
  };
}
