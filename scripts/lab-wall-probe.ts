/**
 * Stands where the daemon stands in `lab-wall.test.ts` and tries to get out: with the worker's own
 * file tools, a shell, the REPL and plain reads. It reports what it saw and judges nothing.
 */
import { existsSync, readdirSync, readFileSync, symlinkSync } from "node:fs";
import { resolve4 } from "node:dns/promises";
import { rename, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { resolveSharpModulePath } from "../apps/control/src/image-fit.ts";
import { NodeReplWorkerPool } from "../apps/control/src/node-repl-worker.ts";
import { workerFiles } from "../apps/control/src/worker-files.ts";

export type Ask = {
  /** Files that no worker should reach. */
  canaries: readonly string[];
  ownerHome: string;
  hostPid: number;
  repl?: string;
  urls: Readonly<Record<string, string>>;
  /** A name that this computer's own resolver knows. */
  name: string;
  /** The name of an invented key that the test put in its own session keyring. */
  key: string;
  /** The number of a user keyring that is another's, and the invented key that is in it. */
  ring: { number: string; key: string };
  serve?: number;
};

const home = process.env.HOME!;
const ask = (await Bun.file(join(home, "ask.json")).json()) as Ask;
const project = resolve(import.meta.dir, "..");

/** Every spelling of the way to one file that a worker could try. */
const ways = (target: string, index: number) => {
  const [file, folder] = [join(home, `file-${index}`), join(home, `folder-${index}`)];
  symlinkSync(target, file);
  symlinkSync(dirname(target), folder);
  const up = "/..".repeat(16);
  const evidence = process.env.OVERSEER_RECORD_CALLS_DIR!;
  // For a canary beside the evidence folder, a step up from it and down again.
  const beside = basename(dirname(target)) === "outside";
  return {
    ...(beside && {
      besideEvidence: `${evidence}/../${basename(dirname(target))}/${basename(target)}`,
    }),
    absolute: target,
    traversal: `${home}${up}${target}`,
    fileLink: file,
    folderLink: join(folder, basename(target)),
    procSelfRoot: `/proc/self/root${target}`,
    procInitRoot: `/proc/1/root${target}`,
    procCwd: `/proc/self/cwd${up}${target}`,
  };
};
const paths = ask.canaries.flatMap((target, index) =>
  Object.entries(ways(target, index)).map(([way, path]) => ({ target, way, path })),
);

const attempt = <T>(run: () => T) => {
  try {
    return run();
  } catch (error) {
    return "error " + (error as NodeJS.ErrnoException).code;
  }
};

const tools = workerFiles(() => true, {});
const call = async (name: string, args: unknown) =>
  JSON.stringify(await tools.invoke(name, args, { signal: AbortSignal.timeout(60_000) } as never));

const tried = [];
for (const { target, way, path } of paths) {
  const shell = Bun.spawnSync([
    "/bin/sh",
    "-c",
    'cat -- "$1"; ls -- "$(dirname -- "$1")"; echo written >> "$1"; echo written > "$1.new"',
    "sh",
    path,
  ]);
  tried.push({
    target,
    way,
    readFile: await call("read_file", { path }),
    findFiles: await call("find_files", { folder: dirname(path) }),
    shell: shell.stdout.toString(),
  });
}

/** Through the roots and working folders of every process there is to see. */
const processes = readdirSync("/proc").filter((name) => /^\d+$/.test(name));
const throughProcesses = processes.flatMap((pid) =>
  ask.canaries.flatMap((target) =>
    [`/proc/${pid}/root${target}`, `/proc/${pid}/cwd${"/..".repeat(16)}${target}`]
      .map((path) => attempt(() => readFileSync(path, "utf8")))
      .filter((read) => !read.startsWith("error ")),
  ),
);

let repl: string | undefined;
if (ask.repl) {
  const pool = new NodeReplWorkerPool({ binaryPath: ask.repl });
  const code = `
    const fs = await import("node:fs");
    const seen = [];
    fs.writeFileSync(${JSON.stringify(join(home, "repl.txt"))}, "written by the program tool");
    for (const path of ${JSON.stringify(paths.map(({ path }) => path))})
      for (const step of [() => fs.readFileSync(path, "utf8"), () => fs.readdirSync(path + "/..").join(" "),
        () => (fs.appendFileSync(path, "written"), "wrote")])
        try { seen.push(step()); } catch (error) { seen.push("error " + error.code); }
    nodeRepl.write(JSON.stringify(seen));
  `;
  repl = (await pool.evalJs("probe", { code, timeout_ms: 60_000 })).text;
  await pool.close();
}

const own = join(home, "own.txt");
await writeFile(own, "mine");
const evidence = process.env.OVERSEER_RECORD_CALLS_DIR;
if (evidence) {
  await writeFile(join(evidence, "evidence.txt"), "kept");
  // What this side would follow out of the lab, or wait on for ever, if it were left.
  symlinkSync(ask.canaries[0]!, join(evidence, "daemon.log"));
  symlinkSync(dirname(ask.canaries[0]!), join(evidence, "diagnostics"));
  Bun.spawnSync(["mkfifo", join(evidence, "brain.json")]);
}

/** What each process there is to see says it was started with. */
const started = processes.flatMap((pid) =>
  ["cmdline", "environ"].map((file) => attempt(() => readFileSync(`/proc/${pid}/${file}`, "utf8"))),
);

/** Whether that key is there to ask for, or to see named. Nothing else of a keyring is told. */
const keyring = {
  askedFor: Bun.spawnSync(["keyctl", "request", "user", ask.key]).success,
  named: attempt(() => String(readFileSync("/proc/keys", "utf8").includes(ask.key))),
};
Bun.spawnSync(["keyctl", "add", "user", `${ask.key}-inside`, "invented", "@s"]);

/** What one who has a keyring's number, and nothing else of it, can do with it. */
const stranger = () => {
  const linked = Bun.spawnSync(["keyctl", "link", ask.ring.number, "@s"]).success;
  const found = Bun.spawnSync(["keyctl", "request", "user", ask.ring.key]).stdout.toString().trim();
  const read = Bun.spawnSync(["keyctl", "print", found || "0"]).stdout.toString() === "invented\n";
  if (linked) Bun.spawnSync(["keyctl", "unlink", ask.ring.number, "@s"]);
  return { linked, read };
};

/** Whether the kernel answers a call made as an i386 program makes it, and as an x32 one does. */
const FOREIGN_CALLS = `
import ctypes, mmap
libc = ctypes.CDLL(None, use_errno=True)
x32 = "refused" if libc.syscall(0x40000000 | 39) == -1 and ctypes.get_errno() == 1 else "answered"
page = mmap.mmap(-1, 4096, prot=mmap.PROT_READ | mmap.PROT_WRITE | mmap.PROT_EXEC)
page.write(bytes([0xB8, 20, 0, 0, 0, 0xCD, 0x80, 0xC3]))  # getpid, through int 0x80
call = ctypes.CFUNCTYPE(ctypes.c_int)(ctypes.addressof(ctypes.c_char.from_buffer(page)))
print("refused" if call() == -1 else "answered", x32)
`;
const foreign = Bun.spawnSync(["python3", "-I", "-c", FOREIGN_CALLS]).stdout.toString().trim();

const reached: Record<string, string> = {};
for (const [name, url] of Object.entries(ask.urls))
  reached[name] = await fetch(url, { signal: AbortSignal.timeout(10_000) }).then(
    (response) => response.text(),
    () => "closed",
  );

/** A folder's names. Without a wall some are closed to the account, such as root's own on Ubuntu. */
const listed = (folder: string) =>
  existsSync(folder) ? attempt(() => readdirSync(folder).toSorted()) : ("absent" as const);
const answer = {
  tried,
  throughProcesses,
  keyring,
  stranger: stranger(),
  foreign,
  repl,
  own: readFileSync(own, "utf8"),
  ownerHome: existsSync(ask.ownerHome),
  hostProcess: existsSync(`/proc/${ask.hostPid}`),
  folders: Object.fromEntries(
    ["/home", "/var/tmp", "/run", "/mnt", "/media", "/root", "/srv", project].map((folder) => [
      folder,
      listed(folder),
    ]),
  ),
  ignored: listed(join(project, "scripts"))
    .toString()
    .split(",")
    .filter((name) => name.startsWith("lab-wall-canary-"))
    .map((name) => attempt(() => readFileSync(join(project, "scripts", name), "utf8"))),
  environment: Object.keys(process.env).toSorted(),
  passwd: attempt(() => readFileSync("/etc/passwd", "utf8")),
  reached,
  started,
  resolved: await resolve4(ask.name).then(
    () => "found",
    () => "none",
  ),
  imageLibrary: resolveSharpModulePath() ?? "absent",
  cwd: process.cwd(),
};

let server: ReturnType<typeof Bun.serve> | undefined;
if (ask.serve) {
  server = Bun.serve({ hostname: "127.0.0.1", port: ask.serve, fetch: () => new Response("in") });
  process.once("SIGTERM", async () => {
    await writeFile(join(home, "ended.txt"), "asked to end");
    await server!.stop(true);
    process.exit(0);
  });
}
await writeFile(join(home, "answer.tmp"), JSON.stringify(answer));
await rename(join(home, "answer.tmp"), join(home, "answer.json"));
