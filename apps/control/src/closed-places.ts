/**
 * Places that no file tool opens for a worker or for the Brain: Overseer's own data, and stores
 * that exist to hold keys and sign-ins. What these tools read goes to the provider of a model, and
 * a worker reads text that others wrote.
 *
 * Each entry is a place that a program defines for this purpose. Nothing is guessed from the name
 * of a file elsewhere, so the owner's documents and projects stay readable.
 */
import { constants, type Dirent } from "node:fs";
import { type FileHandle, lstat, open, readdir, readlink, realpath, stat } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { linuxLedgerPaths, macLedgerPaths } from "./project-directory.ts";

/** Why something was not done, in words a worker can act on. */
export class Refused extends Error {}
export class Closed extends Refused {
  constructor() {
    super(
      "This place is closed to workers and to every other file tool of Overseer, because it holds keys, sign-ins or Overseer's own data. It was not opened.",
    );
  }
}

/** Processes, with their environment and open files, and devices. */
const SYSTEM = ["/proc", "/dev", "/Library/Keychains"];
/** Below the home folder. */
const HOME = [
  ".overseer",
  // Keys
  ".ssh",
  ".gnupg",
  // Password managers and the keyrings of macOS, GNOME and KDE
  "Library/Keychains",
  "Library/Application Support/1Password",
  "Library/Containers/com.1password.1password",
  "Library/Group Containers/2BUA8C4S2C.com.1password",
  ".1password",
  ".op",
  ".password-store",
  // Cloud and command-line sign-ins
  ".aws",
  ".azure",
  ".docker",
  ".kube",
  ".cargo/credentials",
  ".cargo/credentials.toml",
  ".claude/.credentials.json",
  ".git-credentials",
  ".netrc",
  ".npmrc",
  ".pgpass",
  ".pypirc",
  ".terraform.d/credentials.tfrc.json",
  ".vault-token",
];
/** Below `~/.config` or `XDG_CONFIG_HOME`. "Overseer" is the desktop app's profile on Linux. */
const CONFIG = [
  "Overseer",
  "1Password",
  "op",
  "gcloud",
  "gh",
  "git/credentials",
  "rclone/rclone.conf",
];
/** Below `~/.local/share` or `XDG_DATA_HOME`. */
const DATA = ["keyrings", "kwalletd"];
/**
 * Browser profiles below the home folder, with their cookies and saved sign-ins. Downloads are not
 * in them. The names with a hyphen or a dot also stand for other channels and for web apps, such as
 * "google-chrome-beta" and "com.apple.Safari.WebApp". Those with a space are named one by one.
 */
const BROWSERS = [
  "Library/Application Support/Google/Chrome",
  "Library/Application Support/Google/Chrome Beta",
  "Library/Application Support/Google/Chrome Dev",
  "Library/Application Support/Google/Chrome Canary",
  "Library/Application Support/Google/Chrome for Testing",
  "Library/Application Support/Chromium",
  "Library/Application Support/BraveSoftware",
  "Library/Application Support/Microsoft Edge",
  "Library/Application Support/Microsoft Edge Beta",
  "Library/Application Support/Microsoft Edge Dev",
  "Library/Application Support/Microsoft Edge Canary",
  "Library/Application Support/Arc",
  "Library/Application Support/Firefox",
  "Library/Safari",
  "Library/Cookies",
  "Library/Containers/com.apple.Safari",
  ".mozilla/firefox",
  "snap/firefox/common/.mozilla/firefox",
  "snap/chromium/common/chromium",
  ".var/app/org.mozilla.firefox/.mozilla/firefox",
  ".var/app/org.mozilla.firefox/config/mozilla/firefox",
  ".var/app/com.google.Chrome/config/google-chrome",
  ".var/app/org.chromium.Chromium/config/chromium",
  ".var/app/com.brave.Browser/config/BraveSoftware",
  ".var/app/com.microsoft.Edge/config/microsoft-edge",
];
/** The same below `~/.config` or `XDG_CONFIG_HOME`. */
const CONFIG_BROWSERS = [
  "google-chrome",
  "chromium",
  "BraveSoftware",
  "microsoft-edge",
  "mozilla/firefox",
];
/** Settings whose value is a file with a key, a sign-in or settings of the daemon. */
const FILE_SETTING =
  /^(?:OVERSEER_[A-Z0-9_]+|GOOGLE_APPLICATION)_(?:CREDENTIALS?|KEY_FILE|CONFIG)$/u;
/** What the daemon keeps beside its ledger, for a ledger in a folder that holds other things too. */
const BESIDE_LEDGER = [
  "onepassword.json",
  "1password-sa.token",
  "phone-line-passphrase.key",
  "phone-line-passphrase.enc",
  "plugin-state",
  "diagnostics",
];

export type ClosedPlacesOptions = {
  /** The ledger in use. The folder it is in belongs to Overseer, unless it is a general one. */
  ledger?: string;
  environment?: NodeJS.ProcessEnv;
  home?: string;
};

/** Written the way a file system that ignores case compares names, on the volume macOS shows. */
const plain = (path: string) =>
  path
    .normalize("NFC")
    .toLowerCase()
    .replace(/^\/system\/volumes\/data(?=\/)/u, "");
const within = (folder: string, path: string) =>
  path === folder || path.startsWith(folder === "/" ? folder : `${folder}/`);
const identity = ({ dev, ino }: { dev: bigint; ino: bigint }) => `${dev}:${ino}`;
/** The data of another app. macOS can ask the owner when one app looks at it, so nothing here does. */
const isContainer = (path: string) => /\/Library\/(?:Group )?Containers\/[^/]+$/u.test(path);
/** Where a path leads, also if the last part of it does not exist. */
const real = (path: string): Promise<string> => {
  const above = async () => (path === "/" ? path : join(await real(dirname(path)), basename(path)));
  return isContainer(path) ? above() : realpath(path).catch(above);
};
const moved = () => new Refused("The path changed while Overseer opened it. Nothing was read.");

/** Paths as they are written and where they lead. */
const spellings = async (paths: string[]) => [
  ...new Set([...paths, ...(await Promise.all(paths.map(real)))].map(plain)),
];
const below = (folders: string[], places: string[]) =>
  folders.flatMap((folder) => places.map((place) => join(folder, place)));

/** Whether a folder is one that people keep other things in. */
async function isGeneral(folder: string, home: string) {
  const [at, ofHome, ...temporary] = (
    await Promise.all([folder, home, tmpdir(), "/tmp"].map(real))
  ).map(plain) as [string, string, ...string[]];
  return (
    within(at, ofHome) ||
    temporary.includes(at) ||
    (dirname(at) === ofHome && !basename(at).startsWith("."))
  );
}

/** The closed files and folders, and files that are closed with their copies and side files. */
async function closedPaths({
  ledger,
  environment = process.env,
  home = homedir(),
}: ClosedPlacesOptions) {
  const roots = (name: string, usual: string) => {
    const set = environment[name];
    return [join(home, usual), ...(set && isAbsolute(set) ? [set] : [])];
  };
  const [mac, linux] = [macLedgerPaths(home), linuxLedgerPaths(home, environment)];
  const places = [
    ...SYSTEM,
    ...below([home], HOME),
    ...below(roots("XDG_CONFIG_HOME", ".config"), CONFIG),
    ...below(roots("XDG_DATA_HOME", ".local/share"), DATA),
    ...below(roots("CODEX_HOME", ".codex"), ["auth.json"]),
    ...below(roots("T3CODE_HOME", ".t3"), ["userdata/secrets", "userdata/cloud-auth-token.json"]),
    // An upgrade can leave an earlier ledger at any of these.
    ...[mac.installed, mac.previous, linux.installed, linuxLedgerPaths(home, {}).installed].map(
      (path) => dirname(path),
    ),
  ];
  const files = [
    // Named on its own as well, because it can be a link to a file elsewhere.
    join(home, ".overseer", "daemon.env"),
    ...below([home], BROWSERS),
    ...below(roots("XDG_CONFIG_HOME", ".config"), CONFIG_BROWSERS),
    ...Object.entries(environment).flatMap(([name, value]) =>
      value && FILE_SETTING.test(name) ? resolve(value) : [],
    ),
  ];
  if (ledger && ledger !== ":memory:") {
    const path = resolve(ledger);
    const folder = dirname(path);
    files.push(path);
    if (!(await isGeneral(folder, home))) places.push(folder);
    else places.push(...below([folder], BESIDE_LEDGER));
  }
  return { places, files };
}

/** An open file that is known to lie outside every closed place, and where it lies. */
export type OpenedFile = AsyncDisposable & {
  path: string;
  handle: FileHandle;
};

/**
 * The closed places as they are now, for one call of a tool. They are compared by path and by what
 * the file system says is the same folder, which also holds for a link, another spelling or another
 * mount of it.
 */
export class ClosedPlaces {
  readonly #places: readonly string[];
  readonly #files: readonly string[];
  readonly #identities: ReadonlySet<string>;

  private constructor(places: string[], files: string[], identities: Set<string>) {
    this.#places = places;
    this.#files = files;
    this.#identities = identities;
  }

  static async now(options: ClosedPlacesOptions = {}): Promise<ClosedPlaces> {
    const { places, files } = await closedPaths(options);
    const identities = await Promise.all(
      [...places, ...files]
        .filter((path) => !isContainer(path))
        .map((path) => stat(path, { bigint: true }).then(identity, () => undefined)),
    );
    return new ClosedPlaces(
      await spellings(places),
      await spellings(files),
      new Set(identities.filter((id) => id !== undefined)),
    );
  }

  /** Whether a path as it is written leads into a closed place. It does not look at the disk. */
  has(path: string): boolean {
    const at = plain(path);
    return (
      this.#places.some((place) => within(place, at)) ||
      // Such as "overseer.sqlite-wal", "brain-credentials.json.123.tmp" or "google-chrome-beta".
      this.#files.some(
        (file) => at.startsWith(file) && /^(?:$|[-.~/])/u.test(at.slice(file.length)),
      )
    );
  }

  #check(path: string, info: { dev: bigint; ino: bigint }) {
    if (this.has(path) || this.#identities.has(identity(info))) throw new Closed();
  }

  /**
   * Where a path leads. Each folder and link on the way is looked at, so that a way through a
   * closed place is closed too, wherever it ends.
   */
  async follow(path: string): Promise<string> {
    if (!isAbsolute(path)) throw new Error("Expected an absolute path");
    let at = "/";
    let links = 0;
    const left = path.split("/");
    for (let name; (name = left.shift()) !== undefined;) {
      if (!name || name === ".") continue;
      if (name === "..") {
        at = dirname(at);
        continue;
      }
      const next = join(at, name);
      if (this.has(next)) throw new Closed();
      const info = await lstat(next, { bigint: true });
      if (!info.isSymbolicLink()) {
        this.#check(next, info);
        at = next;
        continue;
      }
      if (++links > 40) throw new Refused("There are too many links on the way to this path.");
      const target = await readlink(next);
      if (isAbsolute(target)) at = "/";
      left.unshift(...target.split("/"));
    }
    // Gives each name the spelling it has on disk.
    const found = await realpath(at);
    if (this.has(found)) throw new Closed();
    return found;
  }

  /**
   * Opens a file at a path that `follow` or `list` gave. The answer holds for the file that is
   * open, not for the one that was at the path before: a path that has come to lead somewhere else
   * is refused.
   */
  async open(path: string): Promise<OpenedFile> {
    const found = await lstat(path, { bigint: true });
    this.#check(path, found);
    // Opening a pipe would wait for someone to write to it.
    if (!found.isFile() && !found.isDirectory()) throw new Refused("This is not a regular file.");
    // macOS refuses a link anywhere on the way with O_NOFOLLOW_ANY from <sys/fcntl.h>. Linux tells
    // below where the open file is.
    const noLinks = process.platform === "darwin" ? 0x20000000 : constants.O_NOFOLLOW;
    const handle = await open(path, constants.O_RDONLY | noLinks);
    try {
      this.#check(path, await handle.stat({ bigint: true }));
      if (process.platform === "linux" && (await readlink(`/proc/self/fd/${handle.fd}`)) !== path)
        throw moved();
    } catch (error) {
      await handle.close();
      throw error;
    }
    return { path, handle, [Symbol.asyncDispose]: () => handle.close() };
  }

  /** The entries of a folder at a path that `follow` gave, or that lies below one. */
  async list(folder: string): Promise<Dirent[]> {
    const look = async () => {
      const info = await lstat(folder, { bigint: true });
      this.#check(folder, info);
      if (plain(await realpath(folder)) !== plain(folder) || !info.isDirectory()) throw moved();
      return identity(info);
    };
    const before = await look();
    const entries = await readdir(folder, { withFileTypes: true });
    if ((await look()) !== before) throw moved();
    return entries;
  }
}
