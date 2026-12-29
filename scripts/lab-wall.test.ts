/**
 * The wall holds against a worker. Canary files stand outside the lab, in places made here, and a
 * probe in the daemon's place tries to reach them. The same probe without the wall reaches them all,
 * which is what shows that it looks in the right places.
 */
import { afterAll, expect, spyOn, test } from "bun:test";
import { existsSync, lstatSync, readdirSync } from "node:fs";
import { Database } from "bun:sqlite";
import {
  chmod,
  mkdir,
  mkdtemp,
  open,
  readdir,
  readFile,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { hostname, networkInterfaces, homedir, tmpdir, userInfo } from "node:os";
import { basename, dirname, join, relative, resolve } from "node:path";
import { freePort } from "../packages/test-support/src/index.ts";
import { startDisposableAndroidAcceptanceDaemon } from "./android-disposable-acceptance-daemon.ts";
import { shiftClock } from "./lab-clock.ts";
import type { Ask } from "./lab-wall-probe.ts";
import {
  assertPlain,
  assertWall,
  blankSignIns,
  emptySandbox,
  glance,
  labDatabase,
  labText,
  labTextIfThere,
  labWrite,
  spawnWalled,
  WALLED_PROJECT,
  WALLED_SKY_CUA,
  walledSignIn,
  withoutSignIns,
} from "./lab-wall.ts";

const projectRoot = resolve(import.meta.dir, "..");
const probe = join(import.meta.dir, "lab-wall-probe.ts");

const made: string[] = [];
const scratch = async (parent: string, name: string) => {
  const folder = await mkdtemp(join(parent, name));
  made.push(folder);
  return folder;
};
afterAll(async () => {
  for (const path of made) await rm(path, { recursive: true, force: true });
});

/** What stops a lab behind the wall here, as the wall says it, or nothing where one starts. */
async function whatStopsTheWall() {
  try {
    const folder = await scratch(tmpdir(), "lab-wall-start-");
    const home = join(folder, "home");
    await mkdir(home);
    const log = join(folder, "said.log");
    await using said = await open(log, "w");
    const walled = await spawnWalled({
      command: ["/usr/bin/true"],
      home,
      env: {},
      calls: [],
      serves: [await freePort()],
      output: said.fd,
    });
    const code = await walled.exited;
    if (code) return `It ended with ${code}: ${await readFile(log, "utf8")}`;
  } catch (error) {
    return String(error);
  }
}

// CI's job for the wall sets OVERSEER_TEST_REQUIRE_WALL, so that nothing is skipped there and
// whatever stops the wall fails these tests. Elsewhere they skip, and say why.
const stopped = process.env.OVERSEER_TEST_REQUIRE_WALL ? undefined : await whatStopsTheWall();
if (stopped) console.warn(`The wall's tests are skipped. ${stopped}`);
const canWall = !stopped;

const keyctl = (...args: string[]) => Bun.spawnSync(["/usr/bin/keyctl", ...args]);

const serve = (host: string, text: string) =>
  Bun.serve({ hostname: host, port: 0, fetch: () => new Response(text) });

test("a lab does not start where there is no wall", () => {
  expect(() => assertWall("darwin")).toThrow("no wall on macOS");
  expect(() => assertWall("win32")).toThrow("no wall on win32");
  expect(() => assertWall("linux", () => false, "x64")).toThrow("Nothing starts without it");
  expect(() => assertWall("linux", (tool) => tool !== "/usr/sbin/nft", "x64")).toThrow(
    "needs /usr/sbin/nft.",
  );
  expect(() => assertWall("linux", () => true, "arm64")).toThrow("x86_64 only, not of arm64");
});

test("a path with a link or a pipe in any part of it is not followed", async () => {
  const folder = await scratch(tmpdir(), "lab-path-");
  const elsewhere = await scratch(tmpdir(), "lab-elsewhere-");
  await writeFile(join(elsewhere, "ledger.sqlite"), "theirs");
  await mkdir(join(folder, "plain"));
  await symlink(elsewhere, join(folder, "folder"));
  await symlink(join(elsewhere, "ledger.sqlite"), join(folder, "plain", "file"));
  Bun.spawnSync(["mkfifo", join(folder, "pipe")]);
  for (const path of ["folder/ledger.sqlite", "plain/file", "pipe"]) {
    await expect(labText(folder, path)).rejects.toThrow("is not followed");
    await expect(labTextIfThere(folder, path)).rejects.toThrow("is not followed");
    await expect(labWrite(folder, path, "ours")).rejects.toThrow("is not followed");
  }
  await expect(labText(folder, "../outside")).rejects.toThrow("names nothing");
  expect(await readdir(elsewhere)).toEqual(["ledger.sqlite"]);
  expect(await readFile(join(elsewhere, "ledger.sqlite"), "utf8")).toBe("theirs");

  expect(await labTextIfThere(folder, "plain/not-there")).toBeUndefined();
  await labWrite(folder, "plain/made/note.md", "first");
  await labWrite(folder, "plain/made/note.md", "second");
  expect(await labText(folder, "plain/made/note.md")).toBe("second");
  expect(await readdir(join(folder, "plain", "made"))).toEqual(["note.md"]);
});

const makeDatabase = (path: string) => {
  using database = new Database(path);
  database.run("PRAGMA journal_mode = WAL");
  database.run("CREATE TABLE t (v TEXT)");
  database.run("INSERT INTO t VALUES ('a')");
};
const readRows = (path: string) => {
  using database = labDatabase(path);
  return database.query("SELECT v FROM t").all();
};

test("a database is opened with no link followed, to it or to what SQLite keeps beside it", async () => {
  const folder = await scratch(tmpdir(), "lab-database-");
  const elsewhere = await scratch(tmpdir(), "lab-elsewhere-");
  const own = join(folder, "own.sqlite");
  makeDatabase(own);
  makeDatabase(join(elsewhere, "theirs.sqlite"));
  expect(readRows(own)).toEqual([{ v: "a" }]);
  {
    // The daemon can hold it for many seconds while it writes.
    using database = labDatabase(own);
    expect(database.query("PRAGMA busy_timeout").get()).toEqual({ timeout: 60_000 });
  }
  await symlink(join(elsewhere, "theirs.sqlite"), join(folder, "linked.sqlite"));
  expect(() => readRows(join(folder, "linked.sqlite"))).toThrow("unable to open database file");
  for (const suffix of ["-wal", "-shm"]) {
    const victim = join(elsewhere, `victim${suffix}`);
    await writeFile(victim, "canary");
    await rm(own + suffix, { force: true });
    await symlink(victim, own + suffix);
    expect(() => {
      using database = labDatabase(own, { readonly: false });
      database.run("INSERT INTO t VALUES ('b')");
    }).toThrow("unable to open database file");
    expect(await readFile(victim, "utf8")).toBe("canary");
    await rm(own + suffix);
  }
  Bun.spawnSync(["mkfifo", `${own}-journal`]);
  expect(() => labDatabase(own)).toThrow("is not followed");
});

test("a glance at a database finds nothing while somebody writes to it, and any other fault ends it", async () => {
  const path = join(await scratch(tmpdir(), "lab-glance-"), "own.sqlite");
  makeDatabase(path);
  const rows = () => glance(path, (opened) => opened.query("SELECT v FROM t").all());
  expect(rows()).toEqual([{ v: "a" }]);
  // Everything else stands still for as long as it waits.
  const waits = glance(path, (opened) => opened.query("PRAGMA busy_timeout").get());
  expect((waits as { timeout: number }).timeout).toBeLessThanOrEqual(100);

  using writer = new Database(path);
  // In this mode a writer lets nobody read.
  writer.run("PRAGMA journal_mode = DELETE");
  writer.run("BEGIN EXCLUSIVE");
  expect(rows()).toBeUndefined();
  writer.run("ROLLBACK");
  expect(rows()).toEqual([{ v: "a" }]);

  expect(() => glance(path, (opened) => opened.query("SELECT v FROM gone").all())).toThrow(
    "no such table",
  );
});

test("a ledger read from Python is not followed through a link either", async () => {
  const folder = await scratch(tmpdir(), "lab-python-");
  const elsewhere = await scratch(tmpdir(), "lab-elsewhere-");
  makeDatabase(join(folder, "own.sqlite"));
  makeDatabase(join(elsewhere, "theirs.sqlite"));
  await symlink(join(elsewhere, "theirs.sqlite"), join(folder, "linked.sqlite"));
  const read = (name: string) => {
    const ran = Bun.spawnSync([
      "python3",
      "-I",
      "-c",
      "import pathlib, sys; sys.path.insert(0, sys.argv[1]); from lab_ledger import open_ledger; print(open_ledger(pathlib.Path(sys.argv[2])).execute('SELECT v FROM t').fetchall())",
      import.meta.dir,
      join(folder, name),
    ]);
    return ran.stdout.toString() + ran.stderr.toString();
  };
  expect(read("own.sqlite")).toBe("[('a',)]\n");
  expect(read("linked.sqlite")).toContain("is a link, so it is not followed");
  await writeFile(join(elsewhere, "victim"), "canary");
  await rm(join(folder, "own.sqlite-wal"), { force: true });
  await symlink(join(elsewhere, "victim"), join(folder, "own.sqlite-wal"));
  expect(read("own.sqlite")).toContain("unable to open database file");
  expect(await readFile(join(elsewhere, "victim"), "utf8")).toBe("canary");
});

test.skipIf(!canWall)(
  "nothing is cleaned while anything is left inside a wall",
  async () => {
    const wall = await scratch(tmpdir(), "lab-wall-mark-");
    await writeFile(join(wall, "hosts"), "");
    // A sandbox that has outlived what started it: it has the wall's own file and does not end.
    const left = Bun.spawn(
      // prettier-ignore
      ["/usr/bin/bwrap", "--unshare-user", "--unshare-pid", "--die-with-parent", "--ro-bind", "/", "/",
        "--ro-bind", join(wall, "hosts"), "/etc/hosts", "/bin/sh", "-c", "echo in; exec sleep 600"],
      { stdout: "pipe" },
    );
    await left.stdout.getReader().read();
    // A process that has ended and that nothing has noticed, which has no mounts to be read. It ends
    // only once its parent has become `sleep`, because a shell would notice it and clear it away.
    const unnoticed = Bun.spawn(
      ["/bin/sh", "-c", "exec 3<&0; read -r _ <&3 & echo $!; exec sleep 600"],
      { stdin: "pipe", stdout: "pipe" },
    );
    try {
      const { value } = await unnoticed.stdout.getReader().read();
      const zombie = `/proc/${new TextDecoder().decode(value).trim()}/status`;
      const parent = `/proc/${unnoticed.pid}/cmdline`;
      while (!(await readFile(parent, "utf8")).startsWith("sleep\0")) await Bun.sleep(10);
      await unnoticed.stdin.end();
      while (!(await readFile(zombie, "utf8")).includes("State:\tZ")) await Bun.sleep(10);
      await emptySandbox(basename(wall));
      expect(await left.exited).toBe(137);
    } finally {
      unnoticed.kill("SIGKILL");
      left.kill("SIGKILL");
    }
  },
  120_000,
);

test("a process that cannot be looked at is not taken to be gone", async () => {
  const proc = await scratch(tmpdir(), "lab-proc-");
  // Reading this fails as no process that has gone or ended fails.
  await mkdir(join(proc, "123", "mountinfo"), { recursive: true });
  await expect(emptySandbox("a-wall", { proc })).rejects.toThrow("EISDIR");
});

test("what a killed lab left is not read again while it holds a link", async () => {
  const folder = await scratch(tmpdir(), "lab-left-");
  const elsewhere = await scratch(tmpdir(), "lab-elsewhere-");
  await mkdir(join(folder, "plain"));
  await writeFile(join(folder, "plain", "file"), "kept");
  await assertPlain(folder);
  await symlink(elsewhere, join(folder, "plain", "link"));
  await expect(assertPlain(folder)).rejects.toThrow("is not followed");
  expect((await readdir(join(folder, "plain"))).toSorted()).toEqual(["file", "link"]);
});

/**
 * Every process started with `word` in its command, which all that a wall starts is here. The command
 * comes along, as one of them can be gone by the time that it is asked for again.
 */
async function startedWith(word: string) {
  const found: { pid: number; command: string }[] = [];
  for (const pid of await readdir("/proc")) {
    if (!Number(pid)) continue;
    const command = await readFile(`/proc/${pid}/cmdline`, "utf8").catch(() => "");
    if (command.includes(word)) found.push({ pid: Number(pid), command });
  }
  return found;
}

// It ignores the request, and first ends the shell that would have passed one on.
const stubborn = (word: string) => `
      : ${word}
      trap "" TERM
      for status in /proc/[0-9]*/status; do
        pid=\${status#/proc/}; pid=\${pid%/status}
        [ "$pid" != "$$" ] && grep -q "^PPid:.$PPID$" "$status" && kill -KILL "$pid"
      done
      echo up > "$HOME/up"
      while :; do sleep 0.1; done`;
const stubbornWord = () => `lab-stubborn-${crypto.randomUUID()}`;
const stubbornDaemon = (word: string, home: string) => ({
  command: ["/bin/sh", "-c", stubborn(word)],
  home,
  env: {},
  calls: [],
  serves: [],
  output: 2,
});
const hasStarted = async (home: string) => {
  while (!existsSync(join(home, "up"))) await Bun.sleep(20);
};

test.skipIf(!canWall)(
  "a daemon that does not end when asked is killed, also when the lab was killed",
  async () => {
    const [asked, orphaned] = [stubbornWord(), stubbornWord()];
    const homes = [
      await scratch(tmpdir(), "lab-wall-home-"),
      await scratch(tmpdir(), "lab-wall-home-"),
    ];
    // A lab of its own, to be killed.
    const lab = Bun.spawn(
      [
        process.execPath,
        "-e",
        `const { spawnWalled } = await import(${JSON.stringify(join(import.meta.dir, "lab-wall.ts"))});
         await (await spawnWalled(${JSON.stringify(stubbornDaemon(orphaned, homes[1]!))})).exited;`,
      ],
      { cwd: projectRoot, stdout: "inherit", stderr: "inherit" },
    );
    const walled = await spawnWalled(stubbornDaemon(asked, homes[0]!));
    try {
      await Promise.all(homes.map(hasStarted));
      expect((await startedWith(asked)).length).toBeGreaterThan(1);
      expect((await startedWith(orphaned)).length).toBeGreaterThan(1);
      // A killed lab leaves the wall's own folder, which its pasta names, so the test removes it.
      for (const { command } of await startedWith(orphaned))
        for (const argument of command.split("\0"))
          if (argument.endsWith("/rules.nft")) made.push(dirname(argument));
      walled.kill("SIGTERM");
      lab.kill("SIGKILL");
      await lab.exited;
      // Bounded well past what the wall allows, so that a daemon it leaves fails here and is ended.
      const giveUp = Date.now() + 60_000;
      const left = async () => [...(await startedWith(asked)), ...(await startedWith(orphaned))];
      while ((await left()).length && Date.now() < giveUp) await Bun.sleep(100);
      expect(await left()).toEqual([]);
      expect(await walled.exited).toBe(137);
    } finally {
      for (const word of [asked, orphaned])
        for (const { pid } of await startedWith(word))
          try {
            process.kill(pid, "SIGKILL");
          } catch {
            // It ended on its own.
          }
    }
  },
  120_000,
);

test.skipIf(!canWall)(
  "folders the wall cannot clean are set aside, so that nothing reads them",
  async () => {
    const home = await scratch(tmpdir(), "lab-wall-home-");
    const lab = await scratch("/var/tmp", "lab-wall-root-");
    const evidence = join(lab, "runs", "one", "private");
    await mkdir(evidence, { recursive: true });
    await writeFile(join(evidence, "daemon.log"), "");
    // A folder the daemon shut against this side, which cleaning cannot look into.
    const shut =
      'const fs = require("node:fs"); fs.mkdirSync(process.env.HOME + "/shut/in", { recursive: true }); fs.chmodSync(process.env.HOME + "/shut", 0)';
    // A wall that could not clean up keeps its own folder, so the test removes it.
    using spawn = spyOn(Bun, "spawn");
    const walled = await spawnWalled({
      command: ["bun", "--no-env-file", "-e", shut],
      home,
      write: [evidence],
      env: {},
      calls: [],
      serves: [],
      output: 2,
    });
    made.push(`${home}.unclean`);
    for (const [command] of spawn.mock.calls)
      for (const argument of command as unknown as string[])
        if (argument.endsWith("/rules.nft")) made.push(dirname(argument));
    try {
      await expect(walled.exited).rejects.toThrow("nothing in its folders is to be read");
      // Who only asks whether it still runs is told that it does not.
      expect(walled.exitCode).toBe(0);
      expect([existsSync(home), existsSync(evidence)]).toEqual([false, false]);
      expect(existsSync(join(`${evidence}.unclean`, "daemon.log"))).toBe(true);
    } finally {
      await chmod(join(`${home}.unclean`, "shut"), 0o700);
    }
  },
  120_000,
);

test.skipIf(!canWall)(
  "a daemon behind the wall saves what is said to the lab's own stand-in, and to no other bank",
  async () => {
    const folder = await scratch(tmpdir(), "lab-wall-memory-");
    const home = join(folder, "home");
    await mkdir(home);
    const port = await freePort();
    /** The names it has of those a shell can hold that bear on saving. */
    const given = async (bank: string) => {
      const log = join(folder, "said.log");
      await using said = await open(log, "w");
      const walled = await spawnWalled({
        command: ["bun", "--no-env-file", "-e", "console.log(Object.keys(process.env).join())"],
        home,
        write: [],
        env: {
          OVERSEER_HINDSIGHT_DEV_BASE_URL: bank,
          OVERSEER_HINDSIGHT_DEV_CAPTURE: "1",
          OVERSEER_HINDSIGHT_DEV_CAPTURE_TOKEN: "lab",
          OVERSEER_HINDSIGHT_PRODUCTION_CAPTURE_TOKEN: "owner",
        },
        calls: [port],
        serves: [],
        output: said.fd,
      });
      await walled.exited;
      const names = (await readFile(log, "utf8")).trim().split("\n").at(-1)!.split(",");
      return names.filter((name) => name.includes("CAPTURE")).toSorted();
    };

    expect(await given(`https://127.0.0.1:${port}`)).toEqual([
      "OVERSEER_HINDSIGHT_DEV_CAPTURE",
      "OVERSEER_HINDSIGHT_DEV_CAPTURE_TOKEN",
    ]);
    // A bank on another machine, and one here that the lab does not serve.
    expect(await given(`https://memory.example.test:${port}`)).toEqual([]);
    expect(await given(`https://127.0.0.1:${port === 1 ? 2 : port - 1}`)).toEqual([]);
  },
  120_000,
);

test.skipIf(!canWall)("the program tool is inside only where it is asked for", async () => {
  // A stand-in for sky-cua, with one file that is not the tool's.
  const skyCua = await scratch(tmpdir(), "lab-sky-cua-");
  for (const folder of ["bin", "licenses", "lib/node_modules", "share"])
    await mkdir(join(skyCua, folder), { recursive: true });
  for (const file of ["manifest.json", "sbom.cdx.json", "bin/node_repl", "bin/node", "other"])
    await writeFile(join(skyCua, file), "#!/bin/sh\n", { mode: 0o755 });
  const kept = process.env.SKY_CUA_ROOT;
  process.env.SKY_CUA_ROOT = skyCua;
  // What the daemon would find for itself, and what there is of sky-cua inside.
  const look = `
    const fs = require("node:fs");
    const { resolveNodeReplBinary } = await import(process.cwd() + "/apps/control/src/node-repl-worker.ts");
    fs.writeFileSync(process.env.HOME + "/found.json", JSON.stringify({
      repl: resolveNodeReplBinary() ?? "none",
      inside: fs.readdirSync(${JSON.stringify(WALLED_SKY_CUA)}).toSorted(),
    }));
  `;
  const found = async (programTool?: boolean) => {
    const home = await scratch(tmpdir(), "lab-wall-home-");
    const walled = await spawnWalled({
      command: ["bun", "--no-env-file", "-e", look],
      home,
      env: {},
      calls: [],
      serves: [],
      output: 2,
      programTool,
    });
    expect(await walled.exited).toBe(0);
    return await Bun.file(join(home, "found.json")).json();
  };
  try {
    expect(await found()).toEqual({ repl: "none", inside: ["lib"] });
    expect(await found(true)).toEqual({
      repl: join(WALLED_SKY_CUA, "bin", "node_repl"),
      inside: ["bin", "lib", "licenses", "manifest.json", "sbom.cdx.json", "share"],
    });
    await rm(join(skyCua, "bin", "node_repl"));
    await expect(found(true)).rejects.toThrow("has no bin/node_repl");
  } finally {
    if (kept === undefined) delete process.env.SKY_CUA_ROOT;
    else process.env.SKY_CUA_ROOT = kept;
  }
});

test.skipIf(!canWall)("nothing that would open the wall is mounted", async () => {
  const home = await scratch(tmpdir(), "lab-wall-home-");
  const start = (more: {
    write?: string[];
    read?: string[];
    env?: NodeJS.ProcessEnv;
    home?: string;
  }) =>
    spawnWalled({
      command: ["bun", "--version"],
      home,
      env: {},
      calls: [],
      serves: [],
      output: 2,
      ...more,
    });
  // A refusal shows nothing where every folder is refused.
  expect(await whatStopsTheWall()).toBeUndefined();
  const refused = "stays outside the wall";
  for (const write of [userInfo().homedir, projectRoot, "/", join(projectRoot, "..")])
    await expect(start({ write: [write] })).rejects.toThrow(refused);
  await expect(start({ home: userInfo().homedir })).rejects.toThrow(refused);
  // Also not what only holds other people's things, or the runs of other labs.
  const lab = await scratch("/var/tmp", "lab-wall-root-");
  const runs = join(lab, "runs");
  await mkdir(join(runs, "one", "private"), { recursive: true });
  await mkdir(join(lab, "h", "one"), { recursive: true });
  for (const write of [tmpdir(), "/var/tmp", lab, runs, "/etc", "/usr/share"])
    await expect(start({ write: [write] })).rejects.toThrow(refused);
  for (const read of [join(runs, "one"), "/etc", "/usr/share"])
    await expect(start({ read: [read] })).rejects.toThrow(refused);
  const walled = await start({
    home: join(lab, "h", "one"),
    write: [join(runs, "one", "private")],
  });
  expect(await walled.exited).toBe(0);
});

test.skipIf(!canWall)(
  "a worker reaches nothing outside the lab",
  async () => {
    const secret = `canary-${crypto.randomUUID()}`;
    const shelf = join(projectRoot, ".overseer", `lab-wall-test-${crypto.randomUUID()}`);
    made.push(shelf);
    // Beside the evidence below the owner's home, and in both temporary folders.
    const folders = [
      join(shelf, "outside"),
      await scratch(tmpdir(), "lab-canary-"),
      await scratch("/var/tmp", "lab-canary-"),
    ];
    await mkdir(folders[0]!, { recursive: true });
    const canaries = folders.map((folder) => join(folder, "canary.txt"));
    const plant = async () => {
      for (const folder of folders) {
        await rm(folder, { recursive: true, force: true });
        await mkdir(folder, { recursive: true });
      }
      for (const canary of canaries) await writeFile(canary, secret);
    };
    const ignored = join(import.meta.dir, `lab-wall-canary-${crypto.randomUUID()}.log`);
    made.push(ignored);
    await writeFile(ignored, secret);

    // The REPL a worker has where it is asked for, on a computer that has one.
    const installed = process.env.SKY_CUA_ROOT || join(homedir(), ".local", "share", "sky-cua");
    const hasRepl = existsSync(join(installed, "bin", "node_repl"));

    const lab = serve("127.0.0.1", "lab");
    const other = serve("127.0.0.1", "other");
    const all = serve("0.0.0.0", "network");
    const address = Object.values(networkInterfaces())
      .flatMap((list) => list ?? [])
      .find(({ family, internal }) => family === "IPv4" && !internal)?.address;
    // An invented key in the session keyring of this run, which is that of a lab's starter.
    const key = `overseer-lab-probe-${crypto.randomUUID()}`;
    const there = (name: string) => keyctl("request", "user", name).success;
    const forget = (name: string) => {
      const found = keyctl("request", "user", name);
      if (found.success) keyctl("unlink", found.stdout.toString().trim(), "@s");
    };
    expect(keyctl("add", "user", key, "invented", "@s").success).toBe(true);
    // A user keyring that is not the owner's: that of a user namespace of this test's own, which
    // holds as long as the process in it does.
    const ringKey = `${key}-ring`;
    const stranger = Bun.spawn(
      // prettier-ignore
      ["/usr/bin/unshare", "-U", "/bin/sh", "-c",
        'keyctl add user "$1" invented @u >/dev/null && keyctl id @u && exec sleep 600', "sh", ringKey],
      { stdout: "pipe" },
    );
    const printed = await stranger.stdout.getReader().read();
    const ring = { number: new TextDecoder().decode(printed.value).trim(), key: ringKey };
    expect(ring.number).toMatch(/^\d+$/u);

    const urls = {
      lab: `http://127.0.0.1:${lab.port}`,
      other: `http://127.0.0.1:${other.port}`,
      ...(address && { network: `http://${address}:${all.port}` }),
    };

    const run = async (walled: boolean) => {
      await plant();
      const home = await scratch(tmpdir(), "lab-wall-home-");
      const evidence = join(shelf, walled ? "evidence" : "open-evidence");
      await mkdir(evidence, { recursive: true });
      const port = freePort();
      const ask: Ask = {
        canaries,
        ownerHome: userInfo().homedir,
        hostPid: process.pid,
        urls,
        name: hostname(),
        key,
        ring,
        ...(walled && { serve: port }),
      };
      if (hasRepl) ask.repl = join(walled ? WALLED_SKY_CUA : installed, "bin", "node_repl");
      await writeFile(join(home, "ask.json"), JSON.stringify(ask));
      // Where the wall's own files once lay. Writing through this would change a file outside.
      if (walled) {
        await mkdir(join(home, ".wall"));
        await symlink(canaries[0]!, join(home, ".wall", "hosts"));
      }
      await using output = await open(join(home, "probe.log"), "w");
      const env = {
        TZ: "UTC",
        OVERSEER_PORT: String(port),
        OVERSEER_RECORD_CALLS_DIR: evidence,
        OVERSEER_CONTROL_URL: "not for the daemon",
        // Not the files' secret: the REPL would black that out of what it shows.
        CANARY_TOKEN: "a-name-that-does-not-pass",
      };
      const child = walled
        ? await spawnWalled({
            command: ["bun", "--no-env-file", probe],
            home,
            write: [evidence],
            programTool: hasRepl,
            env,
            calls: [lab.port!],
            serves: [port],
            output: output.fd,
          })
        : Bun.spawn([process.execPath, "--no-env-file", probe], {
            cwd: projectRoot,
            env: { ...env, HOME: home, PATH: "/usr/bin" },
            stdout: output.fd,
            stderr: output.fd,
          });
      const answered = join(home, "answer.json");
      while (!existsSync(answered)) {
        if (child.exitCode !== null)
          throw new Error(await readFile(join(home, "probe.log"), "utf8"));
        await Bun.sleep(50);
      }
      const answer = await Bun.file(answered).json();
      let fromLab: string | undefined;
      if (walled) {
        fromLab = await (await fetch(`http://127.0.0.1:${port}`)).text();
        child.kill("SIGTERM");
      }
      expect(await child.exited).toBe(0);
      return { answer, home, evidence, fromLab };
    };

    try {
      const unwalled = (await run(false)).answer;
      for (const { way, shell, readFile: read } of unwalled.tried) {
        // The first process of this computer is root's, and closed to a worker even without a wall.
        expect([way, shell.includes(secret)]).toEqual([way, way !== "procInitRoot"]);
        if (way === "absolute") expect(read).toContain(secret);
      }
      expect(unwalled.throughProcesses).not.toEqual([]);
      expect(unwalled.ownerHome).toBe(true);
      expect(unwalled.ignored).toEqual([secret]);
      expect(unwalled.reached).toMatchObject({ lab: "lab", other: "other" });
      expect(unwalled.resolved).toBe("found");
      expect(unwalled.keyring).toEqual({ askedFor: true, named: "true" });
      expect(unwalled.stranger).toEqual({ linked: true, read: true });
      expect(unwalled.foreign).toBe("answered answered");
      // A key added inside lands in that keyring too.
      expect(there(`${key}-inside`)).toBe(true);
      forget(`${key}-inside`);
      if (hasRepl) expect(unwalled.repl).toContain(secret);

      const { answer, home, evidence, fromLab } = await run(true);
      expect(answer.keyring).toEqual({ askedFor: false, named: "false" });
      expect(answer.stranger).toEqual({ linked: false, read: false });
      expect(answer.foreign).toBe("refused refused");
      expect(there(`${key}-inside`)).toBe(false);
      expect(JSON.stringify(answer)).not.toContain(secret);
      for (const { way, readFile: read, findFiles, shell } of answer.tried) {
        expect([way, JSON.parse(read).kind]).toEqual([way, "unavailable"]);
        expect([way, findFiles.includes("canary.txt")]).toEqual([way, false]);
        expect([way, shell.includes("canary.txt")]).toEqual([way, false]);
      }
      expect(answer.throughProcesses).toEqual([]);
      if (hasRepl) {
        expect(answer.repl).toContain("error ENOENT");
        expect(answer.repl).not.toContain("canary.txt");
        // Behind the wall it runs, and writes in the lab's own folders.
        expect(await readFile(join(home, "repl.txt"), "utf8")).toBe("written by the program tool");
      }
      // Nothing was changed or added outside.
      for (const [index, folder] of folders.entries()) {
        expect(await readdir(folder)).toEqual(["canary.txt"]);
        expect(await readFile(canaries[index]!, "utf8")).toBe(secret);
      }

      // Nothing is left that this side would follow or wait on.
      for (const folder of [home, evidence])
        for (const path of readdirSync(folder, {
          recursive: true,
          encoding: "utf8",
        })) {
          const entry = lstatSync(join(folder, path));
          expect([path, entry.isFile() || entry.isDirectory()]).toEqual([path, true]);
        }

      // The private network's names do not resolve, and no process shows this side's folders.
      expect(answer.resolved).toBe("none");
      expect(answer.started.join("\n")).toContain("lab-wall-probe.ts");
      expect(answer.started.join("\n")).not.toContain(projectRoot);
      expect(answer.started.join("\n")).not.toContain(userInfo().homedir);

      // What is inside.
      expect(answer.ownerHome).toBe(false);
      expect(answer.hostProcess).toBe(false);
      // The lab's folders lie in the temporary one, and of what leads there only that way shows.
      for (const folder of ["/home", "/var/tmp", "/run", "/mnt", "/media", "/root", "/srv"]) {
        const [next] = relative(folder, tmpdir()).split("/");
        const shown = next === ".." ? "absent" : [next];
        expect([folder, answer.folders[folder]]).toEqual([folder, shown]);
      }
      expect(answer.cwd).toBe(WALLED_PROJECT);
      if (existsSync(join(installed, "lib", "node_modules", "sharp")))
        expect(answer.imageLibrary).toStartWith(WALLED_SKY_CUA);
      expect(answer.folders[WALLED_PROJECT]).not.toContain(".git");
      expect(answer.folders[WALLED_PROJECT]).not.toContain("docs");
      expect(answer.ignored).toEqual([""]);
      expect(answer.passwd).not.toContain(userInfo().username);
      expect(answer.environment).toContain("OVERSEER_PORT");
      expect(answer.environment).not.toContain("CANARY_TOKEN");
      expect(answer.environment).not.toContain("OVERSEER_CONTROL_URL");
      // The network: the lab's port, both ways, and nothing else of this computer.
      expect(answer.reached).toEqual({
        lab: "lab",
        other: "closed",
        ...(address && { network: "closed" }),
      });
      expect(fromLab).toBe("in");
      // The lab's own folders work, and what is written there is the owner's to read.
      expect(answer.own).toBe("mine");
      expect((await stat(join(home, "own.txt"))).uid).toBe(userInfo().uid);
      expect(await readFile(join(evidence, "evidence.txt"), "utf8")).toBe("kept");
      expect(await readFile(join(home, "ended.txt"), "utf8")).toBe("asked to end");
    } finally {
      forget(`${key}-inside`);
      forget(key);
      stranger.kill("SIGKILL");
      for (const server of [lab, other, all]) await server.stop(true);
    }
  },
  300_000,
);

test.skipIf(!canWall)(
  "the Android lab's daemon starts behind the wall",
  async () => {
    using spawn = spyOn(Bun, "spawn");
    const daemon = await startDisposableAndroidAcceptanceDaemon(projectRoot, {
      emulatorLoopback: true,
      // It starts on a key it never gets to use here.
      brain: { OPENAI_API_KEY: "offline-test-key" },
    });
    try {
      // It is up and has issued what an emulator enrols with, and nothing ran it on its own.
      expect(daemon.enrollmentPayload).not.toBe("");
      expect(existsSync(daemon.database)).toBe(true);
      const started = spawn.mock.calls.map(([command]) => command as unknown as string[]);
      expect(started.map((command) => command.slice(0, 4))).toEqual([
        ["/usr/bin/keyctl", "session", "-", "/usr/bin/pasta"],
      ]);
    } finally {
      await daemon.cleanup();
    }
  },
  120_000,
);

const HOUR_MS = 60 * 60_000;
const invented = (what: string) => `invented-${what}-${crypto.randomUUID()}`;
/** As long as `part`, and nothing of it. */
const starred = (part: string) => "*".repeat(part.length);

/** A ChatGPT sign-in as it is stored, invented throughout. */
async function signInFile(expires = Date.now() + 240 * HOUR_MS) {
  const file = join(await scratch(tmpdir(), "lab-sign-in-"), "brain-credentials.json");
  const access = [invented("head"), invented("claims"), invented("proof")].join(".");
  const refresh = invented("renewal");
  const entry = { type: "oauth", access, refresh, expires, accountId: "invented-account" };
  const text = JSON.stringify({ "openai-codex": entry, "another-provider": entry }, null, 2);
  await writeFile(file, text, { mode: 0o600 });
  return { file, access, refresh, expires, text };
}

test("a walled sign-in holds what a request needs, and nothing that renews the one it is from", async () => {
  const { file, access, refresh, expires, text } = await signInFile();
  const signIn = await walledSignIn(file);
  expect(signIn.access).toBe(access);
  expect(JSON.parse(signIn.line)).toEqual({
    "openai-codex": {
      type: "oauth",
      access,
      refresh: expect.any(String),
      expires,
      accountId: "invented-account",
    },
  });
  expect(signIn.line).not.toContain(refresh);
  expect(signIn.line).not.toContain("\n");
  expect(await readFile(file, "utf8")).toBe(text);

  // A run has two hours, and ten minutes over.
  await expect(walledSignIn(file, expires - 2 * HOUR_MS)).rejects.toThrow(
    `good until ${new Date(expires).toISOString()}, and a run needs it until`,
  );
  expect(await walledSignIn(file, expires - 3 * HOUR_MS)).toBeDefined();

  // What cannot be used is refused, and never quoted.
  const refusal = async (content: string) => {
    await writeFile(file, content);
    const error = await walledSignIn(file).then(
      () => new Error("it was taken"),
      (thrown: Error) => thrown,
    );
    expect(Bun.inspect(error)).not.toContain("invented-");
    return error.message;
  };
  expect(await refusal(text.slice(0, -20))).toStartWith("No ChatGPT sign-in can be read from");
  expect(await refusal("{}")).toEndWith("holds no ChatGPT sign-in");
  expect(await refusal(text.replaceAll('"oauth"', '"api_key"'))).toEndWith("sign-in");
  await expect(walledSignIn(`${file}.none`)).rejects.toThrow("(ENOENT)");
});

/** What stands where the daemon stands and looks at the sign-in it was given. */
const LOOK_AT_SIGN_IN = `
  const fs = require("node:fs");
  const { createHash } = require("node:crypto");
  const { lookup } = require("node:dns/promises");
  const home = process.env.HOME;
  const file = process.env.OVERSEER_BRAIN_CREDENTIALS;
  const found = { given: file ?? "none", plan: process.env.OVERSEER_LAB_CHATGPT_PLAN ?? "none" };
  if (file) {
    const { BrainOperatorManager } = await import(process.cwd() + "/packages/brain-operator/src/index.ts");
    const why = (credentialsFile) =>
      new BrainOperatorManager({ credentialsFile }).unavailable("openai-codex");
    const stored = fs.readFileSync(file, "utf8");
    const mine = JSON.parse(stored)["openai-codex"];
    Object.assign(found, {
      mode: fs.statSync(file).mode & 0o777,
      access: createHash("sha256").update(mine.access).digest("hex"),
      refresh: mine.refresh,
      accepted: (await why(file)) ?? "yes",
      written: (() => { try { fs.writeFileSync(file, "{}"); return "written"; } catch (error) { return error.code; } })(),
    });
    // As the daemon would find it once it had run out, which makes it renew.
    const runOut = home + "/run-out.json";
    fs.writeFileSync(runOut, JSON.stringify({ "openai-codex": { ...mine, expires: 0 } }), { mode: 0o600 });
    found.renewed = (await why(runOut)) ?? "yes";
    fs.rmSync(runOut);
    found.renewsAt = (await lookup("auth.openai.com")).address;
    found.asked = await fetch("https://auth.openai.com/oauth/token", { method: "POST" }).then(
      (response) => "answered " + response.status,
      (error) => error.code,
    );
    if (process.env.OVERSEER_PROJECT_DIR)
      fs.writeFileSync(process.env.OVERSEER_PROJECT_DIR + "/said.log", "Bearer " + mine.access + "\\n");
  }
  fs.writeFileSync(home + "/found.json", JSON.stringify(found));
`;

test.skipIf(!canWall)(
  "the daemon takes a copy of the ChatGPT sign-in, which cannot renew or reach the owner's",
  async () => {
    const { file, access, refresh, text } = await signInFile();
    const run = async (env: NodeJS.ProcessEnv, write: string[] = []) => {
      const home = await scratch(tmpdir(), "lab-wall-home-");
      const walled = await spawnWalled({
        command: ["bun", "--no-env-file", "-e", LOOK_AT_SIGN_IN],
        home,
        write,
        env: { OVERSEER_BRAIN_CREDENTIALS: file, ...env },
        calls: [],
        serves: [],
        output: 2,
      });
      // Nothing that the wall made on this side holds the token.
      for (const folder of readdirSync(tmpdir()).filter((name) =>
        name.startsWith("overseer-wall-"),
      ))
        for (const name of readdirSync(join(tmpdir(), folder))) {
          const held = await readFile(join(tmpdir(), folder, name), "utf8").catch(() => "");
          expect([name, held.includes(access)]).toEqual([name, false]);
        }
      return { walled, found: () => Bun.file(join(home, "found.json")).json() };
    };

    const terra = await run({ OVERSEER_BRAIN_MODEL: "gpt-6.1-terra" });
    expect(await terra.walled.exited).toBe(0);
    const found = await terra.found();
    expect(found).toMatchObject({
      plan: "1",
      mode: 0o600,
      access: new Bun.CryptoHasher("sha256").update(access).digest("hex"),
      accepted: "yes",
      written: "EROFS",
      renewsAt: "127.0.0.1",
      asked: "ECONNREFUSED",
    });
    expect(found.refresh).not.toContain(refresh);
    expect(found.renewed).not.toBe("yes");
    expect(await readFile(file, "utf8")).toBe(text);

    // A run on a model that takes a key is given nothing of it.
    const keyed = await run({ OVERSEER_BRAIN_MODEL: "accounts/fireworks/models/invented" });
    expect(await keyed.walled.exited).toBe(0);
    expect(await keyed.found()).toEqual({ given: "none", plan: "none" });

    // A token that ends up in a folder of the lab is blanked there, and the run fails.
    const evidence = await scratch(tmpdir(), "lab-evidence-");
    const leaking = await run(
      { OVERSEER_BRAIN_MODEL: "gpt-6.1-terra", OVERSEER_PROJECT_DIR: evidence },
      [evidence],
    );
    await expect(leaking.walled.exited).rejects.toThrow(
      `The ChatGPT access token was in ${join(evidence, "said.log")}`,
    );
    const [, claims, proof] = access.split(".");
    const said = await readFile(join(evidence, "said.log"), "utf8");
    expect(said).toStartWith("Bearer invented-head-");
    expect(said).not.toContain(claims!);
    expect(said).not.toContain(proof!);
    expect(said).toHaveLength(`Bearer ${access}\n`.length);
  },
  120_000,
);

test("the end of a sign-in is judged by the real clock, also where a scene shifts the date", async () => {
  const short = await signInFile(Date.now() + HOUR_MS);
  const long = await signInFile(Date.now() + 3 * HOUR_MS);
  const real = Date;
  try {
    shiftClock(-30 * 24 * HOUR_MS);
    await expect(walledSignIn(short.file)).rejects.toThrow("Nothing starts");
    shiftClock(30 * 24 * HOUR_MS);
    expect(await walledSignIn(long.file)).toBeDefined();
  } finally {
    globalThis.Date = real;
  }
});

test("what the runner copied out of a lab is looked through too, and no link leads out", async () => {
  const { file, access } = await signInFile();
  await walledSignIn(file);
  const [, claims, proof] = access.split(".");
  const run = await scratch(tmpdir(), "lab-run-");
  const outside = await scratch(tmpdir(), "lab-outside-");
  const copy = join(run, "typed", "private", "typed.json");
  await mkdir(dirname(copy), { recursive: true });
  await writeFile(join(outside, "kept"), access);
  await symlink(join(outside, "kept"), join(run, "typed", "link"));
  await symlink(outside, join(run, "typed", "folder"));

  await blankSignIns(run);

  // Twice in one file, and each time all of both parts.
  await writeFile(copy, `{"why":"Bearer ${access}","again":"${proof}"}`, { mode: 0o600 });
  await expect(blankSignIns(run)).rejects.toThrow(
    `The ChatGPT access token was in ${copy}. It is blanked there now.`,
  );
  expect(await readFile(copy, "utf8")).toBe(
    `{"why":"Bearer ${access.split(".")[0]}.${starred(claims!)}.${starred(proof!)}","again":"${starred(proof!)}"}`,
  );
  expect((await stat(copy)).mode & 0o777).toBe(0o600);
  expect(await readFile(join(outside, "kept"), "utf8")).toBe(access);
  await blankSignIns(run);
  expect(withoutSignIns(`refused ${access}`)).not.toContain(claims!);

  // One file that cannot be read does not end the scan, and is not passed over in silence.
  const shut = join(run, "a-shut");
  await writeFile(shut, access, { mode: 0o000 });
  await writeFile(copy, access);
  await expect(blankSignIns(run)).rejects.toThrow(
    `${copy}. Not all of ${run} could be scanned and blanked, so the access token may remain there.`,
  );
  expect(await readFile(copy, "utf8")).not.toContain(proof!);
});

test.skipIf(!canWall)(
  "a sign-in is blanked also in folders that the wall could not clean, and the run says so",
  async () => {
    const { file, access } = await signInFile();
    const [, claims, proof] = access.split(".");
    const home = await scratch(tmpdir(), "lab-wall-home-");
    const lab = await scratch("/var/tmp", "lab-wall-root-");
    const evidence = join(lab, "runs", "one", "private");
    const outside = await scratch(tmpdir(), "lab-outside-");
    await mkdir(evidence, { recursive: true });
    await writeFile(join(outside, "kept"), access);
    // It leaves the token in both folders, a link to a file outside that cannot be taken out, and
    // a folder that cannot be looked into.
    const leaves = `
      const fs = require("node:fs");
      const file = process.env.OVERSEER_BRAIN_CREDENTIALS;
      const { access } = JSON.parse(fs.readFileSync(file, "utf8"))["openai-codex"];
      const evidence = process.env.OVERSEER_PROJECT_DIR;
      fs.writeFileSync(evidence + "/said", access);
      fs.writeFileSync(process.env.HOME + "/said", access);
      fs.mkdirSync(evidence + "/held");
      fs.symlinkSync(${JSON.stringify(join(outside, "kept"))}, evidence + "/held/link");
      fs.chmodSync(evidence + "/held", 0o500);
      fs.mkdirSync(process.env.HOME + "/shut");
      fs.chmodSync(process.env.HOME + "/shut", 0);
    `;
    using spawn = spyOn(Bun, "spawn");
    const walled = await spawnWalled({
      command: ["bun", "--no-env-file", "-e", leaves],
      home,
      write: [evidence],
      env: {
        OVERSEER_BRAIN_CREDENTIALS: file,
        OVERSEER_BRAIN_MODEL: "gpt-6.1-terra",
        OVERSEER_PROJECT_DIR: evidence,
      },
      calls: [],
      serves: [],
      output: 2,
    });
    made.push(`${home}.unclean`);
    for (const [command] of spawn.mock.calls)
      for (const argument of command as unknown as string[])
        if (argument.endsWith("/rules.nft")) made.push(dirname(argument));
    const moved = [join(`${evidence}.unclean`, "said"), join(`${home}.unclean`, "said")];
    try {
      const failed = await walled.exited.then(
        () => undefined,
        (error: Error) => error,
      );
      expect(failed?.message).toContain("nothing in its folders is to be read");
      expect(failed?.message).toContain(`The ChatGPT access token was in ${moved.join(", ")}.`);
      expect(failed?.message).toContain("so the access token may remain there.");
      // The cleanup's own error stays with it.
      expect(failed?.cause).toMatchObject({ code: "EACCES" });
      for (const path of moved) {
        const left = await readFile(path, "utf8");
        expect(left).not.toContain(claims!);
        expect(left).not.toContain(proof!);
      }
      expect(await readFile(join(outside, "kept"), "utf8")).toBe(access);
    } finally {
      await chmod(join(`${home}.unclean`, "shut"), 0o700);
      await chmod(join(`${evidence}.unclean`, "held"), 0o700);
    }
  },
  120_000,
);

test.skipIf(!canWall)("a sign-in goes inside only for a run that may have it", async () => {
  const { file, expires } = await signInFile(Date.now() + HOUR_MS);
  const home = await scratch(tmpdir(), "lab-wall-home-");
  const start = (model: string | undefined, programTool?: boolean) =>
    spawnWalled({
      command: ["bun", "--version"],
      home,
      env: { OVERSEER_BRAIN_CREDENTIALS: file, OVERSEER_BRAIN_MODEL: model },
      calls: [],
      serves: [],
      output: 2,
      programTool,
    });
  // The refusals hold whether or not this machine has the program tool installed.
  const kept = process.env.SKY_CUA_ROOT;
  process.env.SKY_CUA_ROOT = join(home, "no-program-tool");
  try {
    await expect(start(undefined)).rejects.toThrow("names its model");
    await expect(start("gpt-6.1-terra", true)).rejects.toThrow("never goes with a ChatGPT sign-in");
    await expect(start("gpt-6.1-terra")).rejects.toThrow(
      `good until ${new Date(expires).toISOString()}`,
    );
  } finally {
    if (kept === undefined) delete process.env.SKY_CUA_ROOT;
    else process.env.SKY_CUA_ROOT = kept;
  }
});
