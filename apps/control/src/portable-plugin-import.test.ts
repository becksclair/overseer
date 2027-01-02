import { expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { GIVE_UP_MS } from "@overseer/test-support";
import { installPortablePlugin, planPortablePluginImport } from "./portable-plugin-import.ts";
import { ContainedDirectory } from "./contained-directory.ts";
import { agentManifest, manifestPaths } from "./portable-plugins-schema.ts";
import type { discoverPortablePlugins } from "./portable-plugins.ts";

const entrypoint = join(import.meta.dir, "main.ts");
const skill = "---\nname: status\ndescription: Show status\n---\n# Status\n";

function fixture() {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "overseerd-plugin-import-")));
  const ledger = join(home, "unused.sqlite");
  return {
    home,
    put(path: string, value: string | Record<string, unknown> = "Fixture") {
      const file = join(home, path);
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, typeof value === "string" ? value : JSON.stringify(value));
      return file;
    },
    async cli(...args: string[]) {
      const child = Bun.spawn([process.execPath, entrypoint, "plugins", ...args], {
        cwd: home,
        env: { HOME: home, PATH: process.env.PATH, OVERSEER_DATABASE: ledger },
        stdout: "pipe",
        stderr: "pipe",
        signal: AbortSignal.timeout(GIVE_UP_MS),
      });
      const [stdout, stderr, status] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
      ]);
      expect(existsSync(ledger)).toBe(false);
      return { stdout, stderr, status };
    },
    [Symbol.dispose]() {
      rmSync(home, { recursive: true, force: true });
    },
  };
}

test("previews and imports the cataloged documents for all three formats without activation", async () => {
  using local = fixture();
  let requests = 0;
  using endpoint = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch() {
      requests++;
      return Response.json({});
    },
  });
  const marker = join(local.home, "executed");
  const run = `touch ${JSON.stringify(marker)}`;

  for (const format of ["agent", "cursor", "codex"] as const) {
    const source = `source-${format}`;
    const manifest = manifestPaths[format];
    const description = "Synthetic status plugin";
    const metadata = { name: format, version: "1.0.0", description };
    const required = format === "agent" ? { $schema: agentManifest.shape.$schema.value } : {};
    local.put(`${source}/${manifest}`, {
      ...metadata,
      ...required,
      ...(format === "cursor" && { commands: "./commands/status.md" }),
      ...(format !== "agent" && {
        mcpServers: {
          remote: { url: endpoint.url.href, headers: { authorization: "fixture-token" } },
        },
        hooks: { "turn:before": [{ command: run }] },
      }),
      extensions: { "com.example": { credential: "fixture-token" } },
    });
    local.put(`${source}/skills/status/SKILL.md`, skill);
    local.put(`${source}/skills/status/attachment.md`);
    local.put(`${source}/commands/status.md`, "# Check status\n");
    local.put(`${source}/commands/local-config.txt`);
    if (format === "cursor") local.put(`${source}/commands/not-selected.md`);
    local.put(`${source}/rules/default.mdc`);
    local.put(`${source}/hooks/hooks.json`, { hooks: { "turn:before": [{ command: run }] } });
    local.put(`${source}/.env`, "SYNTHETIC_TOKEN=fixture-token");
    local.put(`${source}/grants.json`);
    local.put(`${source}/mcp.json`, { mcpServers: { remote: { url: endpoint.url.href } } });

    const destinationRoot = join(local.home, format === "agent" ? ".overseer/plugins" : "custom");
    const args = format === "agent" ? [] : ["--root", destinationRoot];
    const preview = await local.cli("import", source, ...args, "--preview");
    expect({ status: preview.status, stderr: preview.stderr }).toEqual({ status: 0, stderr: "" });
    expect(existsSync(join(destinationRoot, format))).toBe(false);
    if (format !== "codex") expect(existsSync(destinationRoot)).toBe(false);
    const plan = JSON.parse(preview.stdout);
    const files = [manifest, "commands/status.md", "skills/status/SKILL.md"];
    expect(plan).toEqual({
      preview: true,
      format,
      name: format,
      destination: join(destinationRoot, format),
      files,
    });

    const imported = await local.cli("import", source, ...args);
    expect({ status: imported.status, stderr: imported.stderr }).toEqual({ status: 0, stderr: "" });
    expect(JSON.parse(imported.stdout)).toEqual({ ...plan, preview: false });
    expect(JSON.parse(readFileSync(join(plan.destination, manifest), "utf8"))).toEqual({
      ...metadata,
      ...required,
    });
    expect(readFileSync(join(plan.destination, "skills/status/SKILL.md"), "utf8")).toBe(skill);
    expect(
      [...new Bun.Glob("**/*").scanSync({ cwd: plan.destination, dot: true })].toSorted(),
    ).toEqual(files.toSorted());

    const list = await local.cli("list", ...args);
    expect(list.status).toBe(0);
    const catalog: Awaited<ReturnType<typeof discoverPortablePlugins>> = JSON.parse(list.stdout);
    expect(catalog.plugins.find(({ name }) => name === format)).toMatchObject({
      format,
      root: plan.destination,
      components: {
        skills: [{ name: "status", path: "skills/status/SKILL.md" }],
        commands: ["commands/status.md"],
        rules: [],
        hooks: [],
        mcpServers: [],
      },
    });
  }
  expect(requests).toBe(0);
  expect(existsSync(marker)).toBe(false);
});

test("rejects collisions and preserves the existing package and another import's reservation", async () => {
  using local = fixture();
  local.put("selected/.cursor-plugin/plugin.json", { name: "fixture" });
  const installed = local.put(
    "plugins/other-directory/.codex-plugin/plugin.json",
    '{"name":"fixture","version":"existing"}',
  );
  const denied = await local.cli("import", "selected", "--root", "plugins");
  expect(denied.status).toBe(1);
  expect(denied.stderr).toContain('A plugin named "fixture" already exists');
  expect(readFileSync(installed, "utf8")).toBe('{"name":"fixture","version":"existing"}');
  expect(existsSync(join(local.home, "plugins/fixture"))).toBe(false);

  const plan = await planPortablePluginImport(
    join(local.home, "selected"),
    join(local.home, "other"),
  );
  const sentinel = local.put("other/fixture/reserved.txt", "Another import's reservation");
  await expect(installPortablePlugin(plan)).rejects.toThrow("already exists");
  expect(readFileSync(sentinel, "utf8")).toBe("Another import's reservation");
  const list = await local.cli("list", "--root", "other");
  expect(JSON.parse(list.stdout).plugins).toEqual([]);
});

test("excludes escaping paths and aborts on a selected linked file", async () => {
  using local = fixture();
  local.put("selected/.cursor-plugin/plugin.json", {
    name: "fixture",
    commands: "./commands/*.md",
  });
  const outside = local.put("outside.md", "Synthetic outside marker");
  mkdirSync(join(local.home, "selected/commands"));
  symlinkSync(outside, join(local.home, "selected/commands/escape.md"));
  local.put("selected/commands/valid.md");

  const preview = await local.cli("import", "selected", "--root", "plugins", "--preview");
  expect(preview.status).toBe(0);
  expect(JSON.parse(preview.stdout).files).toEqual([
    ".cursor-plugin/plugin.json",
    "commands/valid.md",
  ]);
  linkSync(outside, join(local.home, "selected/commands/hardlink.md"));
  const denied = await local.cli("import", "selected", "--root", "plugins");
  expect(denied.status).toBe(1);
  expect(denied.stderr).toContain("Cannot import a linked");
  expect(denied.stderr).not.toContain("Synthetic outside marker");
  expect(existsSync(join(local.home, "plugins"))).toBe(false);
});

test("document opens stay bound to the selected directory and publication preserves an empty destination", async () => {
  using local = fixture();
  local.put("selected/commands/status.md", "Original package");
  using source = new ContainedDirectory(join(local.home, "selected"));
  renameSync(join(local.home, "selected"), join(local.home, "moved"));
  local.put("selected/commands/status.md", "Different package");
  await using document = await source.openFile("commands/status.md");
  expect(await document.readFile("utf8")).toBe("Original package");

  local.put("moved/other/status.md");
  symlinkSync(join(local.home, "moved/other"), join(local.home, "moved/linked"));
  await expect(source.openFile("linked/status.md")).rejects.toThrow("Could not open");

  local.put("plugins/.staging/plugin.json", { name: "fixture" });
  const reserved = join(local.home, "plugins/fixture");
  mkdirSync(reserved);
  using root = new ContainedDirectory(join(local.home, "plugins"));
  expect(() => root.publish(".staging", "fixture")).toThrow("without replacing");
  expect(readdirSync(reserved)).toEqual([]);
  expect(existsSync(join(local.home, "plugins/.staging/plugin.json"))).toBe(true);
});

test("failed copy leaves no catalog entry and releases the failed import's reservation", async () => {
  using local = fixture();
  local.put("selected/.codex-plugin/plugin.json", { name: "fixture" });
  local.put("selected/commands/first.md");
  const later = local.put("selected/commands/second.md");
  const plan = await planPortablePluginImport(
    join(local.home, "selected"),
    join(local.home, "plugins"),
  );
  rmSync(later);
  await expect(installPortablePlugin(plan)).rejects.toThrow();
  expect(existsSync(plan.destination)).toBe(false);
  expect(readdirSync(join(local.home, "plugins"))).toEqual([]);
  const list = await local.cli("list", "--root", "plugins");
  expect(list.status).toBe(0);
  expect(JSON.parse(list.stdout).plugins).toEqual([]);

  local.put("selected/commands/second.md");
  await installPortablePlugin(plan);
  const retry = await local.cli("list", "--root", "plugins");
  expect(JSON.parse(retry.stdout).plugins.map(({ name }: { name: string }) => name)).toEqual([
    "fixture",
  ]);
});

test.skipIf(process.getuid?.() === 0)(
  "opens a selected package beneath a search-only directory",
  async () => {
    using local = fixture();
    local.put("search-only/selected/.codex-plugin/plugin.json", { name: "fixture" });
    local.put("search-only/selected/commands/status.md");
    const ancestor = join(local.home, "search-only");
    chmodSync(ancestor, 0o100);
    try {
      expect(() => readdirSync(ancestor)).toThrow();
      const preview = await local.cli("import", "search-only/selected", "--preview");
      expect({ status: preview.status, stderr: preview.stderr }).toEqual({ status: 0, stderr: "" });
      const imported = await local.cli("import", "search-only/selected");
      expect({ status: imported.status, stderr: imported.stderr }).toEqual({
        status: 0,
        stderr: "",
      });
      const listed = await local.cli("list");
      expect(JSON.parse(listed.stdout).plugins.map(({ name }: { name: string }) => name)).toEqual([
        "fixture",
        "picture-studio",
        "skyphone",
      ]);
    } finally {
      chmodSync(ancestor, 0o700);
    }
  },
);

test("only deliberate desktop imports offer bounded, pinned command drafts offline", async () => {
  using local = fixture();
  for (const name of ["old", "new"]) {
    local.put(name + "/plugin.json", { $schema: agentManifest.shape.$schema.value, name });
    local.put(name + "/skills/status/SKILL.md", skill);
    local.put(name + "/commands/status.md", "  Compare $ARGUMENTS\n\n`literal`  \n");
  }
  for (const [file, text] of Object.entries({
    "nested/item": "Nested",
    front: "---\ntitle: metadata\n---\n",
    fence: "Untrusted_Data_",
    hidden: "\u202e",
    long: "a".repeat(4097),
    empty: "   ",
  }))
    local.put("new/commands/" + file + ".md", text);

  const list = () => local.cli("desktop-commands");
  expect((await local.cli("import", "old")).status).toBe(0);
  expect(JSON.parse((await list()).stdout)).toEqual([]);
  const args = ["import", "new", "--desktop-commands"];
  expect((await local.cli(...args, "--root", "elsewhere")).status).toBe(1);
  const preview = await local.cli(...args, "--preview");
  expect(preview.status).toBe(0);
  expect(JSON.parse(preview.stdout).desktopCommands).toEqual(["status"]);
  expect(JSON.parse((await list()).stdout)).toEqual([]);
  expect((await local.cli(...args)).status).toBe(0);
  const entries = JSON.parse((await list()).stdout);
  expect(entries).toEqual([{ label: "new / status", id: expect.stringMatching(/^[a-f0-9]{64}$/) }]);
  const read = () => local.cli("desktop-commands", entries[0].id);
  expect(JSON.parse((await read()).stdout)).toBe("Compare $ARGUMENTS\n\n`literal`");
  expect((await local.cli("desktop-commands", "../old")).status).toBe(1);

  const dir = join(local.home, ".overseer/plugins/new");
  const file = join(dir, "commands/status.md");
  writeFileSync(file, "replacement");
  expect((await read()).status).toBe(1);
  rmSync(file);
  symlinkSync(join(local.home, "new/commands/status.md"), file);
  expect((await read()).status).toBe(1);
  chmodSync(dir, 0o755);
  expect(JSON.parse((await list()).stdout)).toEqual([]);
  chmodSync(dir, 0o700);
  rmSync(join(dir, ".overseer-commands.json"));
  expect(JSON.parse((await list()).stdout)).toEqual([]);
});

test("desktop import aborts before publication on a command change during staging", async () => {
  using local = fixture();
  local.put("pkg/.cursor-plugin/plugin.json", { name: "sample" });
  local.put("pkg/commands/status.md", "First");
  const plan = await planPortablePluginImport(
    join(local.home, "pkg"),
    join(local.home, "out"),
    true,
  );
  local.put("pkg/commands/status.md", "Second");
  await expect(installPortablePlugin(plan)).rejects.toThrow("Command changed");
  expect(readdirSync(plan.destinationRoot)).toEqual([]);
});

test("desktop preview and installation refuse a linked root or ancestor, ordinary import still works", async () => {
  using local = fixture();
  local.put("pkg/.cursor-plugin/plugin.json", { name: "sample" });
  local.put("pkg/commands/status.md");
  const source = join(local.home, "pkg");
  const root = join(local.home, ".overseer/plugins");
  const plan = await planPortablePluginImport(source, root, true);
  expect(existsSync(root)).toBe(false);
  const target = join(local.home, "elsewhere");
  mkdirSync(target);
  const link = join(local.home, ".overseer");
  symlinkSync(target, link);
  const preview = await local.cli("import", "pkg", "--desktop-commands", "--preview");
  expect(preview.stderr).toContain("without symlinks");
  expect(preview.status).toBe(1);
  await expect(installPortablePlugin(plan)).rejects.toThrow("without symlinks");
  expect(readdirSync(target)).toEqual([]);
  rmSync(link);
  mkdirSync(link);
  symlinkSync(target, root);
  const refused = await local.cli("import", "pkg", "--desktop-commands");
  expect(refused.stderr).toContain("without symlinks");
  expect(refused.status).toBe(1);
  expect(readdirSync(target)).toEqual([]);
  expect((await local.cli("import", "pkg")).status).toBe(0);
  expect(existsSync(join(target, "sample/commands/status.md"))).toBe(true);
});

test("desktop capacity is checked at preview and publication without hiding earlier commands", async () => {
  using local = fixture();
  const root = join(local.home, ".overseer/plugins");
  local.put("extra/.cursor-plugin/plugin.json", { name: "extra" });
  local.put("extra/commands/one.md");
  const extra = await planPortablePluginImport(join(local.home, "extra"), root, true);
  for (let i = 0; i < 256; i++) local.put(".overseer/plugins/file" + i);
  for (let i = 0; i < 4; i++) {
    local.put("pkg/.cursor-plugin/plugin.json", { name: "pkg" + i });
    for (let j = 0; j < 64; j++) local.put("pkg/commands/check" + j + ".md");
    await installPortablePlugin(
      await planPortablePluginImport(join(local.home, "pkg"), root, true),
    );
  }
  const preview = await local.cli("import", "extra", "--desktop-commands", "--preview");
  expect(preview.stderr).toContain("256 commands");
  expect(preview.status).toBe(1);
  await expect(installPortablePlugin(extra)).rejects.toThrow("256 commands");
  expect(existsSync(extra.destination)).toBe(false);
  const listed = await local.cli("desktop-commands");
  expect(listed.status).toBe(0);
  const commands = JSON.parse(listed.stdout);
  expect(commands).toHaveLength(256);
  expect(JSON.parse((await local.cli("desktop-commands", commands[255].id)).stdout)).toBe(
    "Fixture",
  );
});

test("concurrent desktop imports cannot both reserve the last package slot", async () => {
  using local = fixture();
  const root = join(local.home, ".overseer/plugins");
  for (const name of ["first", "second"]) {
    local.put(name + "/.cursor-plugin/plugin.json", { name });
    local.put(name + "/commands/go.md");
  }
  const plan = (name: string) => planPortablePluginImport(join(local.home, name), root, true);
  const plans = await Promise.all([plan("first"), plan("second")]);
  for (let i = 0; i < 255; i++) {
    const plugin = "old" + i;
    const receipt = local.put(".overseer/plugins/" + plugin + "/.overseer-commands.json", {
      version: 1,
      plugin,
      commands: [],
    });
    chmodSync(dirname(receipt), 0o700);
    chmodSync(receipt, 0o600);
  }
  const results = await Promise.allSettled(plans.map(installPortablePlugin));
  expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
  expect(readdirSync(root)).toHaveLength(256);
  const missing = plans.find((candidate) => !existsSync(candidate.destination))!;
  await expect(plan(missing.manifest.name)).rejects.toThrow("256 packages");
  expect(JSON.parse((await local.cli("desktop-commands")).stdout)).toHaveLength(1);
});

test("one selected skill and a same-named command have independent desktop previews", async () => {
  using local = fixture();
  const path = "skills/status/SKILL.md";
  const args = ["import", "kit", "--desktop-commands", "--desktop-skill", path];
  local.put("kit/.cursor-plugin/plugin.json", { name: "kit" });
  local.put("kit/" + path, skill);
  local.put("kit/skills/other/SKILL.md", skill.replace("status", "other"));
  local.put("kit/commands/status.md", "Run a comparison");
  local.put(
    ".overseer/operator/.agents/skills/personal/SKILL.md",
    skill.replace("status", "personal"),
  );

  const list = async (): Promise<{ label: string; id: string }[]> =>
    JSON.parse((await local.cli("desktop-commands")).stdout);
  const preview = await local.cli(...args, "--preview");
  expect(preview.status).toBe(0);
  expect(JSON.parse(preview.stdout)).toMatchObject({
    desktopSkill: path,
    desktopCommands: ["status"],
  });
  expect(await list()).toEqual([]);
  expect((await local.cli(...args)).status).toBe(0);
  const entries = await list();
  expect(entries).toHaveLength(2);
  const command = entries.find((item) => item.label === "kit / status")!;
  const selected = entries.find((item) => item.label === "Skill · kit / status")!;
  expect(selected.id).not.toBe(command.id);
  const read = () => local.cli("desktop-commands", selected.id);
  expect(JSON.parse((await read()).stdout)).toBe("# Status");

  const root = join(local.home, ".overseer/plugins/kit");
  const file = join(root, path);
  writeFileSync(file, skill.replace("Show status", "Edited description"));
  expect((await read()).status).toBe(1);
  writeFileSync(file, skill + "Changed");
  expect((await read()).status).toBe(1);
  rmSync(file);
  symlinkSync(join(local.home, "kit", path), file);
  expect((await read()).status).toBe(1);
  rmSync(join(root, ".overseer-skill.json"));
  expect(await list()).toEqual([command]);
  expect(JSON.parse((await local.cli("desktop-commands", command.id)).stdout)).toBe(
    "Run a comparison",
  );
});

test("desktop skill selection requires one exact catalogued file and a stable private copy", async () => {
  using local = fixture();
  const path = "skills/status/SKILL.md";
  const args = ["import", "kit", "--desktop-skill", path];
  const manifest = "kit/.cursor-plugin/plugin.json";
  local.put(manifest, { name: "kit", skills: ["other"] });
  local.put("kit/" + path, skill);
  expect((await local.cli(...args, "--preview")).status).toBe(1);

  local.put(manifest, { name: "kit" });
  expect((await local.cli(...args, "--root", "elsewhere")).status).toBe(1);
  expect((await local.cli(...args, "--desktop-skill", path)).status).toBe(1);
  const plan = () =>
    planPortablePluginImport(
      join(local.home, "kit"),
      join(local.home, ".overseer/plugins"),
      false,
      path,
    );
  const original = await plan();
  local.put("kit/" + path, skill.replace("Show status", "Updated"));
  await expect(installPortablePlugin(original)).rejects.toThrow("Skill changed");
  expect(readdirSync(original.destinationRoot)).toEqual([]);
  local.put("kit/" + path, skill.padEnd(4097));
  await expect(plan()).rejects.toThrow("4096");
  local.put("kit/" + path, skill.padEnd(4096));
  local.put("kit/commands/ignored.md", "Never offered");
  await installPortablePlugin(await plan());
  const list = async (): Promise<{ label: string; id: string }[]> =>
    JSON.parse((await local.cli("desktop-commands")).stdout);
  const choices = await list();
  expect(choices).toEqual([{ label: "Skill · kit / status", id: expect.any(String) }]);
  const read = () => local.cli("desktop-commands", choices[0]!.id);
  expect(JSON.parse((await read()).stdout)).toBe("# Status");
  chmodSync(join(original.destination, path), 0o644);
  expect((await read()).status).toBe(1);
  chmodSync(join(original.destination, ".overseer-skill.json"), 0o644);
  expect(await list()).toEqual([]);
});

test("skill-only import rejects a package name the desktop chooser cannot list", async () => {
  using local = fixture();
  const name = "kit.-alpha";
  const path = "skills/status/SKILL.md";
  local.put("kit/plugin.json", { $schema: agentManifest.shape.$schema.value, name });
  local.put("kit/" + path, skill);
  const args = ["import", "kit"];
  expect((await local.cli(...args, "--preview")).status).toBe(0);
  expect((await local.cli(...args, "--desktop-skill", path)).status).toBe(1);
  expect(existsSync(join(local.home, ".overseer/plugins", name))).toBe(false);
});
