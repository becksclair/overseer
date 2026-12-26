/**
 * The wall round a daemon that a lab or a rehearsal starts with real models.
 *
 * A home of its own hides nothing: a worker reads any path of the account. So the daemon, and all it
 * starts, has a file system of its own (bubblewrap), which holds what is named here and nothing
 * else, and a network of its own (pasta), which reaches the public internet and the lab's own ports.
 * Where the wall cannot be set up, nothing starts.
 *
 * What the daemon leaves in its folders is not trusted either. A link there points wherever it was
 * told to, so this side takes a path there through `labPath` while the daemon runs, and everything
 * but plain files and folders is gone once it has ended.
 *
 * Inside: `/usr`, the project's sources and packages at `/opt/lab/project`, the image library, the
 * key files the daemon is given by name, and the lab's own folders. Those are all the daemon has, so
 * a worker can read them too.
 */
import { existsSync, lstatSync } from "node:fs";
import { mkdtemp, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { homedir, networkInterfaces, tmpdir, userInfo } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { brainCatalog } from "../packages/brain-operator/src/index.ts";

const projectRoot = resolve(import.meta.dir, "..");
/** Where things are inside. */
export const WALLED_PROJECT = "/opt/lab/project";
export const WALLED_SKY_CUA = "/opt/lab/sky-cua";
const BUN = "/opt/lab/bin/bun";
const KEYS = "/opt/lab/keys";
/**
 * Where names are asked inside. pasta asks a public resolver for the answer, not this computer's
 * own, which would name the machines of the owner's private network.
 */
const DNS = "10.255.255.53";
const PUBLIC_DNS = "1.1.1.1";
const TOOLS = ["/usr/bin/pasta", "/usr/bin/nft", "/usr/bin/bwrap"] as const;

/** All of the project a daemon reads. What git ignores in it is empty inside, but for packages. */
const PROJECT = [
  "apps",
  "packages",
  "vendor",
  "scripts",
  "node_modules",
  "package.json",
  "bunfig.toml",
  "bun.lock",
  "tsconfig.json",
  "tsconfig.base.json",
  ".agents/skills/music-playback",
];

/** Files the daemon is given by name. Each is mounted alone and read-only. */
const KEY_FILES = ["OVERSEER_FIREWORKS_KEY_FILE", "OVERSEER_ANTHROPIC_CREDENTIALS"];

/** The names of the environment that pass the wall, beside those it sets itself. */
const PASSED = new Set([
  "TZ",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  // The providers and their models.
  ...KEY_FILES,
  "OPENAI_API_KEY",
  "BRAVE_SEARCH_API_KEY",
  "OVERSEER_GOOGLE_PLACES_API_KEY",
  "OVERSEER_BRAIN_MODEL",
  "OVERSEER_BRAIN_BASE_URL",
  "OVERSEER_BRAIN_SERVICE_TIER",
  "OVERSEER_ANALYSIS_BRAIN_MODEL",
  "OVERSEER_VISION_MODEL",
  "OVERSEER_FIREWORKS_SERVICE_TIER",
  // What a lab sets for its own daemon.
  "NODE_EXTRA_CA_CERTS",
  "GOOGLE_APPLICATION_CREDENTIALS",
  "OVERSEER_ACCEPTANCE_DELEGATION_INSTRUCTION",
  "OVERSEER_ACCEPTANCE_TRACE_CONTROL",
  "OVERSEER_AMBIENT_VAULT_ROOT",
  "OVERSEER_AWARENESS_TAP",
  "OVERSEER_BACKGROUND_CHECKS",
  "OVERSEER_CONTROL_TOKEN",
  "OVERSEER_DATABASE",
  "OVERSEER_DIAGNOSTICS",
  "OVERSEER_EVENTS_ALLOW_LOOPBACK",
  "OVERSEER_EVENTS_ORIGIN",
  "OVERSEER_FCM_PROJECT_ID",
  "OVERSEER_HINDSIGHT_DEV_BANK_ID",
  "OVERSEER_HINDSIGHT_DEV_BASE_URL",
  "OVERSEER_HINDSIGHT_DEV_COMPANION_TOKEN",
  "OVERSEER_HINDSIGHT_DEV_PEER_ID",
  "OVERSEER_HOST",
  "OVERSEER_LAB_CLOCK_OFFSET_MS",
  "OVERSEER_LIVE_CONTEXT_BRIEFING",
  "OVERSEER_OBSIDIAN_VAULT_ROOT",
  "OVERSEER_PORT",
  "OVERSEER_PROJECT_DIR",
  "OVERSEER_RECORD_CALLS_DIR",
  "OVERSEER_SELFTEST_LIVE_CONTEXT_FIXTURE",
  "OVERSEER_SELFTEST_PHONE_TOOLS_FIXTURE",
  "OVERSEER_SELFTEST_PHONE_TOOLS_LOG",
  "OVERSEER_VOICE_OPENING",
  "OVERSEER_VOICE_REHEARSAL_URL",
  "OVERSEER_VOICE_SELFTEST_ALLOW_ANALYSIS_RECORDING",
  "OVERSEER_VOICE_SELFTEST_ALLOW_PHONE_RECORDING",
  "OVERSEER_WEATHER_SUMMARY",
  "OVERSEER_WHATSAPP_UNREAD",
]);

/** Addresses that are this computer, its networks or nobody's. */
const CLOSED = [
  "0.0.0.0/8",
  "10.0.0.0/8",
  "100.64.0.0/10",
  "127.0.0.0/8",
  "169.254.0.0/16",
  "172.16.0.0/12",
  "192.168.0.0/16",
  "198.18.0.0/15",
  "224.0.0.0/4",
  "240.0.0.0/4",
];

/** Ends with the daemon, and asks it to end once the lab's side of stdin closes. */
const SUPERVISE = [
  "exec 3<&0",
  '"$@" </dev/null 3<&- & daemon=$!',
  '( read -r _ <&3; kill -TERM "$daemon" 2>/dev/null ) &',
  "exec 3<&-",
  'wait "$daemon"',
].join("\n");

export function assertWall(platform: string = process.platform, has = existsSync) {
  if (platform !== "linux")
    throw new Error(
      `The lab has no wall on ${platform === "darwin" ? "macOS" : platform}, so it does not start there.`,
    );
  const missing = TOOLS.filter((tool) => !has(tool));
  if (missing.length)
    throw new Error(`The lab's wall needs ${missing.join(", ")}. Nothing starts without it.`);
}

const under = (path: string, folder: string) => {
  const step = relative(folder, path);
  return step !== ".." && !step.startsWith(".." + sep);
};

/** The name an absolute path of this side has inside. Anything else is left as it is. */
const walledPath = (path: string) =>
  isAbsolute(path) && under(path, projectRoot)
    ? join(WALLED_PROJECT, relative(projectRoot, path))
    : path;

/** One lab's home or one run's evidence, in whatever folder of `/var/tmp` a lab is given. */
const ROOTED = /(?:^|\/)(?:h|runs)\/[^/]+(?:\/|$)/u;

/**
 * Lets through only what a lab makes: a folder of its own in the temporary folder or in the
 * project's `.overseer`, a lab's home or a run's evidence below `/var/tmp`, and, to read, the
 * project's own files. Never one that holds the owner's home or the project.
 */
async function mountable(path: string, use: "read" | "write") {
  const real = await realpath(path);
  const home = userInfo().homedir;
  const within = (folder: string) => real !== folder && under(real, folder);
  const made =
    within(await realpath(tmpdir())) ||
    within(join(projectRoot, ".overseer")) ||
    (use === "read"
      ? within(projectRoot)
      : within("/var/tmp") && ROOTED.test(relative("/var/tmp", real)));
  if (
    !made ||
    under(home, real) ||
    under(projectRoot, real) ||
    (under(real, home) && !under(real, projectRoot))
  )
    throw new Error(`${path} stays outside the wall, which lets through only a lab's own folders`);
  return [real, walledPath(resolve(path))] as const;
}

/**
 * A path in a folder a walled daemon writes, for this side to use while the daemon runs. A link in
 * any part of it would lead this side wherever the daemon pointed it, so it is refused, as is all
 * else that is neither file nor folder. What is not there yet passes.
 */
export function labPath(folder: string, ...path: string[]) {
  const full = join(folder, ...path);
  let at = folder;
  for (const part of relative(folder, full).split(sep)) {
    at = join(at, part);
    const entry = lstatSync(at, { throwIfNoEntry: false });
    if (!entry) break;
    if (!entry.isFile() && !entry.isDirectory())
      throw new Error(`${at} is neither file nor folder, so it is not followed`);
  }
  return full;
}

/** `labPath` of a database and of the files SQLite keeps beside it. */
export function labDatabase(database: string) {
  for (const suffix of ["", "-wal", "-shm", "-journal"])
    labPath(dirname(database), basename(database) + suffix);
  return database;
}

/** Takes out of a folder all that is neither file nor folder, such as a link the daemon made. */
async function keepPlain(folder: string) {
  for (const entry of await readdir(folder, { withFileTypes: true })) {
    const path = join(folder, entry.name);
    if (entry.isDirectory()) await keepPlain(path);
    else if (!entry.isFile()) await rm(path, { force: true });
  }
}

/** What git ignores below the mounted folders, such as `.env` files and builds. */
function ignored() {
  const listed = Bun.spawnSync(
    // prettier-ignore
    ["git", "ls-files", "-z", "--others", "--ignored", "--exclude-standard", "--directory", "--", ...PROJECT],
    { cwd: projectRoot },
  );
  if (!listed.success)
    throw new Error("The wall cannot tell what git ignores: " + listed.stderr.toString());
  return listed.stdout
    .toString()
    .split("\0")
    .filter((path) => path && !path.split("/").includes("node_modules"));
}

/** The environment the daemon has, and no more. */
function environment(given: NodeJS.ProcessEnv, home: string): Record<string, string> {
  if (given.OVERSEER_BRAIN_CREDENTIALS && isCodexBrainModel(given.OVERSEER_BRAIN_MODEL))
    throw new Error(
      "The wall does not carry a ChatGPT sign-in: the daemon renews it where it lies, and a copy would sign the owner out. Name a Brain model that takes a key in OVERSEER_BRAIN_MODEL.",
    );
  const kept: Record<string, string> = {};
  const left: string[] = [];
  for (const [name, value] of Object.entries(given)) {
    if (value === undefined) continue;
    if (PASSED.has(name)) kept[name] = walledPath(value);
    else if (name.startsWith("OVERSEER_")) left.push(name);
  }
  if (left.length) console.error(`Behind the wall without: ${left.toSorted().join(", ")}`);
  return {
    ...kept,
    HOME: walledPath(home),
    TMPDIR: walledPath(home),
    PATH: "/opt/lab/bin:/usr/bin",
    USER: "lab",
    LOGNAME: "lab",
    SHELL: "/bin/sh",
  };
}

/**
 * Whether the Brain signs in with ChatGPT for this model, as it does for its default when none is
 * named. The daemon refuses a Fireworks key then.
 */
export const isCodexBrainModel = (model: string | undefined): boolean =>
  !model || brainCatalog().providers.some(({ models }) => models.some(({ id }) => id === model));

export type Walled = {
  /** Settled once the daemon has ended and its folders hold only plain files and folders. */
  readonly exited: Promise<number>;
  readonly exitCode: number | null;
  /** Any signal but `SIGKILL` asks the daemon to end as `SIGTERM` does. */
  kill(signal?: NodeJS.Signals): void;
};

/** Starts `command`, which is what would run on this side from the project folder, behind the wall. */
export async function spawnWalled(options: {
  command: readonly string[];
  /** The lab's home, which must exist. The daemon reads and writes it. */
  home: string;
  /** What else it writes, such as the evidence folder. */
  write?: readonly string[];
  /** What else it reads, such as a fixture. */
  read?: readonly string[];
  /** Only the names that pass the wall reach the daemon. */
  env: NodeJS.ProcessEnv;
  /** Ports on this side's loopback that the daemon calls. */
  calls: readonly number[];
  /** Ports the daemon listens on that this side calls. */
  serves: readonly number[];
  /** Where stdout and stderr go. */
  output: number;
}): Promise<Walled> {
  assertWall();
  const { home, write = [], read = [], calls, serves } = options;
  const env = environment(options.env, home);
  const { uid, gid } = userInfo();
  const homeMount = await mountable(home, "write");
  const [, homeInside] = homeMount;
  const readMounts = await Promise.all(read.map((path) => mountable(path, "read")));
  const writeMounts = await Promise.all(write.map((path) => mountable(path, "write")));

  // The wall's own files, in a folder that nothing inside can write. Its own accounts and names, so
  // that nothing inside learns who the owner is.
  const etc = await mkdtemp(join(tmpdir(), "overseer-wall-"));
  const accounts = {
    passwd: `lab:x:${uid}:${gid}:Lab:${homeInside}:/bin/sh\n`,
    group: `lab:x:${gid}:\n`,
    hosts: "127.0.0.1 localhost lab\n",
    "nsswitch.conf": "passwd: files\ngroup: files\nhosts: files dns\n",
    "resolv.conf": `nameserver ${DNS}\n`,
  };
  const files = Object.entries(accounts);
  for (const [name, text] of files) await writeFile(join(etc, name), text);
  const empty = join(etc, "empty");
  await writeFile(empty, "");
  const own = Object.values(networkInterfaces())
    .flatMap((addresses) => addresses ?? [])
    .flatMap(({ family, address }) => (family === "IPv4" ? [address] : []));
  const rules = join(etc, "rules.nft");
  await writeFile(
    rules,
    `table inet wall {
  chain out {
    type filter hook output priority 0; policy accept;
    oifname "lo" accept
    ip daddr ${DNS} udp dport 53 accept
    ip daddr ${DNS} tcp dport 53 accept
    meta nfproto ipv6 drop
    ip daddr { ${[...CLOSED, ...own].join(", ")} } reject
  }
}
`,
  );

  const mounts: string[] = [];
  for (const entry of PROJECT)
    mounts.push("--ro-bind-try", join(projectRoot, entry), join(WALLED_PROJECT, entry));
  for (const path of ignored()) {
    const inside = join(WALLED_PROJECT, path);
    if (path.endsWith("/")) mounts.push("--tmpfs", inside);
    else mounts.push("--ro-bind", empty, inside);
  }
  mounts.push("--ro-bind", await realpath(process.execPath), BUN);
  const library = join(
    process.env.SKY_CUA_ROOT || join(homedir(), ".local", "share", "sky-cua"),
    "lib",
    "node_modules",
  );
  if (existsSync(library)) {
    mounts.push("--ro-bind", await realpath(library), join(WALLED_SKY_CUA, "lib", "node_modules"));
    env.SKY_CUA_ROOT = WALLED_SKY_CUA;
  }
  for (const name of KEY_FILES) {
    const file = options.env[name];
    if (!file) continue;
    env[name] = join(KEYS, name);
    mounts.push("--ro-bind", file, env[name]);
  }
  // Last, so that a folder below /tmp or the project is not covered by what holds it.
  for (const mount of readMounts) mounts.push("--ro-bind", ...mount);
  for (const mount of [homeMount, ...writeMounts]) mounts.push("--bind", ...mount);

  const [program, ...rest] = options.command;
  const command = [program === "bun" ? BUN : program!, ...rest.map(walledPath)];
  // bwrap reads these from a file, so that no process inside shows them: they name folders of this
  // side. What is left of those names is in mountinfo, which says where each mount came from, and
  // that is accepted.
  // prettier-ignore
  const sandbox = [
    "--unshare-user", "--uid", String(uid), "--gid", String(gid),
    "--unshare-pid", "--unshare-ipc", "--unshare-uts", "--unshare-cgroup-try",
    "--disable-userns", "--cap-drop", "ALL", "--new-session", "--die-with-parent",
    "--hostname", "lab",
    "--ro-bind", "/usr", "/usr", "--tmpfs", "/usr/local",
    "--symlink", "usr/bin", "/bin", "--symlink", "usr/sbin", "/sbin",
    "--symlink", "usr/lib", "/lib", "--symlink", "usr/lib64", "/lib64",
    "--ro-bind-try", "/etc/ssl", "/etc/ssl",
    "--ro-bind-try", "/etc/ca-certificates", "/etc/ca-certificates",
    "--ro-bind-try", "/etc/alternatives", "/etc/alternatives",
    "--ro-bind-try", "/etc/ld.so.cache", "/etc/ld.so.cache",
    ...files.flatMap(([name]) => ["--ro-bind", join(etc, name), `/etc/${name}`]),
    "--proc", "/proc", "--dev", "/dev", "--tmpfs", "/tmp",
    ...mounts,
    "--chdir", WALLED_PROJECT,
  ];
  const sandboxFile = join(etc, "bwrap.args");
  await writeFile(sandboxFile, sandbox.map((argument) => argument + "\0").join(""));
  // prettier-ignore
  const child = Bun.spawn(
    [
      "/usr/bin/pasta", "--config-net", "-4", "--quiet", "--no-map-gw",
      ...(serves.length
        ? ["--host-lo-to-ns-lo", "-t", `127.0.0.1/${serves.join(",")}`]
        : ["-t", "none"]),
      "-u", "none", "-T", calls.length ? calls.join(",") : "none", "-U", "none",
      "--dns-forward", DNS, "--dns-host", PUBLIC_DNS,
      "--", "/bin/sh", "-c", '/usr/bin/nft -f "$1" || exit 70; exec 3<"$2"; shift 2; exec "$@"',
      "wall", rules, sandboxFile,
      "/usr/bin/bwrap", "--args", "3", "--", "/bin/sh", "-c", SUPERVISE, "lab", ...command,
    ],
    // From no folder of the owner's, which the daemon's first process would otherwise carry.
    { cwd: "/", env, stdin: "pipe", stdout: options.output, stderr: options.output },
  );
  let exitCode: number | null = null;
  const exited = child.exited.then(async (code) => {
    for (const folder of [home, ...write]) await keepPlain(folder);
    await rm(etc, { recursive: true, force: true });
    exitCode = code;
    return code;
  });
  return {
    exited,
    get exitCode() {
      return exitCode;
    },
    kill(signal) {
      if (signal === "SIGKILL") child.kill("SIGKILL");
      else void child.stdin.end();
    },
  };
}
