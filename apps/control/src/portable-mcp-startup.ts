import type { OperatorToolBinding } from "@overseer/operator-contract";
import type { Database } from "bun:sqlite";
import { readFile } from "node:fs/promises";
import { dirname, isAbsolute, join } from "node:path";
import { z } from "zod";
import { PortableMcpGrants } from "./portable-mcp-grants.ts";
import { portableMcpRead } from "./portable-mcp-registry.ts";
import { PortableMcp } from "./portable-mcp.ts";

const capabilityName = z.string().refine((value) => value.trim().length > 0);
const capabilitySchema = z.strictObject({
  plugin: capabilityName,
  server: capabilityName,
  tool: capabilityName,
  revision: z.string().regex(/^[a-f0-9]{64}$/),
});
const roots = z.array(z.string().refine(isAbsolute)).min(1).optional();
const identifier = z.string().regex(/^[a-z][a-z0-9_]{0,31}$/);
const namedSource = capabilitySchema.extend({ name: identifier, key: identifier.optional() });
const sources = z
  .array(namedSource)
  .min(1)
  .max(8)
  .refine((list) => {
    const names = new Set(list.map(({ name }) => name));
    const targets = new Set(
      list.map(({ plugin, server, tool }) => JSON.stringify([plugin, server, tool])),
    );
    return names.size === list.length && targets.size === list.length;
  });
const selectionSchema = z.union([
  capabilitySchema.extend({ roots }),
  z.strictObject({ sources, roots }),
]);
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
  const loader = new PortableMcp(
    new PortableMcpGrants(database),
    join(dirname(databasePath), "plugin-state"),
    selection.roots,
  );

  const selected = "sources" in selection ? selection.sources : [selection];
  const reads = selected
    .map((source) => statusRead(loader, source))
    .filter(({ pinned }) => pinned());
  if (!reads.length) return;

  return {
    bind({ isCurrent }: { isCurrent: () => boolean }) {
      const active = new Map(
        reads
          .filter(({ pinned }) => pinned())
          .map(({ name, read, pinned }) => [
            name,
            read.bind({ isCurrent: () => isCurrent() && pinned() }),
          ]),
      );
      return {
        tools: Array.from(active.values()).flatMap(({ tools }) => tools),
        async invoke(
          name: string,
          args: unknown,
          call: Parameters<OperatorToolBinding["invoke"]>[2],
        ) {
          const binding = active.get(name);
          if (!binding)
            return { kind: "denied", reason: "This portable MCP tool is unavailable" } as const;
          return binding.invoke(name, args, call);
        },
      };
    },
  };
}

function statusRead(
  loader: PortableMcp,
  source: z.infer<typeof capabilitySchema> | z.infer<typeof namedSource>,
) {
  const { plugin, server, tool, revision } = source;
  const { name: alias, key } = "name" in source ? source : {};
  const name = alias ? `portable_status_${alias}` : "portable_status";
  const capability = { plugin, server, tool };
  const empty = z.strictObject({});
  const read = portableMcpRead(loader, {
    name,
    description: alias
      ? `Read the configured ${alias} status.`
      : "Read the configured status source.",
    // Pi advertises the schema's input. Only the daemon derives the MCP arguments.
    inputSchema: key === undefined ? empty : empty.transform(() => ({ key })),
    outputSchema: z.strictObject({ status: z.string().min(1).max(256) }),
    capability,
    revision,
    claimRead({ capability: target, revision: pinnedRevision, arguments: args }) {
      return (
        target.plugin === plugin &&
        target.server === server &&
        target.tool === tool &&
        pinnedRevision === revision &&
        (key === undefined
          ? Object.keys(args).length === 0
          : Object.keys(args).length === 1 && Object.hasOwn(args, "key") && args.key === key)
      );
    },
  });

  return { name, read, pinned: () => loader.hasPinnedCapability(capability, revision) };
}
