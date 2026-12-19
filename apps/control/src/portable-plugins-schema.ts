import { validateHeaderName, validateHeaderValue } from "node:http";
import { isIP } from "node:net";
import { z } from "zod";

export const manifestPaths = {
  agent: "plugin.json",
  cursor: ".cursor-plugin/plugin.json",
  codex: ".codex-plugin/plugin.json",
  claude: ".claude-plugin/plugin.json",
} as const;
export type PluginFormat = keyof typeof manifestPaths;

const schemaBase = "https://agent-plugins.org/schemas/1.0.0/";
const text = z.string().trim().min(1);
export const configObject = z.record(z.string(), z.unknown());
export const portablePluginSessionScopeSchema = z.enum(["all", "phone-call-only"]);
export type PortablePluginSessionScope = z.infer<typeof portablePluginSessionScopeSchema>;
const source = z.union([text, configObject]);
const sources = z.union([source, z.array(source)]);
const paths = z.union([text, z.array(text)]);
const metadata = z.object({
  name: z.string().regex(/^[a-z0-9]+(?:[.-][a-z0-9]+)*$/),
  version: z.string().optional(),
  description: z.string().optional(),
  author: z
    .object({
      name: z.string().optional(),
      email: z.string().optional(),
      url: z.string().optional(),
    })
    .optional(),
  homepage: z.string().optional(),
  repository: z.string().optional(),
  license: z.string().optional(),
  keywords: z.array(z.string()).optional(),
  extensions: z.unknown().optional(),
});

export const agentManifest = metadata.extend({
  $schema: z.literal(`${schemaBase}plugin.schema.json`),
  name: z
    .string()
    .max(64)
    .regex(/^(?!.*(?:--|\.\.))[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/),
  author: metadata.shape.author.unwrap().strict().optional(),
});

export const compatibleManifest = metadata.extend({
  skills: paths.optional(),
  commands: paths.optional(),
  rules: paths.optional(),
  hooks: sources.optional(),
  mcpServers: sources.optional(),
});
export type PluginManifest = z.infer<typeof compatibleManifest>;

export const openaiPluginInterfaceSchema = z.object({
  displayName: text.max(128).optional(),
  shortDescription: text.max(160).optional(),
  longDescription: text.max(2048).optional(),
  developerName: text.max(128).optional(),
  category: text.max(64).optional(),
  capabilities: z.array(text.max(64)).max(16).optional(),
  logo: text.max(256).optional(),
  logoDark: text.max(256).optional(),
  composerIcon: text.max(256).optional(),
  composerIconDark: text.max(256).optional(),
  brandColor: text.max(32).optional(),
  brandColorDark: text.max(32).optional(),
  defaultPrompt: z
    .union([text.max(512), z.array(text.max(512)).max(6)])
    .nullable()
    .optional(),
  websiteURL: z.url({ protocol: /^https?$/ }).optional(),
});
export type OpenAiPluginInterface = z.infer<typeof openaiPluginInterfaceSchema>;

export const openaiMcpAuthSchema = z.strictObject({
  type: z.literal("oauth"),
  client: z
    .strictObject({
      mode: z.enum(["dcr", "cimd", "static"]),
      clientId: text.max(256).optional(),
      clientMetadataUrl: z.url({ protocol: /^https$/ }).optional(),
    })
    .optional(),
  baseScopes: z.array(text.max(128)).max(32).optional(),
  defaultScopes: z.array(text.max(128)).max(32).optional(),
});
export type OpenAiMcpAuth = z.infer<typeof openaiMcpAuthSchema>;

/** Overseer-specific portable plugin metadata under the manifest's `extensions.overseer` key. */
const mcpAuthServerKey = z
  .string()
  .min(1)
  .max(128)
  .refine((key) => key === key.trim(), "Server name must not have surrounding whitespace.");

export const overseerMcpAuthMapSchema = z.record(mcpAuthServerKey, openaiMcpAuthSchema);
export type OverseerMcpAuthMap = z.infer<typeof overseerMcpAuthMapSchema>;

export const overseerPluginExtensionSchema = z.strictObject({
  sessionScope: portablePluginSessionScopeSchema.optional(),
  mcpAuth: overseerMcpAuthMapSchema.optional(),
});

export const skillMetadata = z.object({
  name: z
    .string()
    .max(64)
    .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/),
  description: text.max(1024),
  model: z.unknown().optional(),
  effort: z.unknown().optional(),
  thinking: z.unknown().optional(),
});

export const agentMcpConfig = z.strictObject({
  $schema: z.literal(`${schemaBase}mcp.schema.json`),
  mcpServers: configObject,
});
const strings = z.record(z.string(), z.string());
const stdio = z.object({
  command: text,
  args: z.array(z.string()).optional(),
  env: strings.optional(),
  cwd: z.string().optional(),
});
const remote = z.object({
  url: z.url({ protocol: /^https?$/ }),
  headers: strings.optional(),
  extensions: configObject.optional(),
});

function hasSafePathSegments(value: string) {
  return !value.includes("\\") && !value.includes("\0") && !value.split("/").includes("..");
}

const agentStdio = stdio
  .extend({
    type: z.literal("stdio"),
    command: text.refine(
      (value) => hasSafePathSegments(value) && (value.startsWith("./") || !value.includes("/")),
    ),
    cwd: z
      .string()
      .refine(
        (value) =>
          /^(?:\.\/|\$\{PLUGIN_(?:ROOT|DATA)\}(?:\/|$))/.test(value) && hasSafePathSegments(value),
      )
      .optional(),
    env: strings
      .refine((env) => !Object.hasOwn(env, "PLUGIN_ROOT") && !Object.hasOwn(env, "PLUGIN_DATA"))
      .optional(),
  })
  .strict();

const agentRemote = remote
  .extend({
    type: z.literal("streamable-http"),
    url: remote.shape.url.refine((value) => {
      const url = URL.parse(value);
      const authority = /^https?:\/\/([^/?#]*)/i.exec(value)?.[1];
      if (
        !url ||
        !authority ||
        authority.includes("@") ||
        url.username ||
        url.password ||
        value.includes("#")
      )
        return false;
      const { hostname } = url;
      return (
        url.protocol === "https:" ||
        hostname === "localhost" ||
        hostname === "[::1]" ||
        (isIP(hostname) === 4 && hostname.startsWith("127."))
      );
    }),
    headers: strings
      .refine((headers) => {
        const names = Object.keys(headers);
        if (new Set(names.map((name) => name.toLowerCase())).size !== names.length) return false;
        try {
          for (const [name, value] of Object.entries(headers)) {
            validateHeaderName(name);
            validateHeaderValue(name, value);
          }
          return true;
        } catch {
          return false;
        }
      })
      .optional(),
  })
  .strict();
const compatibleStdio = stdio.extend({
  type: z.literal("stdio").optional(),
  url: z.never().optional(),
});
const compatibleRemote = remote.extend({
  type: z.enum(["http", "streamable-http"]).optional(),
  command: z.never().optional(),
});

function parseRemoteAuth(extensions: Record<string, unknown> | undefined): {
  valid: boolean;
  auth?: OpenAiMcpAuth;
} {
  if (!extensions || !Object.hasOwn(extensions, "com.openai")) return { valid: true };
  const openai = configObject.safeParse(extensions["com.openai"]);
  if (!openai.success) return { valid: false };
  if (!Object.hasOwn(openai.data, "auth")) return { valid: true };
  const parsed = openaiMcpAuthSchema.safeParse(openai.data.auth);
  if (!parsed.success) return { valid: false };
  return { valid: true, auth: parsed.data };
}

export function parseMcpServer(value: unknown, agent: boolean) {
  const local = (agent ? agentStdio : compatibleStdio).safeParse(value).data;
  if (local) return { ...local, type: "stdio" as const };
  const http = (agent ? agentRemote : compatibleRemote).safeParse(value).data;
  if (!http) return;
  const { valid, auth } = parseRemoteAuth(http.extensions);
  if (!valid) return;
  return {
    type: "streamable-http" as const,
    url: http.url,
    ...(http.headers && { headers: http.headers }),
    ...(auth && { auth }),
  };
}

export const hookEvents = z.record(z.string(), z.array(z.unknown()));
