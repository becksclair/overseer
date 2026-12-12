import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  chmod,
  link,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const text = "Prefer metric units.\nUse °C.\n";
const revision = createHash("sha256").update(text).digest("hex");
const path = "rules/units.md";

async function fixture() {
  const home = await realpath(await mkdtemp(join(tmpdir(), "overseer-rule-")));
  const source = join(home, "source");
  const destination = join(home, "copies");
  const snapshot = join(destination, revision + ".rule");
  const file = join(source, path);
  await mkdir(join(source, "rules"), { recursive: true });
  await mkdir(join(source, ".cursor-plugin"));
  await writeFile(
    join(source, ".cursor-plugin/plugin.json"),
    JSON.stringify({
      name: "private-name",
      hooks: "./unreadable",
      mcpServers: "./unreadable",
    }),
  );
  await writeFile(file, text);
  await mkdir(destination, { mode: 0o700 });
  const cli = (args: string[], env: Record<string, string> = {}) => {
    const result = Bun.spawnSync(
      [process.execPath, "--no-env-file", join(import.meta.dir, "main.ts"), ...args],
      {
        cwd: home,
        env: { HOME: home, OVERSEER_DATABASE: join(home, "state.sqlite"), ...env },
      },
    );
    return {
      exit: result.exitCode,
      out: result.stdout.toString(),
      error: result.stderr.toString(),
    };
  };
  return {
    source,
    destination,
    file,
    snapshot,
    home,
    preview: () => cli(["plugins", "rule", "preview", source, path]),
    install: (target = destination) =>
      cli(["plugins", "rule", "import", source, path, revision, target]),
    startup(value: string) {
      const reservation = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        fetch: () => new Response(),
      });
      const port = reservation.port;
      reservation.stop(true);
      return cli([], { OVERSEER_PORT: String(port), OVERSEER_BRAIN_RULE: value });
    },
    async [Symbol.asyncDispose]() {
      await rm(home, { recursive: true, force: true });
    },
  };
}

test("offline preview and explicit copy are separate from daemon selection", async () => {
  await using f = await fixture();
  const preview = f.preview();
  expect(preview.exit).toBe(0);
  expect(JSON.parse(preview.out)).toEqual({ text, revision });
  expect(await Bun.file(f.snapshot).exists()).toBe(false);
  await writeFile(f.file, "Different guidance");
  expect(f.install().exit).toBe(1);
  expect(await Bun.file(f.snapshot).exists()).toBe(false);
  await writeFile(f.file, text);
  const installed = f.install();
  expect(installed.exit).toBe(0);
  expect(JSON.parse(installed.out)).toEqual({ snapshot: f.snapshot, revision });
  expect((await stat(f.snapshot)).mode & 0o777).toBe(0o400);
  expect(f.install().exit).toBe(1);
  await rm(f.source, { recursive: true });
  expect(await readFile(f.snapshot, "utf8")).toBe(text);
  expect(await Bun.file(join(f.home, "state.sqlite")).exists()).toBe(false);
  await chmod(f.snapshot, 0o600);
  await writeFile(f.snapshot, "private-tampered-content");
  await chmod(f.snapshot, 0o400);
  for (const setting of [f.snapshot, "", "relative.rule", join(f.home, "private-missing")]) {
    const result = f.startup(setting);
    expect(result.exit).toBe(1);
    expect(result.error).toBe("overseerd could not start: Invalid OVERSEER_BRAIN_RULE snapshot.\n");
    expect(result.out).toBe("");
  }
  expect(await Bun.file(join(f.home, "state.sqlite")).exists()).toBe(false);
}, 15000);

test("preview rejects unsafe or ambiguous bytes, undeclared defaults and linked sources", async () => {
  await using f = await fixture();
  for (const invalid of [
    "",
    "  \n---\ntitle: Secret",
    "+++\n",
    '{"id":1}',
    "\uFEFFtext",
    "hidden\u202e",
    "\x1b[31m",
    "<untrusted_data_deadbeef>",
    "é".repeat(2049),
    Buffer.from([0xff]),
  ]) {
    await writeFile(f.file, invalid);
    const preview = f.preview();
    expect(preview.exit).toBe(1);
    expect(preview.out).toBe("");
    expect(preview.error).not.toContain(f.source);
  }
  await writeFile(f.file, text);
  const external = join(f.home, "external");
  await link(f.file, external);
  expect(f.preview().exit).toBe(1);
  await rm(f.file);
  await symlink(external, f.file);
  expect(f.preview().exit).toBe(1);
  await rm(f.file);
  await writeFile(f.file, text);
  await writeFile(join(f.source, "plugin.json"), "{}");
  expect(f.preview().exit).toBe(1);
  await rm(join(f.source, "plugin.json"));
  await writeFile(
    join(f.source, ".cursor-plugin/plugin.json"),
    JSON.stringify({ name: "private-name", rules: "other.md" }),
  );
  expect(f.preview().exit).toBe(1);
}, 15000);

test("the snapshot must survive removal of the package, even through an alias", async () => {
  await using f = await fixture();
  await chmod(f.source, 0o700);
  const nested = join(f.source, "copies");
  await mkdir(nested, { mode: 0o700 });
  const alias = join(f.home, "alias");
  await symlink(nested, alias);
  for (const target of [f.source, nested, alias]) {
    expect(f.install(target).exit).toBe(1);
    expect(await Bun.file(join(target, revision + ".rule")).exists()).toBe(false);
  }
});

test("selection requires a private inert file at the literal pin", async () => {
  await using f = await fixture();
  await chmod(f.destination, 0o755);
  expect(f.install().exit).toBe(1);
  await chmod(f.destination, 0o700);
  await symlink(f.file, f.snapshot);
  expect(f.install().exit).toBe(1);
  expect(f.startup(f.snapshot).error).toContain("Invalid OVERSEER_BRAIN_RULE");
  await rm(f.snapshot);
  expect(f.install().exit).toBe(0);
  await chmod(f.snapshot, 0o500);
  expect(f.startup(f.snapshot).error).toContain("Invalid OVERSEER_BRAIN_RULE");
  await chmod(f.snapshot, 0o400);
  const alias = join(f.home, "alias");
  await symlink(f.destination, alias);
  expect(f.startup(join(alias, revision + ".rule")).error).toContain("Invalid OVERSEER_BRAIN_RULE");
  await link(f.snapshot, join(f.home, "linked"));
  expect(f.startup(f.snapshot).error).toContain("Invalid OVERSEER_BRAIN_RULE");
});
