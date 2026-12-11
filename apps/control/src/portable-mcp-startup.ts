import type { Database } from "bun:sqlite";
import { readFile } from "node:fs/promises";
import { dirname, isAbsolute, join } from "node:path";
import { z } from "zod";
import { PortableMcpGrants } from "./portable-mcp-grants.ts";
import { portableMcpRead } from "./portable-mcp-registry.ts";
import { PortableMcp } from "./portable-mcp.ts";

const capabilityName = z.string().refine((value) => value.trim().length > 0);
const selectionSchema = z.strictObject({
  plugin: capabilityName,
  server: capabilityName,
  tool: capabilityName,
  revision: z.string().regex(/^[a-f0-9]{64}$/),
  roots: z.array(z.string().refine(isAbsolute)).min(1).optional(),
});
type PortableMcpSelection = z.infer<typeof selectionSchema>;

export async function readPortableMcpSelection(
  path: string | undefined,
): Promise<PortableMcpSelection | undefined> {
  if (path === undefined) return;
  if (!isAbsolute(path)) throw new Error("OVERSEER_PORTABLE_READ_CONFIG must be an absolute path");
  try {
    return selectionSchema.parse(JSON.parse(await readFile(path, "utf8")));
  } catch {
    throw new Error("OVERSEER_PORTABLE_READ_CONFIG must point to a valid portable read JSON file");
  }
}

export function configuredPortableMcpRead(
  selection: PortableMcpSelection | undefined,
  database: Database,
  databasePath: string,
) {
  if (!selection) return;
  const { plugin, server, tool, revision, roots } = selection;
  const capability = { plugin, server, tool };
  const loader = new PortableMcp(
    new PortableMcpGrants(database),
    join(dirname(databasePath), "plugin-state"),
    roots,
  );

  const pinned = () => loader.hasPinnedCapability(capability, revision);
  if (!pinned()) return;
  const read = portableMcpRead(loader, {
    name: "portable_status",
    description: "Read the configured status source.",
    inputSchema: z.strictObject({}),
    outputSchema: z.strictObject({ status: z.string().min(1).max(256) }),
    capability,
    revision,
    claimRead({ capability: target, revision: pinnedRevision, arguments: args }) {
      return (
        target.plugin === plugin &&
        target.server === server &&
        target.tool === tool &&
        pinnedRevision === revision &&
        Object.keys(args).length === 0
      );
    },
  });

  return {
    bind({ isCurrent }: { isCurrent: () => boolean }) {
      const binding = read.bind({ isCurrent: () => isCurrent() && pinned() });
      return pinned() ? binding : { ...binding, tools: [] };
    },
  };
}
