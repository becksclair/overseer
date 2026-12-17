import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { access, chmod, copyFile, mkdir, mkdtemp, realpath, rm, stat } from "node:fs/promises";
import { validateHeaderName, validateHeaderValue } from "node:http";
import { isIP } from "node:net";
import { basename, isAbsolute, join, relative, sep } from "node:path";
import {
  containsOnePasswordReference,
  extractOnePasswordReferences,
} from "./onepassword-secrets.ts";
import type { OpenAiMcpAuth } from "./portable-plugins-schema.ts";
import { findPortableMcpServer } from "./portable-plugins.ts";

export type PortableMcpServerId = { plugin: string; server: string };
export type PortableMcpTarget =
  | {
      type: "stdio";
      command: string;
      executableDigest: string;
      args: string[];
      cwd: string;
      env: Record<string, string>;
    }
  | {
      type: "streamable-http";
      url: string;
      headers: Record<string, string>;
      oauth?: OpenAiMcpAuth;
    };

export class PortableMcpError extends Error {}

export function targetContainsOnePasswordReferences(target: PortableMcpTarget): boolean {
  const values =
    target.type === "stdio" ? Object.values(target.env) : Object.values(target.headers);
  return values.some(containsOnePasswordReference);
}

export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const object = value as Record<string, unknown>;
    return `{${Object.keys(object)
      .toSorted()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(object[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

export function fingerprint(value: unknown): string {
  return createHash("sha256").update(canonicalJson(value)).digest("hex");
}

function within(root: string, path: string) {
  const local = relative(root, path);
  return local !== ".." && !local.startsWith(`..${sep}`) && !isAbsolute(local);
}

async function executableFingerprint(path: string) {
  if (!(await stat(path)).isFile()) throw new PortableMcpError("Expected a regular executable.");
  await access(path, constants.X_OK);
  const hash = createHash("sha256");
  for await (const chunk of Bun.file(path).stream()) hash.update(chunk);
  return hash.digest("hex");
}

export async function stagePortableMcpExecutable(
  target: Extract<PortableMcpTarget, { type: "stdio" }>,
  stateDirectory: string,
) {
  const directory = await mkdtemp(join(stateDirectory, "mcp-exec-"));
  const command = join(directory, basename(target.command));
  const cleanup = () => rm(directory, { recursive: true, force: true });
  try {
    // Verify the exact private copy that will be launched, after all reads from the source path.
    await copyFile(target.command, command, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE);
    await chmod(command, 0o500);
    if ((await executableFingerprint(command)) === target.executableDigest)
      return { command, cleanup };
  } catch {
    await cleanup();
    throw new PortableMcpError("The plugin MCP executable could not be staged.");
  }
  await cleanup();
}

const managedHeaders = new Set([
  "accept",
  "connection",
  "content-length",
  "content-type",
  "host",
  "mcp-protocol-version",
  "mcp-session-id",
  "proxy-authorization",
  "transfer-encoding",
]);

function remoteTarget(
  rawUrl: string,
  fields: Record<string, string> = {},
  oauth?: OpenAiMcpAuth,
): PortableMcpTarget {
  const url = new URL(rawUrl);
  const host = url.hostname;
  const loopback =
    host === "localhost" || host === "[::1]" || (isIP(host) === 4 && host.startsWith("127."));
  if (
    url.username ||
    url.password ||
    rawUrl.includes("#") ||
    (url.protocol !== "https:" && !(url.protocol === "http:" && loopback))
  )
    throw new PortableMcpError(
      "An MCP endpoint must use HTTPS or loopback HTTP without URL credentials or a fragment.",
    );
  const headers: Record<string, string> = Object.create(null);
  for (const [name, value] of Object.entries(fields)) {
    const lower = name.toLowerCase();
    validateHeaderName(name);
    validateHeaderValue(name, value);
    if (managedHeaders.has(lower) || Object.hasOwn(headers, lower))
      throw new PortableMcpError("An MCP header is duplicated or reserved by the transport.");
    if (containsOnePasswordReference(value)) {
      if (oauth) {
        throw new PortableMcpError(
          "op:// secret references are only supported in non-OAuth plugin MCP headers.",
        );
      }
      try {
        extractOnePasswordReferences(value);
      } catch {
        throw new PortableMcpError("An MCP header contains a malformed op:// secret reference.");
      }
    }
    headers[lower] = value;
  }
  return { type: "streamable-http", url: url.href, headers, ...(oauth && { oauth }) };
}

export async function resolvePortableMcpTarget(
  id: PortableMcpServerId,
  stateDirectory: string,
  roots?: readonly string[],
) {
  const selected = await findPortableMcpServer(id.plugin, id.server, roots);
  if (!selected) throw new PortableMcpError("The configured plugin MCP server was not found.");
  const { root, format, declaration } = selected;
  const identity = [id.plugin, id.server, root];
  try {
    if (declaration.type === "streamable-http") {
      const target = remoteTarget(declaration.url, declaration.headers, declaration.auth);
      return { target, revision: fingerprint([...identity, target]) };
    }

    const dataKey = fingerprint([id.plugin, root]);
    const dataPath = join(stateDirectory, "data", dataKey);
    await mkdir(dataPath, { recursive: true, mode: 0o700 });
    const data = await realpath(dataPath);
    if (data !== join(await realpath(stateDirectory), "data", dataKey))
      throw new PortableMcpError("The plugin data directory left the configured state directory.");
    const expand = (value: string) =>
      value.replace(/\$\{PLUGIN_(ROOT|DATA)\}/g, (_, key) => (key === "ROOT" ? root : data));

    const raw = declaration.command;
    const packageCommand = !isAbsolute(raw) && raw.includes("/");
    const path = isAbsolute(raw) ? raw : packageCommand ? join(root, raw) : Bun.which(raw);
    if (!path) throw new PortableMcpError("The plugin executable could not be resolved.");
    const command = await realpath(path);
    if (packageCommand && !within(root, command))
      throw new PortableMcpError("The plugin executable left the package directory.");

    const rawCwd = declaration.cwd ?? root;
    const cwdValue = expand(rawCwd);
    const cwd = await realpath(isAbsolute(cwdValue) ? cwdValue : join(root, cwdValue));
    const cwdRoot = rawCwd.startsWith("${PLUGIN_DATA}") ? data : root;
    if (
      !(await stat(cwd)).isDirectory() ||
      ((format === "agent" || !isAbsolute(rawCwd)) && !within(cwdRoot, cwd))
    )
      throw new PortableMcpError("The plugin working directory is invalid.");

    const { getDefaultEnvironment } = await import("@modelcontextprotocol/sdk/client/stdio.js");
    const declaredEnv = Object.fromEntries(
      Object.entries(declaration.env ?? {}).map(([name, value]) => {
        const expanded = expand(value);
        if (containsOnePasswordReference(expanded)) {
          try {
            extractOnePasswordReferences(expanded);
          } catch {
            throw new PortableMcpError(
              "A plugin MCP environment variable contains a malformed op:// secret reference.",
            );
          }
        }
        return [name, expanded];
      }),
    );
    const target: PortableMcpTarget = {
      type: "stdio",
      command,
      executableDigest: await executableFingerprint(command),
      args: (declaration.args ?? []).map(expand),
      cwd,
      env: {
        ...getDefaultEnvironment(),
        ...declaredEnv,
        PLUGIN_ROOT: root,
        PLUGIN_DATA: data,
      },
    };
    return { target, revision: fingerprint([...identity, target]) };
  } catch (error) {
    if (error instanceof PortableMcpError) throw error;
    throw new PortableMcpError("The plugin MCP transport could not be resolved.");
  }
}
