import type { OperatorToolBinding } from "@overseer/operator-contract";
import type { z } from "zod";
import type { PortableMcp } from "./portable-mcp.ts";

type Capability = Parameters<PortableMcp["invoke"]>[0];
type Invocation = Parameters<Parameters<PortableMcp["invoke"]>[3]>[0];
type ReadTool = {
  name: string;
  description: string;
  inputSchema: z.ZodType<Record<string, unknown>>;
  outputSchema: z.ZodType;
  capability: Capability;
  revision: string;
  claimRead: (invocation: Readonly<Invocation & { toolCallId: string }>) => boolean;
};

type ReadResult =
  | { kind: "result"; value: { trust: "untrusted"; plugin: string; data: unknown } }
  | { kind: "denied" | "unavailable"; reason: string };

const stale = { kind: "denied", reason: "Tool binding is no longer active" } as const;
const unavailable = { kind: "unavailable", reason: "The portable MCP read failed" } as const;

/** Publishes a single daemon-selected read. An enabled transport alone grants no call authority. */
export function portableMcpRead(
  loader: PortableMcp,
  { name, description, inputSchema, outputSchema, capability, revision, claimRead }: ReadTool,
) {
  const selected = { ...capability };
  return {
    bind({ isCurrent }: { isCurrent: () => boolean }) {
      return {
        tools: [{ name, description, inputSchema, validateRawArguments: true }],
        async invoke(
          requestedName: string,
          args: unknown,
          { toolCallId, signal }: Parameters<OperatorToolBinding["invoke"]>[2],
        ): Promise<ReadResult> {
          const current = () => !signal?.aborted && isCurrent() === true;
          if (!current()) return stale;
          if (requestedName !== name)
            return { kind: "denied", reason: "This portable MCP tool is unavailable" };
          const parsed = inputSchema.safeParse(args);
          if (!parsed.success || typeof toolCallId !== "string" || !toolCallId)
            return { kind: "denied", reason: "Invalid portable MCP read request" };

          let denied = false;
          try {
            const { result } = await loader.invoke(
              selected,
              revision,
              parsed.data,
              (invocation) => {
                denied =
                  !current() || claimRead({ ...invocation, toolCallId }) !== true || !current();
                return !denied;
              },
            );
            if (!current()) return stale;
            if (result.isError) return unavailable;
            const output = outputSchema.safeParse(result.structuredContent);
            return output.success
              ? {
                  kind: "result",
                  value: { trust: "untrusted", plugin: selected.plugin, data: output.data },
                }
              : unavailable;
          } catch {
            if (!current()) return stale;
            return denied
              ? { kind: "denied", reason: "The portable MCP read is not authorized" }
              : unavailable;
          }
        },
      } satisfies OperatorToolBinding;
    },
  };
}
