import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { ToolListChangedNotificationSchema, type Tool } from "@modelcontextprotocol/sdk/types.js";
import { CfWorkerJsonSchemaValidator } from "@modelcontextprotocol/sdk/validation/cfworker";
import { z } from "zod";
import type { PortableMcpGrants } from "./portable-mcp-grants.ts";
import {
  fingerprint,
  PortableMcpError,
  resolvePortableMcpTarget,
  stagePortableMcpExecutable,
  type PortableMcpServerId,
} from "./portable-mcp-target.ts";

type Grant = NonNullable<ReturnType<PortableMcpGrants["get"]>>;
type CapabilityId = PortableMcpServerId & { tool: string };
const request = { timeout: 10_000 };
const argsSchema = z.record(z.string(), z.json());
const validator = new CfWorkerJsonSchemaValidator();
type Args = z.infer<typeof argsSchema>;

function capabilityRevision(grant: Grant, tool: string) {
  return fingerprint([grant.id, grant.transportRevision, grant.toolsRevision, tool]);
}

function matchesCapabilityRevision(grant: Grant | null, tool: string, revision: string) {
  return (
    !!grant?.toolsRevision && !grant.invalidated && capabilityRevision(grant, tool) === revision
  );
}

function descriptor(id: PortableMcpServerId, grant: Grant, tool: Tool) {
  return {
    capability: { plugin: id.plugin, server: id.server, tool: tool.name },
    revision: capabilityRevision(grant, tool.name),
    description: tool.description,
    inputSchema: tool.inputSchema,
  };
}

function httpTransport(url: string, headers: Record<string, string>) {
  return new StreamableHTTPClientTransport(new URL(url), {
    requestInit: { headers },
    fetch: (resource, init) => {
      if (String(resource) !== url) throw new PortableMcpError("The MCP request changed endpoint.");
      const deadline = AbortSignal.timeout(request.timeout);
      const signal = init?.signal ? AbortSignal.any([init.signal, deadline]) : deadline;
      return fetch(resource, { ...init, signal, redirect: "error", proxy: false });
    },
  });
}

async function listTools(client: Client) {
  const tools = new Map<string, Tool>();
  const cursors = new Set<string>();
  let cursor: string | undefined;
  for (;;) {
    const page = await client.listTools(cursor ? { cursor } : undefined, request);
    for (const tool of page.tools) {
      if (tools.size === 256 || tools.has(tool.name))
        throw new PortableMcpError(
          "The MCP tool catalog is too large or contains duplicate names.",
        );
      tools.set(tool.name, tool);
    }
    cursor = page.nextCursor;
    if (!cursor) return [...tools.values()].toSorted((a, b) => a.name.localeCompare(b.name, "en"));
    if (cursors.size === 16 || cursors.has(cursor))
      throw new PortableMcpError("The MCP tool catalog has invalid pagination.");
    cursors.add(cursor);
  }
}

function catalogRevision(tools: Tool[]) {
  return fingerprint(
    tools.map(
      ({ name, title, description, inputSchema, outputSchema, annotations, execution, _meta }) => ({
        name,
        title: title ?? null,
        description: description ?? null,
        inputSchema,
        outputSchema: outputSchema ?? null,
        annotations: annotations ?? null,
        execution: execution ?? null,
        metadata: _meta ?? null,
      }),
    ),
  );
}

/** Callers supply a daemon policy/approval claim. Tool and transport metadata grant no authority. */
export class PortableMcp {
  constructor(
    private readonly grants: PortableMcpGrants,
    private readonly stateDirectory: string,
    private readonly roots?: readonly string[],
  ) {}

  async enable(id: PortableMcpServerId) {
    const { revision } = await this.#resolve(id);
    this.grants.enable(id, revision);
  }

  disable(id: PortableMcpServerId) {
    this.grants.disable(id);
  }

  /** Checks the stored pin without resolving or connecting to the plugin transport. */
  hasPinnedCapability(id: CapabilityId, revision: string) {
    return matchesCapabilityRevision(this.grants.get(id), id.tool, revision);
  }

  async tools(id: PortableMcpServerId) {
    return this.#withCatalog(id, this.#enabledGrant(id), (_client, grant, tools) =>
      tools.map((tool) => descriptor(id, grant, tool)),
    );
  }

  async invoke(
    id: CapabilityId,
    expectedRevision: string,
    input: unknown,
    claimAuthorization: (invocation: {
      capability: CapabilityId;
      revision: string;
      arguments: Args;
    }) => boolean,
  ) {
    const args = argsSchema.safeParse(input).data;
    if (!args) throw new PortableMcpError("MCP arguments must be a JSON object.");
    const initial = this.#enabledGrant(id);
    if (!matchesCapabilityRevision(initial, id.tool, expectedRevision))
      throw new PortableMcpError("The MCP capability revision has changed.");
    return this.#withCatalog(id, initial, async (client, grant, tools) => {
      const tool = tools.find(({ name }) => name === id.tool);
      if (!tool) throw new PortableMcpError("The MCP tool was not found.");
      if (tool.execution?.taskSupport === "required")
        throw new PortableMcpError("The MCP tool requires unsupported task execution.");
      const { revision, capability } = descriptor(id, grant, tool);
      if (revision !== expectedRevision)
        throw new PortableMcpError("The MCP capability revision has changed.");

      let valid = false;
      try {
        valid = validator.getValidator(tool.inputSchema)(args).valid;
      } catch {
        throw new PortableMcpError("The MCP tool input schema is unsupported.");
      }
      if (!valid)
        throw new PortableMcpError("MCP arguments did not match the enabled tool schema.");

      if (claimAuthorization({ capability, revision, arguments: structuredClone(args) }) !== true)
        throw new PortableMcpError("The MCP invocation is not authorized.");
      const latest = this.grants.get(id);
      if (latest?.id !== grant.id || latest.invalidated)
        throw new PortableMcpError("The MCP server grant changed.");
      const result = await client.callTool(
        { name: tool.name, arguments: args },
        undefined,
        request,
      );
      if (
        tool.outputSchema &&
        !result.isError &&
        !validator.getValidator(tool.outputSchema)(result.structuredContent).valid
      )
        throw new PortableMcpError("The MCP result did not match the enabled output schema.");
      return { trust: "untrusted" as const, result };
    });
  }

  #resolve(id: PortableMcpServerId) {
    return resolvePortableMcpTarget(id, this.stateDirectory, this.roots);
  }

  async #verifyTarget(id: PortableMcpServerId, grant: Grant) {
    const resolved = await this.#resolve(id).catch(() => undefined);
    if (!resolved || resolved.revision !== grant.transportRevision) {
      this.grants.invalidate(id, grant);
      throw new PortableMcpError("The MCP transport changed. Enable the server again.");
    }
    const latest = this.grants.get(id);
    if (latest?.id !== grant.id || latest.invalidated)
      throw new PortableMcpError("The MCP server grant changed.");
    return resolved.target;
  }

  #enabledGrant(id: PortableMcpServerId) {
    const grant = this.grants.get(id);
    if (!grant || grant.invalidated)
      throw new PortableMcpError("Enable this plugin MCP server before using it.");
    return grant;
  }

  async #withCatalog<T>(
    id: PortableMcpServerId,
    initial: Grant,
    operation: (client: Client, grant: Grant, tools: Tool[]) => T | Promise<T>,
  ) {
    const target = await this.#verifyTarget(id, initial);
    const staged =
      target.type === "stdio"
        ? await stagePortableMcpExecutable(target, this.stateDirectory)
        : undefined;
    const client = new Client(
      { name: "overseerd", version: "1" },
      { jsonSchemaValidator: validator },
    );
    let catalogChanged = false;
    client.setNotificationHandler(ToolListChangedNotificationSchema, () => {
      catalogChanged = true;
    });
    let transport: StdioClientTransport | StreamableHTTPClientTransport | undefined;
    try {
      const latest = this.grants.get(id);
      if (latest?.id !== initial.id || latest.invalidated)
        throw new PortableMcpError("The MCP server grant changed.");
      if (target.type === "stdio") {
        if (!staged) {
          this.grants.invalidate(id, initial);
          throw new PortableMcpError("The MCP transport changed. Enable the server again.");
        }
        transport = new StdioClientTransport({
          command: staged.command,
          args: target.args,
          cwd: target.cwd,
          env: target.env,
          stderr: "ignore",
          maxBufferSize: 1024 * 1024,
        });
      } else {
        transport = httpTransport(target.url, target.headers);
      }
      await client.connect(transport, request);
      const tools = await listTools(client);
      const revision = catalogRevision(tools);
      await this.#verifyTarget(id, initial);
      if (catalogChanged) {
        const current = this.grants.get(id);
        if (
          current?.id === initial.id &&
          current.toolsRevision !== null &&
          current.toolsRevision !== revision
        ) {
          this.grants.invalidate(id, current);
          throw new PortableMcpError("The MCP tool catalog changed. Enable the server again.");
        }
        throw new PortableMcpError(
          "The MCP tool catalog changed during inspection. Retry inspection.",
        );
      }
      const pinned = this.grants.pin(id, initial, revision);
      if (pinned?.id !== initial.id || pinned.invalidated)
        throw new PortableMcpError("The MCP server grant changed.");
      if (pinned.toolsRevision !== revision) {
        this.grants.invalidate(id, pinned);
        throw new PortableMcpError("The MCP tool catalog changed. Enable the server again.");
      }
      return await operation(client, pinned, tools);
    } catch (error) {
      if (error instanceof PortableMcpError) throw error;
      throw new PortableMcpError("The plugin MCP request did not complete.");
    } finally {
      if (transport instanceof StreamableHTTPClientTransport)
        await transport.terminateSession().catch(() => undefined);
      await client.close().catch(() => undefined);
      await staged?.cleanup().catch(() => undefined);
    }
  }
}
