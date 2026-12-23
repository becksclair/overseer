import { existsSync } from "node:fs";
import { lstat, open, readdir, readFile, realpath, stat, type FileHandle } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { ContainedDirectory } from "./contained-directory.ts";
import { isPhoneCallSession, type SessionChannelContext } from "./session-channel.ts";
import { parseSkillModelEffort } from "./skill-model-effort.ts";
import {
  agentManifest,
  agentMcpConfig,
  compatibleManifest,
  configObject,
  hookEvents,
  manifestPaths,
  openaiPluginInterfaceSchema,
  overseerMcpAuthMapSchema,
  parseMcpServer,
  portablePluginSessionScopeSchema,
  skillMetadata,
  type OpenAiPluginInterface,
  type OverseerMcpAuthMap,
  type PluginFormat,
  type PluginManifest,
  type PortablePluginSessionScope,
} from "./portable-plugins-schema.ts";

type Diagnostic = { path: string; message: string };
type Report = (path: string, message: string, mcpServer?: string) => void;

function within(root: string, path: string): boolean {
  const local = relative(root, path);
  return local !== ".." && !local.startsWith(`..${sep}`) && !isAbsolute(local);
}

function missing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === "ENOENT";
}

function packageRelative(path: string) {
  return !isAbsolute(path) && !path.includes("\\") && !path.split("/").includes("..");
}

// Resolve only package-relative sources. A symlink can point to another file inside the package.
async function componentPath(
  root: string,
  path: string,
  kind: "file" | "directory" | "either",
  report: Report,
  required = false,
) {
  if (!packageRelative(path)) {
    report(root, "Ignored a component path that is not package-relative.");
    return;
  }
  const absolute = join(root, path);
  try {
    const target = await realpath(absolute);
    if (!within(root, target)) {
      report(absolute, "Ignored a path outside the plugin directory.");
      return;
    }
    const info = await stat(target);
    if (kind !== "directory" && info.isFile()) return { target, directory: false };
    if (kind !== "file" && info.isDirectory()) return { target, directory: true };
    report(absolute, `Expected a regular ${kind === "either" ? "file or directory" : kind}.`);
  } catch (error) {
    if (required || !missing(error)) report(absolute, "Could not read the component path.");
  }
}

async function json(
  path: string,
  report: Report,
  read = (file: string) => readFile(file, "utf8"),
): Promise<unknown> {
  try {
    return JSON.parse(await read(path));
  } catch {
    // Parser errors can contain config values. Report the source without echoing its contents.
    report(path, "Could not read valid JSON.");
  }
}

async function cursorPaths(root: string, source: string, report: Report) {
  const parts = source.split("/");
  const firstWildcard = parts.findIndex((part) => /[*?[{]/.test(part));
  if (firstWildcard < 0) return [source];
  if (!packageRelative(source)) {
    report(root, "Ignored a component path that is not package-relative.");
    return [];
  }

  const base = parts.slice(0, firstWildcard).join("/") || ".";
  const location = await componentPath(root, base, "directory", report, true);
  if (!location) return [];
  try {
    const rest = parts.slice(firstWildcard);
    const matcher = new Bun.Glob(rest.join("/"));
    // Enumerate inside the resolved base. Manifest globs only match the resulting paths.
    const scan = new Bun.Glob(rest.length === 1 ? "*" : "**/*");
    const paths = await Array.fromAsync(
      scan.scan({ cwd: location.target, onlyFiles: false, followSymlinks: false, dot: true }),
    );
    return paths
      .toSorted()
      .filter((path) => matcher.match(path))
      .map((path) => join(base, path));
  } catch {
    report(location.target, "Could not scan components.");
    return [];
  }
}

async function markdownPaths(
  root: string,
  declared: string | string[] | undefined,
  fallback: string,
  pattern: string,
  report: Report,
  format: PluginFormat,
) {
  const files = new Map<string, string>();
  const sources = [
    ...arrayOf(declared),
    ...(declared === undefined || format === "codex" ? [fallback] : []),
  ];
  const glob = new Bun.Glob(pattern);
  const isSkill = fallback === "skills";
  for (const declaration of sources) {
    const candidates =
      format === "cursor" ? await cursorPaths(root, declaration, report) : [declaration];
    for (const source of candidates) {
      const isDefault = source === fallback;
      const location = await componentPath(
        root,
        source,
        isDefault ? "directory" : "either",
        report,
        !isDefault,
      );
      if (!location) continue;
      if (!location.directory) {
        if (isSkill ? basename(source) === "SKILL.md" : glob.match(basename(source)))
          files.set(join(source), location.target);
        else report(location.target, "Ignored an unsupported component file.");
        continue;
      }
      try {
        const paths = await Array.fromAsync(glob.scan({ cwd: location.target }));
        if (!isDefault && isSkill) paths.push("SKILL.md");
        for (const path of paths.toSorted()) {
          const local = join(source, path);
          const file = await componentPath(root, local, "file", report, false);
          if (file) files.set(local, file.target);
        }
      } catch {
        report(location.target, "Could not scan components.");
      }
    }
  }
  return files;
}

function portableSkillPaths(
  root: string,
  manifest: PluginManifest,
  report: Report,
  format: PluginFormat,
) {
  return markdownPaths(root, manifest.skills, "skills", "*/SKILL.md", report, format);
}

function portableCommandPaths(
  root: string,
  manifest: PluginManifest,
  report: Report,
  format: PluginFormat,
) {
  return markdownPaths(
    root,
    manifest.commands,
    "commands",
    "**/*.{md,mdc,markdown,txt}",
    report,
    format,
  );
}

export async function portablePluginImportPaths(
  root: string,
  manifest: PluginManifest,
  report: Report,
  format: PluginFormat,
) {
  return {
    skills: [...(await portableSkillPaths(root, manifest, report, format)).keys()],
    commands: [...(await portableCommandPaths(root, manifest, report, format)).keys()],
  };
}

async function skills(
  root: string,
  manifest: PluginManifest,
  report: Report,
  format: PluginFormat,
) {
  const entries = [];
  for (const [path, file] of await portableSkillPaths(root, manifest, report, format)) {
    try {
      await using handle = await open(file);
      entries.push(await readPortableSkill(handle, path, (message) => report(file, message)));
    } catch {
      report(file, "Invalid SKILL.md frontmatter or skill name.");
    }
  }
  return entries;
}

export async function readPortableSkill(
  file: FileHandle,
  path: string,
  onWarning?: (message: string) => void,
) {
  const frontmatter = await skillFrontmatter(file);
  const data = skillMetadata.parse(frontmatter);
  if (data.name !== basename(dirname(path)))
    throw new Error("Skill name must match its directory.");
  const parsed = parseSkillModelEffort(frontmatter);
  for (const warning of parsed.warnings) onWarning?.(warning);
  return {
    name: data.name,
    description: data.description,
    path,
    ...(parsed.override && { executionOverride: parsed.override }),
  };
}

async function skillFrontmatter(file: FileHandle) {
  const lines: string[] = [];
  let started = false;
  for await (const line of file.readLines({ highWaterMark: 4096, autoClose: false })) {
    if (started) {
      if (/^---[ \t]*$/.test(line)) return Bun.YAML.parse(lines.join("\n"));
      lines.push(line);
    } else {
      if (!/^\uFEFF?---[ \t]*$/.test(line)) return;
      started = true;
    }
  }
}

function arrayOf<T>(value: T | T[] | undefined): T[] {
  return value === undefined ? [] : Array.isArray(value) ? value : [value];
}

async function* configSources(
  root: string,
  declared: PluginManifest["mcpServers"],
  defaults: string[],
  manifestPath: string,
  report: Report,
  supplement: boolean,
) {
  const sources = [...arrayOf(declared)];
  if (declared === undefined || supplement) {
    for (const path of defaults) {
      // A present primary config owns the slot even when malformed.
      if (!(await hasEntry(join(root, path), report))) continue;
      sources.push(path);
      break;
    }
  }
  const files = new Set<string>();
  for (const source of sources) {
    if (typeof source !== "string") {
      yield { path: manifestPath, value: source };
      continue;
    }
    const file = await componentPath(root, source, "file", report, true);
    if (!file || files.has(file.target)) continue;
    files.add(file.target);
    const value = await json(file.target, report);
    if (value !== undefined) yield { path: file.target, value };
  }
}

/** The MCP servers a package declares. Reports each one it skips by name. */
export async function portableMcpServers(
  root: string,
  format: PluginFormat,
  manifest: PluginManifest,
  manifestPath: string,
  report: Report,
  mcpAuth?: OverseerMcpAuthMap,
) {
  const agent = format === "agent";
  const entries = new Map<string, NonNullable<ReturnType<typeof parseMcpServer>>>();
  for await (const config of configSources(
    root,
    manifest.mcpServers,
    agent ? ["mcp.json"] : ["mcp.json", ".mcp.json"],
    manifestPath,
    report,
    format === "codex",
  )) {
    const data = mcpServerEntries(config.value, agent);
    if (!data) {
      report(config.path, "Invalid MCP configuration.");
      continue;
    }
    for (const name of Object.keys(data).toSorted()) {
      const parsed = parseMcpServer(data[name], agent);
      if (!parsed || !name.trim())
        report(config.path, `Ignored invalid or unsupported MCP server "${name}".`, name);
      else if (entries.has(name))
        report(config.path, `Ignored duplicate MCP server "${name}".`, name);
      else if (
        parsed.type === "streamable-http" &&
        !parsed.auth &&
        mcpAuth &&
        Object.hasOwn(mcpAuth, name)
      ) {
        const fallbackAuth = mcpAuth[name];
        entries.set(name, fallbackAuth ? { ...parsed, auth: fallbackAuth } : parsed);
      } else entries.set(name, parsed);
    }
  }
  return Array.from(entries, ([name, declaration]) => ({ name, declaration }));
}

function mcpServerEntries(value: unknown, agent: boolean) {
  if (agent) return agentMcpConfig.safeParse(value).data?.mcpServers;
  const object = configObject.safeParse(value).data;
  return (
    object &&
    (Object.hasOwn(object, "mcpServers") ? configObject.safeParse(object.mcpServers).data : object)
  );
}

async function hooks(
  root: string,
  manifest: PluginManifest,
  manifestPath: string,
  report: Report,
  supplement: boolean,
) {
  const entries = new Set<string>();
  for await (const config of configSources(
    root,
    manifest.hooks,
    ["hooks/hooks.json", "hooks.json"],
    manifestPath,
    report,
    supplement,
  )) {
    const object = configObject.safeParse(config.value);
    const events = object.success && hookEvents.safeParse(object.data.hooks ?? object.data);
    if (events && events.success) {
      for (const event of Object.keys(events.data)) entries.add(event);
    } else {
      report(config.path, "Invalid hook catalog.");
    }
  }
  return [...entries].toSorted();
}

async function hasEntry(path: string, report: Report): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    if (missing(error) || (error as NodeJS.ErrnoException).code === "ENOTDIR") return false;
    report(path, "Could not inspect the path.");
    return true;
  }
}

const formats = Object.keys(manifestPaths) as PluginFormat[];

export async function readPortablePluginManifest(
  root: string,
  report: Report,
  read?: (path: string) => Promise<string>,
) {
  for (const format of formats) {
    const path = manifestPaths[format];
    if (!(await hasEntry(join(root, path), report))) continue;
    const location = await componentPath(root, path, "file", report, true);
    if (!location) return;
    const file = location.target;
    const raw = await json(read ? join(root, path) : file, report, read);
    if (raw === undefined) return;
    const schema = format === "agent" ? agentManifest : compatibleManifest;
    const result = schema.safeParse(raw);
    if (!result.success) {
      const fields = result.error.issues.map((issue) => issue.path.join(".") || "manifest");
      report(file, `Invalid ${format} manifest fields: ${[...new Set(fields)].join(", ")}.`);
      return;
    }

    const manifest: PluginManifest = result.data;
    const extras = Object.keys(raw as object).filter((key) => !Object.hasOwn(schema.shape, key));
    for (const key of extras.toSorted())
      report(file, `Ignored unsupported manifest field "${key}".`);
    let uiInterface: OpenAiPluginInterface | undefined;
    let sessionScope: PortablePluginSessionScope | undefined;
    let mcpAuth: OverseerMcpAuthMap | undefined;
    const extensions = configObject.safeParse(manifest.extensions);
    if (extensions.success) {
      for (const name of Object.keys(extensions.data).toSorted()) {
        if (name === "com.openai") {
          const openai = configObject.safeParse(extensions.data[name]);
          if (openai.success && Object.hasOwn(openai.data, "interface")) {
            const parsedInterface = openaiPluginInterfaceSchema.safeParse(openai.data.interface);
            if (parsedInterface.success) uiInterface = parsedInterface.data;
            else report(file, 'Ignored invalid "com.openai.interface" extension.');
            for (const extra of Object.keys(openai.data)
              .filter((k) => k !== "interface")
              .toSorted()) {
              report(file, `Ignored client extension "com.openai.${extra}".`);
            }
          } else {
            report(file, `Ignored client extension "${name}".`);
          }
          continue;
        }
        if (name === "overseer") {
          const overseer = configObject.safeParse(extensions.data[name]);
          if (!overseer.success) {
            report(file, 'Ignored invalid "overseer" extension.');
            continue;
          }
          if (Object.hasOwn(overseer.data, "sessionScope")) {
            const parsed = portablePluginSessionScopeSchema.safeParse(overseer.data.sessionScope);
            if (!parsed.success) {
              // Fail closed: a malformed scope must never widen a phone-call-only plugin to all sessions.
              report(file, 'Ignored plugin with invalid "overseer.sessionScope" extension.');
              return;
            }
            sessionScope = parsed.data;
          }
          if (Object.hasOwn(overseer.data, "mcpAuth")) {
            const parsedAuth = overseerMcpAuthMapSchema.safeParse(overseer.data.mcpAuth);
            if (parsedAuth.success) mcpAuth = parsedAuth.data;
            else report(file, 'Ignored invalid "overseer.mcpAuth" extension.');
          }
          for (const extra of Object.keys(overseer.data)
            .filter((key) => key !== "sessionScope" && key !== "mcpAuth")
            .toSorted()) {
            report(file, `Ignored client extension "overseer.${extra}".`);
          }
          continue;
        }
        report(file, `Ignored client extension "${name}".`);
      }
    } else if (manifest.extensions !== undefined) {
      report(file, 'Ignored invalid "extensions" field.');
    }
    if (await hasEntry(join(root, ".app.json"), report))
      report(join(root, ".app.json"), "Ignored vendor app configuration.");
    return { format, manifest, file, uiInterface, sessionScope, mcpAuth };
  }
}

async function listComponents(
  root: string,
  format: PluginFormat,
  manifest: PluginManifest,
  file: string,
  report: Report,
  mcpAuth?: OverseerMcpAuthMap,
) {
  const supplement = format === "codex";
  return {
    skills: await skills(root, manifest, report, format),
    commands: [...(await portableCommandPaths(root, manifest, report, format)).keys()],
    rules: [
      ...(
        await markdownPaths(root, manifest.rules, "rules", "**/*.{md,mdc,markdown}", report, format)
      ).keys(),
    ],
    hooks: await hooks(root, manifest, file, report, supplement),
    mcpServers: await portableMcpServers(root, format, manifest, file, report, mcpAuth),
  };
}

/** Plugin roots shipped inside the app bundle (dev source tree or packaged Resources). */
export function bundledPortablePluginRoots(): string[] {
  const executableDirectory = dirname(process.execPath);
  const packaged = join(executableDirectory, "../Resources/overseerd/plugins");
  if (existsSync(packaged)) return [packaged];
  const flatPackaged = join(executableDirectory, "plugins");
  if (existsSync(flatPackaged)) return [flatPackaged];
  return [resolve(import.meta.dir, "../plugins")];
}

/** Default discovery roots: user plugin directories followed by bundled plugins. */
export function defaultPortablePluginRoots(): string[] {
  return [
    join(homedir(), ".agents", "plugins"),
    join(homedir(), ".overseer", "plugins"),
    ...bundledPortablePluginRoots(),
  ];
}

export type DiscoverPortablePluginOptions = SessionChannelContext & {
  /** Explicit session context; supplying it filters phone-call-only plugins for normal sessions. */
  session?: SessionChannelContext;
  /** Include phone-call-only plugins regardless of session (raw/admin catalog use). */
  includePhoneCallOnly?: boolean;
};

function includePhoneCallOnlyPlugins(options: DiscoverPortablePluginOptions | undefined): boolean {
  if (!options) return true;
  if (options.includePhoneCallOnly === true) return true;
  const hasSessionContext =
    options.session !== undefined ||
    options.isPhoneCallSession !== undefined ||
    options.sessionChannel !== undefined;
  if (!hasSessionContext) return true;
  return isPhoneCallSession(options.session ?? options);
}

export function portablePluginAvailableInSession(
  plugin: { sessionScope?: PortablePluginSessionScope },
  session?: SessionChannelContext,
): boolean {
  return plugin.sessionScope !== "phone-call-only" || isPhoneCallSession(session);
}

/** Filter a plugin catalog down to packages allowed in the given session context. */
export function filterPortablePluginsForSession<
  T extends { sessionScope?: PortablePluginSessionScope },
>(plugins: readonly T[], session?: SessionChannelContext): T[] {
  return plugins.filter((plugin) => portablePluginAvailableInSession(plugin, session));
}

async function discoverPackages(
  configuredRoots?: readonly string[],
  options?: DiscoverPortablePluginOptions,
) {
  const roots = (configuredRoots ?? defaultPortablePluginRoots()).map((root) => resolve(root));
  const bundledRoots = await Promise.all(
    bundledPortablePluginRoots().map((root) => realpath(resolve(root)).catch(() => resolve(root))),
  );
  const includePhoneCallOnly = includePhoneCallOnlyPlugins(options);
  const diagnostics: Diagnostic[] = [];
  const report: Report = (path, message) => diagnostics.push({ path, message });
  const plugins = [];
  const directories = new Set<string>();
  const names = new Map<string, string>();

  for (const root of roots) {
    let directory: string;
    let children: string[];
    try {
      directory = await realpath(root);
      children = await Array.fromAsync(
        new Bun.Glob("*").scan({ cwd: directory, onlyFiles: false }),
      );
    } catch (error) {
      if (configuredRoots || !missing(error))
        report(root, "Could not scan the configured plugin root.");
      continue;
    }
    for (const entry of ["", ...children.toSorted()]) {
      const pluginRoot = entry ? join(directory, entry) : directory;
      if (directories.has(pluginRoot)) continue;
      try {
        // Only explicitly configured roots may point at a directory through a symlink.
        if (entry && !(await lstat(pluginRoot)).isDirectory()) continue;
      } catch {
        report(pluginRoot, "Could not inspect the plugin directory.");
        continue;
      }
      directories.add(pluginRoot);
      const selected = await readPortablePluginManifest(pluginRoot, report);
      if (!selected) continue;
      const { format, manifest, file, uiInterface, sessionScope, mcpAuth } = selected;
      if (sessionScope === "phone-call-only" && !includePhoneCallOnly) continue;
      const { name, version, description } = manifest;
      const first = names.get(name);
      if (first) {
        report(file, `Ignored duplicate plugin "${name}". First found at ${first}.`);
        continue;
      }
      names.set(name, file);
      const components = await listComponents(pluginRoot, format, manifest, file, report, mcpAuth);
      const bundled = bundledRoots.some(
        (bundledRoot) =>
          pluginRoot === bundledRoot ||
          (relative(bundledRoot, pluginRoot) !== ".." &&
            !relative(bundledRoot, pluginRoot).startsWith(`..${sep}`) &&
            !isAbsolute(relative(bundledRoot, pluginRoot))),
      );
      plugins.push({
        name,
        version,
        description,
        ...(uiInterface && { interface: uiInterface }),
        ...(sessionScope && { sessionScope }),
        ...(bundled && { bundled: true as const }),
        format,
        root: pluginRoot,
        manifest: relative(pluginRoot, file),
        components,
      });
    }
  }
  return { roots, plugins, diagnostics };
}

export type PortablePluginManifest = NonNullable<
  Awaited<ReturnType<typeof readPortablePluginManifest>>
>;

export type DiscoveredPortablePluginPackage = Awaited<
  ReturnType<typeof discoverPackages>
>["plugins"][number];

/** Rich in-process plugin catalog including skill descriptions, UI interface, and full MCP declarations. */
export async function discoverPortablePluginPackages(
  configuredRoots?: readonly string[],
  options?: DiscoverPortablePluginOptions,
) {
  return discoverPackages(configuredRoots, options);
}

export async function discoverPortablePlugins(
  configuredRoots?: readonly string[],
  options?: DiscoverPortablePluginOptions,
) {
  const { roots, plugins, diagnostics } = await discoverPackages(configuredRoots, options);
  return {
    roots,
    plugins: plugins.map(({ components, interface: _uiInterface, ...plugin }) =>
      Object.assign(plugin, {
        components: {
          ...components,
          skills: components.skills.map(({ name, path, executionOverride }) => ({
            name,
            path,
            ...(executionOverride && { executionOverride }),
          })),
          mcpServers: components.mcpServers.map(({ name, declaration }) => ({
            name,
            transport: declaration.type,
          })),
        },
      }),
    ),
    diagnostics,
  };
}

const MAX_PLUGIN_SKILL_BYTES = 64 * 1024;
const FRONTMATTER_BLOCK = /^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/;

async function readBoundedUtf8(handle: FileHandle, maxBytes: number): Promise<string> {
  const stats = await handle.stat();
  if (!stats.isFile() || stats.size > maxBytes)
    throw new Error("Plugin document exceeds size limit.");
  const bytes = Buffer.alloc(stats.size);
  for (let offset = 0; offset < bytes.length;) {
    const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset);
    if (bytesRead === 0) break;
    offset += bytesRead;
  }
  return new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes);
}

/** Read a discovered plugin skill's markdown body and list any contained `references/` files. */
export async function readPortablePluginSkillContent(
  pluginRoot: string,
  skillPath: string,
  onWarning?: (message: string) => void,
) {
  if (!packageRelative(skillPath) || basename(skillPath) !== "SKILL.md")
    throw new Error("Invalid plugin skill path.");
  const root = await realpath(pluginRoot);
  using directory = new ContainedDirectory(root);
  await using handle = await directory.openFile(skillPath);
  const raw = await readBoundedUtf8(handle, MAX_PLUGIN_SKILL_BYTES);
  const match = raw.match(FRONTMATTER_BLOCK);
  if (!match) throw new Error("Skill is missing YAML frontmatter.");
  const frontmatter = Bun.YAML.parse(match[1]!);
  const meta = skillMetadata.parse(frontmatter);
  if (meta.name !== basename(dirname(skillPath)))
    throw new Error("Skill name does not match its directory.");
  const parsedOverride = parseSkillModelEffort(frontmatter);
  for (const warning of parsedOverride.warnings) onWarning?.(warning);
  const body = raw
    .slice(match[0].length)
    .replace(/<!--[\s\S]*?-->/g, "")
    .trim();

  const references: string[] = [];
  const refsRelDir = join(dirname(skillPath), "references");
  const refsAbsDir = join(root, refsRelDir);
  try {
    const refsReal = await realpath(refsAbsDir);
    if (within(root, refsReal) && (await stat(refsReal)).isDirectory()) {
      for (const entry of (await readdir(refsReal, { withFileTypes: true })).toSorted((a, b) =>
        a.name.localeCompare(b.name, "en"),
      )) {
        if (!entry.isFile() || entry.name.startsWith(".")) continue;
        references.push(join("references", entry.name));
      }
    }
  } catch {
    // No references directory; fine.
  }

  return {
    name: meta.name,
    description: meta.description,
    body,
    references,
    ...(parsedOverride.override && { executionOverride: parsedOverride.override }),
  };
}

/** Read one contained file under a plugin skill's `references/` directory. */
export async function readPortablePluginReferenceContent(
  pluginRoot: string,
  skillPath: string,
  referenceRelPath: string,
) {
  if (
    !packageRelative(skillPath) ||
    basename(skillPath) !== "SKILL.md" ||
    !packageRelative(referenceRelPath)
  )
    throw new Error("Invalid plugin reference path.");
  const normalized = referenceRelPath.replace(/^\.\//, "");
  if (!normalized.startsWith("references/") || normalized.split("/").some((p) => p.startsWith(".")))
    throw new Error("Reference path must stay inside the skill's references/ directory.");
  const targetRel = join(dirname(skillPath), normalized);
  const root = await realpath(pluginRoot);
  using directory = new ContainedDirectory(root);
  await using handle = await directory.openFile(targetRel);
  return await readBoundedUtf8(handle, MAX_PLUGIN_SKILL_BYTES);
}

export async function findPortableMcpServer(
  plugin: string,
  server: string,
  roots?: readonly string[],
) {
  const { plugins } = await discoverPackages(roots);
  const pkg = plugins.find(({ name }) => name === plugin);
  const entry = pkg?.components.mcpServers.find(({ name }) => name === server);
  if (pkg && entry) return { root: pkg.root, format: pkg.format, declaration: entry.declaration };
}
