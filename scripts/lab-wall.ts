/**
 * The wall round a daemon that a lab or a rehearsal starts with real models.
 *
 * A home of its own hides nothing: a worker reads any path of the account. So the daemon, and all it
 * starts, has a file system of its own (bubblewrap), which holds what is named here and nothing
 * else, a network of its own (pasta), which reaches the public internet and the lab's own ports, and
 * a session keyring of its own (keyctl). The kernel's key calls fail inside. Where the wall cannot
 * be set up, nothing starts.
 *
 * What the daemon leaves in its folders is not trusted either. A link there points wherever it was
 * told to, so while the daemon runs this side opens what is there through `labOpen` and the helpers
 * beside it. Once the daemon has ended and nothing is left inside, everything but plain files and
 * folders is taken out. Where that fails, the folders are set aside, and nothing reads them but to
 * blank a sign-in there.
 *
 * Inside: `/usr`, the project's sources and packages at `/opt/lab/project`, the image library, the
 * key files the daemon is given by name, and the lab's own folders. Those are all the daemon has, so
 * a worker can read them too.
 *
 * A run on a ChatGPT model also has a copy of the sign-in that cannot renew it (`walledSignIn`). Its
 * access token is blanked wherever the run kept it: in the daemon's folders once it has ended, and
 * in what this side copied out of them when the runner asks (`blankSignIns`).
 */
import { Database, constants as sqlite } from "bun:sqlite";
import { constants, existsSync, lstatSync, realpathSync } from "node:fs";
import {
  type FileHandle,
  lstat,
  mkdir,
  mkdtemp,
  open,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { homedir, networkInterfaces, tmpdir, userInfo } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { brainCatalog } from "../packages/brain-operator/src/index.ts";
import { realNow } from "./lab-clock.ts";

const projectRoot = resolve(import.meta.dir, "..");
/** Where things are inside. */
export const WALLED_PROJECT = "/opt/lab/project";
export const WALLED_SKY_CUA = "/opt/lab/sky-cua";
const BUN = "/opt/lab/bin/bun";
const KEYS = "/opt/lab/keys";
const SIGN_IN = `${KEYS}/brain-credentials.json`;
/** Stands where the token that renews a sign-in would, and is none. */
const NO_REFRESH = "none-a-lab-cannot-renew-a-sign-in";
/** Who renews a ChatGPT sign-in. Where a copy of one is inside, the name leads nowhere. */
const RENEWS_AT = "auth.openai.com";
/** As long as a run may take, and what is left over. The daemon renews with 5 minutes left. */
const RUN_MS = 2 * 60 * 60_000;
const SPARE_MS = 10 * 60_000;
/**
 * Where names are asked inside. pasta asks a public resolver for the answer, not this computer's
 * own, which would name the machines of the owner's private network.
 */
const DNS = "10.255.255.53";
const PUBLIC_DNS = "1.1.1.1";
// nft is where Debian has it, and a system with one folder for both has it under that name too.
const TOOLS = ["/usr/bin/keyctl", "/usr/bin/pasta", "/usr/sbin/nft", "/usr/bin/bwrap"] as const;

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
  "OVERSEER_CHAT_LANE",
  "OVERSEER_CHAT_MODEL",
  "OVERSEER_CHAT_EFFORT",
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
  "OVERSEER_HINDSIGHT_DEV_CAPTURE",
  "OVERSEER_HINDSIGHT_DEV_CAPTURE_TOKEN",
  "OVERSEER_HINDSIGHT_DEV_COMPANION_TOKEN",
  "OVERSEER_HINDSIGHT_DEV_PEER_ID",
  "OVERSEER_HOST",
  "OVERSEER_LAB_CLOCK_OFFSET_MS",
  "OVERSEER_LAB_PLACES_URL",
  "OVERSEER_LAB_PUSH_URL",
  "OVERSEER_LAB_REFUSES_CLAUDE",
  "OVERSEER_LAB_SPEND_URL",
  "OVERSEER_LIVE_CONTEXT_BRIEFING",
  "OVERSEER_OBJECTIVES",
  "OVERSEER_OBSIDIAN_VAULT_ROOT",
  "OVERSEER_PORT",
  "OVERSEER_PROJECT_DIR",
  "OVERSEER_RECORD_CALLS_DIR",
  "OVERSEER_REHEARSAL_WITHOUT_MENU_READER",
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

/**
 * A seccomp filter that fails `add_key`, `request_key` and `keyctl`, and every call made as an i386 or
 * x32 program makes it, which would name them otherwise. Keys are neither files nor held by a
 * namespace: who has the number of the account's user keyring can link it and read what is in it.
 * Each line is `code`, `jt`, `jf` and `k` of the kernel's `struct sock_filter`, with the call numbers
 * of x86_64.
 */
const NO_KEY_CALLS = [
  [0x20, 0, 0, 4], // Load the architecture.
  [0x15, 0, 5, 0xc000003e], // Fail if it is not x86_64.
  [0x20, 0, 0, 0], // Load the number of the call.
  [0x35, 3, 0, 0x40000000], // Fail an x32 call.
  [0x35, 0, 1, 248], // Allow a number below add_key.
  [0x35, 0, 1, 251], // Allow one above keyctl, and fail add_key, request_key and keyctl.
  [0x06, 0, 0, 0x7fff0000], // Allow.
  [0x06, 0, 0, 0x00050001], // Fail with EPERM.
] as const;

/** The filter as the kernel reads it. */
function filterBytes() {
  const bytes = Buffer.alloc(NO_KEY_CALLS.length * 8);
  for (const [line, [code, jt, jf, k]] of NO_KEY_CALLS.entries()) {
    bytes.writeUInt16LE(code, line * 8);
    bytes.writeUInt8(jt, line * 8 + 2);
    bytes.writeUInt8(jf, line * 8 + 3);
    bytes.writeUInt32LE(k, line * 8 + 4);
  }
  return bytes;
}

/**
 * How long a daemon that was asked to end has before all of its wall is killed. It is longer than
 * any caller waits before it kills the daemon itself.
 */
const PATIENCE_SECONDS = 10;

/**
 * Sets the network's rules and becomes bwrap. It leaves a watcher beside bwrap, where nothing inside
 * can end it: once the lab's side of stdin has closed, also because the lab was killed, the daemon
 * has that long, and then the watcher ends everything.
 */
const OUTSIDE = [
  '/usr/sbin/nft -f "$1" || exit 70',
  // To the watcher, -1 is every process of the namespace it is in. Only the first process of a
  // namespace of pasta's own may leave one that says it.
  '[ "$$" = 1 ] || exit 71',
  // A sign-in is the first line of stdin, so that it lies in no file on this side. bwrap reads it
  // from 6.
  'if [ "$4" = sign-in ]; then',
  "IFS= read -r line || exit 72",
  "exec 6<<END",
  "$line",
  "END",
  "unset line",
  "fi",
  // bwrap reads its arguments from 3 and the filter from 5.
  'exec 3<"$2" 5<"$3" 4<&0',
  "shift 4",
  `( exec 3<&- 5<&- 6<&-; read -r _ <&4; sleep ${PATIENCE_SECONDS}; kill -KILL -1 ) >/dev/null 2>&1 &`,
  "exec 4<&-",
  'exec "$@"',
].join("\n");

/** Ends with the daemon, and asks it to end once the lab's side of stdin closes. */
const SUPERVISE = [
  "exec 3<&0",
  '"$@" </dev/null 3<&- & daemon=$!',
  '( read -r _ <&3; kill -TERM "$daemon" 2>/dev/null ) &',
  "exec 3<&-",
  'wait "$daemon"',
].join("\n");

export function assertWall(
  platform: string = process.platform,
  has = existsSync,
  arch: string = process.arch,
) {
  if (platform !== "linux")
    throw new Error(
      `The lab has no wall on ${platform === "darwin" ? "macOS" : platform}, so it does not start there.`,
    );
  if (arch !== "x64")
    throw new Error(`The lab's wall knows the kernel's calls of x86_64 only, not of ${arch}.`);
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

const notFollowed = (at: string, cause?: unknown) =>
  new Error(`${at} is a link or no plain file or folder, so it is not followed`, { cause });

/** What the kernel opens as `name` in the folder a handle holds, as openat(2) would. */
const held = (folder: FileHandle, name: string) => `/proc/self/fd/${folder.fd}/${name}`;

const unless = (code: string) => (error: NodeJS.ErrnoException) => {
  if (error.code !== code) throw error;
  return undefined;
};

async function follow(folder: FileHandle, name: string, at: string, flags: number, mode?: number) {
  try {
    // Without waiting, so that a pipe cannot hold this side up.
    const careful = flags | constants.O_NOFOLLOW | constants.O_NONBLOCK;
    return await open(held(folder, name), careful, mode);
  } catch (error) {
    const { code = "" } = error as NodeJS.ErrnoException;
    if (["ELOOP", "ENOTDIR", "ENXIO"].includes(code)) throw notFollowed(at, error);
    throw error;
  }
}

/**
 * The handle of the folder that `path` names something in, and that name. Each part is opened from
 * the handle of the one before, following no link, so nothing the daemon puts or swaps in under a
 * name leads this side elsewhere. `folder` is one the daemon cannot swap: a folder the wall was
 * given, or one the daemon does not write.
 */
async function holder(folder: string, path: string, make = false) {
  const parts = relative(folder, join(folder, path)).split(sep);
  const name = parts.pop()!;
  if (!name || name === ".." || parts[0] === "..")
    throw new Error(`${path} names nothing in ${folder}`);
  let at = await open(folder, constants.O_RDONLY | constants.O_DIRECTORY);
  try {
    for (const [index, part] of parts.entries()) {
      if (make) await mkdir(held(at, part)).catch(unless("EEXIST"));
      const full = join(folder, ...parts.slice(0, index + 1));
      const next = await follow(at, part, full, constants.O_RDONLY | constants.O_DIRECTORY);
      await at.close();
      at = next;
    }
  } catch (error) {
    await at.close();
    throw error;
  }
  return { at, name, full: join(folder, path) };
}

/** Opens a plain file in a walled daemon's folder. */
export async function labOpen(folder: string, path: string, flags: number, mode?: number) {
  const { at, name, full } = await holder(folder, path);
  await using parent = at;
  const file = await follow(parent, name, full, flags, mode);
  if ((await file.stat()).isFile()) return file;
  await file.close();
  throw notFollowed(full);
}

export async function labRead(folder: string, path: string) {
  await using file = await labOpen(folder, path, constants.O_RDONLY);
  return await file.readFile();
}

export const labText = async (folder: string, path: string) =>
  (await labRead(folder, path)).toString("utf8");

/** `labText`, or nothing where nothing has the name yet. A link there is still refused. */
export const labTextIfThere = (folder: string, path: string) =>
  labText(folder, path).catch(unless("ENOENT"));

/** Puts a whole file there under the name, making the folders on the way. */
export async function labWrite(folder: string, path: string, data: string | Uint8Array) {
  const { at, name, full } = await holder(folder, path, true);
  await using parent = at;
  const there = await lstat(held(parent, name)).catch(unless("ENOENT"));
  if (there && !there.isFile()) throw notFollowed(full);
  // Renaming onto a name replaces what has it and follows nothing.
  const temporary = held(parent, `.sync-${crypto.randomUUID()}.tmp`);
  await writeFile(temporary, data, { flag: "wx" });
  await rename(temporary, held(parent, name));
}

/**
 * How long a database in use is waited for, unless the caller has less time. A daemon that keeps
 * no write-ahead log has it to itself until what it writes is on the disk. That takes many seconds
 * on a busy machine, and must not end a paid call.
 */
const WRITES_FOR_MS = 60_000;

/**
 * A database that lies directly in a walled daemon's folder. SQLite opens it and the files beside it
 * by name itself, and is told to follow no link for any of them. A pipe under one of those names
 * would hold it up, so what is neither file nor link is refused here.
 */
export function labDatabase(database: string, { readonly = true, waitMs = WRITES_FOR_MS } = {}) {
  // A link above the folder is this side's own.
  const path = join(realpathSync(dirname(database)), basename(database));
  for (const suffix of ["", "-wal", "-shm", "-journal"]) {
    const entry = lstatSync(path + suffix, { throwIfNoEntry: false });
    if (entry && !entry.isFile() && !entry.isSymbolicLink()) throw notFollowed(path + suffix);
  }
  const use = readonly ? sqlite.SQLITE_OPEN_READONLY : sqlite.SQLITE_OPEN_READWRITE;
  const opened = new Database(path, use | sqlite.SQLITE_OPEN_NOFOLLOW);
  opened.run(`PRAGMA busy_timeout = ${waitMs}`);
  return opened;
}

/** How long a glance waits for the daemon. The whole process stands still meanwhile. */
const GLANCE_MS = 100;

/**
 * What a look at a walled daemon's database finds, or nothing while the daemon writes to it. For
 * looks during a call, whose own clock has to go on.
 */
export function glance<T>(database: string, look: (opened: Database) => T): T | undefined {
  try {
    using opened = labDatabase(database, { waitMs: GLANCE_MS });
    return look(opened);
  } catch (error) {
    if (!String((error as { code?: string }).code).startsWith("SQLITE_BUSY")) throw error;
    return undefined;
  }
}

/** The processes that have the wall's own files mounted, which are those inside one wall. */
async function heldBy(mark: string, proc: string) {
  const found: number[] = [];
  for (const name of await readdir(proc)) {
    if (!Number(name)) continue;
    const mounts = await readFile(join(proc, name, "mountinfo"), "utf8").catch(
      (error: NodeJS.ErrnoException) => {
        // One that has gone, or has ended and waits to be noticed (EINVAL), writes nothing more.
        if (!["ENOENT", "ESRCH", "EINVAL"].includes(error.code ?? "")) throw error;
        return "";
      },
    );
    if (mounts.includes(`/${mark}/`)) found.push(Number(name));
  }
  return found;
}

/**
 * Returns once nothing is inside the wall that `mark` names, ending what still is. The kernel ends a
 * sandbox with its launcher; this makes sure of it before anything there is cleaned or read.
 */
export async function emptySandbox(mark: string, { patience = 60_000, proc = "/proc" } = {}) {
  const giveUp = Date.now() + patience;
  for (let left = await heldBy(mark, proc); left.length; left = await heldBy(mark, proc)) {
    if (Date.now() > giveUp) throw new Error(`Processes ${left.join(", ")} did not end`);
    for (const pid of left)
      try {
        process.kill(pid, "SIGKILL");
      } catch (error) {
        unless("ESRCH")(error as NodeJS.ErrnoException);
      }
    await Bun.sleep(20);
  }
}

/** All in a folder that is neither file nor folder, such as a link the daemon made. */
async function notPlain(folder: string): Promise<string[]> {
  const found: string[] = [];
  for (const entry of await readdir(folder, { withFileTypes: true })) {
    const path = join(folder, entry.name);
    if (entry.isDirectory()) found.push(...(await notPlain(path)));
    else if (!entry.isFile()) found.push(path);
  }
  return found;
}

/**
 * Refuses a folder that holds any of those, as one does whose lab was killed before the wall could
 * take them out. To be asked before what a lab left is read again.
 */
export async function assertPlain(folder: string) {
  const [odd] = await notPlain(folder);
  if (odd) throw notFollowed(odd);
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

/** What makes the daemon save what is said. */
const CAPTURE = new Set(["OVERSEER_HINDSIGHT_DEV_CAPTURE", "OVERSEER_HINDSIGHT_DEV_CAPTURE_TOKEN"]);

/**
 * The environment the daemon has, and no more. It saves what is said only to a stand-in that this
 * side serves: never to a memory bank that a shell names, which a test's words would stay in.
 */
function environment(
  given: NodeJS.ProcessEnv,
  home: string,
  calls: readonly number[],
): Record<string, string> {
  const memory = URL.parse(given.OVERSEER_HINDSIGHT_DEV_BASE_URL ?? "");
  const standIn =
    memory !== null &&
    ["127.0.0.1", "localhost", "[::1]"].includes(memory.hostname) &&
    calls.includes(Number(memory.port));
  const kept: Record<string, string> = {};
  const left: string[] = [];
  for (const [name, value] of Object.entries(given)) {
    if (value === undefined) continue;
    if (PASSED.has(name) && (standIn || !CAPTURE.has(name))) kept[name] = walledPath(value);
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

/**
 * The ChatGPT sign-in in `file`, as a walled daemon gets it: what its requests need, and nothing
 * that can renew or end the sign-in it was copied from. A run does not start on one that could run
 * out under it. Nothing here writes to `file`.
 */
export async function walledSignIn(file: string, now = realNow()) {
  let stored: Record<string, unknown> | undefined;
  try {
    stored = JSON.parse(await readFile(file, "utf8"))["openai-codex"];
  } catch (error) {
    // Without its cause, since what a parser says can quote the file.
    const { code } = error as NodeJS.ErrnoException;
    // oxlint-disable-next-line preserve-caught-error
    throw new Error(`No ChatGPT sign-in can be read from ${file}${code ? ` (${code})` : ""}`);
  }
  const { type, access, expires, accountId } = stored ?? {};
  if (type !== "oauth" || typeof access !== "string" || !access || typeof expires !== "number")
    throw new Error(`${file} holds no ChatGPT sign-in`);
  const needed = now + RUN_MS + SPARE_MS;
  if (expires < needed) {
    const [until, wanted] = [expires, needed].map((at) => new Date(at).toISOString());
    throw new Error(
      `The ChatGPT sign-in in ${file} is good until ${until}, and a run needs it until ${wanted}. Nothing starts. The lab does not renew it.`,
    );
  }
  const copy = { type, access, refresh: NO_REFRESH, expires, accountId };
  handedIn.add(access);
  return { access, line: JSON.stringify({ "openai-codex": copy }) };
}

/** The access tokens this process has read to put behind a wall. */
const handedIn = new Set<string>();

/** What a token says and what proves it are its last two parts, and neither is to be kept. */
const secretParts = (access: string) => access.split(".").filter(Boolean).slice(-2);

/**
 * Blanks access tokens in every plain file under these folders. A file is opened through no link,
 * and one that cannot be read or written does not end the scan: `missed` then says why.
 */
async function blanked(tokens: Iterable<string>, folders: readonly string[]) {
  const parts = [...tokens].flatMap(secretParts);
  const found: string[] = [];
  let missed: unknown;
  const scan = async (root: string, folder: string) => {
    for (const entry of await readdir(folder, { withFileTypes: true })) {
      const path = join(folder, entry.name);
      try {
        if (entry.isDirectory()) await scan(root, path);
        if (!entry.isFile()) continue;
        const bytes = await labRead(root, relative(root, path));
        let holds = false;
        for (const part of parts) {
          const length = Buffer.byteLength(part);
          for (let at = bytes.indexOf(part); at >= 0; at = bytes.indexOf(part, at + length)) {
            bytes.fill("*", at, at + length);
            holds = true;
          }
        }
        if (!holds) continue;
        found.push(path);
        await using file = await labOpen(root, relative(root, path), constants.O_WRONLY);
        await file.writeFile(bytes);
      } catch (error) {
        missed ??= error;
      }
    }
  };
  if (parts.length)
    for (const root of folders)
      await scan(root, root).catch((error: unknown) => {
        missed ??= error;
      });
  return { found, missed };
}

/** What a run says of a token it found in what it kept, or could not look for everywhere. */
function leakage(
  { found, missed }: Awaited<ReturnType<typeof blanked>>,
  folders: readonly string[],
) {
  if (!found.length && missed === undefined) return;
  const where = found.length ? `The ChatGPT access token was in ${found.join(", ")}. ` : "";
  return missed === undefined
    ? `${where}It is blanked there now.`
    : `${where}Not all of ${folders.join(", ")} could be scanned and blanked, so the access token may remain there.`;
}

/**
 * Blanks, in a folder on this side, the access tokens this process has put behind a wall, and fails
 * where one was there or could not be looked for everywhere. For what the runner copied out of a
 * lab, so call it after the last write. Nothing more is mounted for it.
 */
export async function blankSignIns(folder: string) {
  const said = leakage(await blanked(handedIn, [folder]), [folder]);
  if (said) throw new Error(said);
}

/** A text of a run's, without the access tokens this process has put behind a wall. */
export const withoutSignIns = (text: string) =>
  [...handedIn]
    .flatMap(secretParts)
    .reduce((said, part) => said.replaceAll(part, "*".repeat(part.length)), text);

export type Walled = {
  /**
   * Settled once the daemon has ended, nothing is left inside and its folders hold only plain files
   * and folders. Rejected where that could not be done: the folders are then renamed to
   * `*.unclean`, and what is in them is not to be read. Rejected too where they held the access
   * token of its sign-in, which is blanked there first, or could not be looked through for it.
   */
  readonly exited: Promise<number>;
  /** Set as soon as the daemon has ended, before its folders are fit to read. */
  readonly exitCode: number | null;
  /**
   * Any signal but `SIGKILL` asks the daemon to end as `SIGTERM` does. One that has not ended after
   * a while is killed.
   */
  kill(signal?: NodeJS.Signals): void;
};

/** What sky-cua's program tool is made of, in sky-cua's folder. */
const PROGRAM_TOOL = [
  "manifest.json",
  "sbom.cdx.json",
  "licenses",
  "bin/node_repl",
  "bin/node",
  "lib",
  "share",
];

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
  /**
   * Puts the program tool of this computer's sky-cua inside. A worker then runs programs, which
   * write what the daemon may write and send what they can read wherever the network goes.
   */
  programTool?: boolean | undefined;
}): Promise<Walled> {
  assertWall();
  const { home, write = [], read = [], calls, serves } = options;
  const model = options.env.OVERSEER_BRAIN_MODEL;
  // The stored ChatGPT sign-in that this run needs a copy of.
  const stored = isCodexBrainModel(model) ? options.env.OVERSEER_BRAIN_CREDENTIALS : undefined;
  // The owner's sign-in is used only by a run that says which of its models it is on.
  if (stored && !model)
    throw new Error(
      "A walled run takes a ChatGPT sign-in only where OVERSEER_BRAIN_MODEL names its model",
    );
  // A program could send what it reads wherever the network goes.
  if (stored && options.programTool)
    throw new Error("The program tool never goes with a ChatGPT sign-in");
  const skyCua = process.env.SKY_CUA_ROOT || join(homedir(), ".local", "share", "sky-cua");
  if (options.programTool) {
    const missing = PROGRAM_TOOL.filter((part) => !existsSync(join(skyCua, part)));
    if (missing.length)
      throw new Error(
        `The program tool is asked for, and ${skyCua} has no ${missing.join(", ")}. Nothing starts.`,
      );
  }
  const signIn = stored ? await walledSignIn(stored) : undefined;
  // What names the stored sign-in stays outside. Inside, the name is that of the copy.
  const env = environment(
    signIn ? { ...options.env, OVERSEER_BRAIN_CREDENTIALS: undefined } : options.env,
    home,
    calls,
  );
  if (signIn) {
    env.OVERSEER_BRAIN_CREDENTIALS = SIGN_IN;
    env.OVERSEER_LAB_CHATGPT_PLAN = "1";
  }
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
    hosts: `127.0.0.1 localhost lab${signIn ? ` ${RENEWS_AT}` : ""}\n`,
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
  // Of sky-cua, the image library. With the program tool, all that the tool is made of.
  const library = join("lib", "node_modules");
  const parts = options.programTool
    ? PROGRAM_TOOL
    : [library].filter((part) => existsSync(join(skyCua, part)));
  for (const part of parts)
    mounts.push("--ro-bind", await realpath(join(skyCua, part)), join(WALLED_SKY_CUA, part));
  if (parts.length) env.SKY_CUA_ROOT = WALLED_SKY_CUA;
  if (options.programTool) env.OVERSEER_NODE_REPL_BIN = join(WALLED_SKY_CUA, "bin", "node_repl");
  for (const name of KEY_FILES) {
    const file = options.env[name];
    if (!file) continue;
    env[name] = join(KEYS, name);
    mounts.push("--ro-bind", file, env[name]);
  }
  // From a pipe into the wall's own memory, so that no copy lies on this side.
  if (signIn) mounts.push("--perms", "0600", "--ro-bind-data", "6", SIGN_IN);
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
    "--seccomp", "5",
    "--hostname", "lab",
    "--ro-bind", "/usr", "/usr", "--tmpfs", "/usr/local",
    "--symlink", "usr/bin", "/bin", "--symlink", "usr/sbin", "/sbin",
    "--symlink", "usr/lib", "/lib", "--symlink", "usr/lib64", "/lib64",
    "--ro-bind-try", "/etc/ssl", "/etc/ssl",
    "--ro-bind-try", "/etc/ca-certificates", "/etc/ca-certificates",
    "--ro-bind-try", "/etc/alternatives", "/etc/alternatives",
    "--ro-bind-try", "/etc/ld.so.cache", "/etc/ld.so.cache",
    ...files.flatMap(([name]) => ["--ro-bind", join(etc, name), `/etc/${name}`]),
    // /proc/keys names the keys of the account, and their numbers.
    "--proc", "/proc", "--ro-bind", empty, "/proc/keys", "--dev", "/dev", "--tmpfs", "/tmp",
    ...mounts,
    "--chdir", WALLED_PROJECT,
  ];
  const sandboxFile = join(etc, "bwrap.args");
  await writeFile(sandboxFile, sandbox.map((argument) => argument + "\0").join(""));
  const filterFile = join(etc, "keys.bpf");
  await writeFile(filterFile, filterBytes());
  // prettier-ignore
  const child = Bun.spawn(
    [
      // Otherwise the daemon has the session keyring of whoever started the lab, and what is in it.
      "/usr/bin/keyctl", "session", "-",
      "/usr/bin/pasta", "--config-net", "-4", "--quiet", "--no-map-gw",
      ...(serves.length
        ? ["--host-lo-to-ns-lo", "-t", `127.0.0.1/${serves.join(",")}`]
        : ["-t", "none"]),
      "-u", "none", "-T", calls.length ? calls.join(",") : "none", "-U", "none",
      "--dns-forward", DNS, "--dns-host", PUBLIC_DNS,
      "--", "/bin/sh", "-c", OUTSIDE, "wall", rules, sandboxFile, filterFile, signIn ? "sign-in" : "-",
      "/usr/bin/bwrap", "--args", "3", "--", "/bin/sh", "-c", SUPERVISE, "lab", ...command,
    ],
    // From no folder of the owner's, which the daemon's first process would otherwise carry.
    { cwd: "/", env, stdin: "pipe", stdout: options.output, stderr: options.output },
  );
  if (signIn) {
    child.stdin.write(signIn.line + "\n");
    // A wall that did not come up has said why by its exit, and reads nothing.
    await Promise.resolve(child.stdin.flush()).catch(() => undefined);
  }
  let exitCode: number | null = null;
  const exited = child.exited.then(async (code) => {
    exitCode = code;
    const folders = [...write, home];
    let failure: unknown;
    let ended = false;
    try {
      await emptySandbox(basename(etc));
      ended = true;
      for (const folder of folders)
        for (const odd of await notPlain(folder)) await rm(odd, { force: true });
    } catch (error) {
      failure = error;
    }
    // Also where cleaning failed: the token is no safer in a folder that is set aside.
    const looked = await blanked(signIn ? [signIn.access] : [], folders);
    // What still runs can write it again.
    if (signIn && !ended) looked.missed ??= failure;
    if (failure === undefined && looked.missed === undefined) {
      await rm(etc, { recursive: true, force: true });
      const said = leakage(looked, folders);
      if (said) throw new Error(said);
      return code;
    }
    // What the daemon left may not be what it looks like, so nothing finds it under its own name.
    const moved = new Map<string, string>();
    const aside: string[] = [];
    for (const folder of folders)
      await rename(folder, `${folder}.unclean`).then(
        () => {
          moved.set(folder, `${folder}.unclean`);
          aside.push(`${folder}.unclean`);
        },
        (stuck: Error) => aside.push(`${folder} (not renamed: ${stuck.message})`),
      );
    const movedTo = (path: string) => {
      const from = [...moved.keys()].find((folder) => path.startsWith(folder + sep));
      return from ? moved.get(from) + path.slice(from.length) : path;
    };
    const said = leakage(
      { found: looked.found.map(movedTo), missed: looked.missed },
      folders.map((folder) => moved.get(folder) ?? folder),
    );
    throw new Error(
      `The wall could not clean up after the daemon, so nothing in its folders is to be read: ${aside.join(", ")}${said ? `. ${said}` : ""}`,
      { cause: failure ?? looked.missed },
    );
  });
  // Whoever awaits it sees a rejection; a daemon that ends on its own must not take the lab down.
  exited.catch((error: unknown) => console.error(error));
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
