/**
 * Places that no file tool opens for a worker or for the Brain: Overseer's own data, and files that
 * exist to hold keys and sign-ins. What these tools read goes to the provider of a model, and a
 * worker reads text that others wrote. History, bookmarks, settings and Overseer's diagnostics are
 * open, also beside such files (owner decision, 2 January 2027).
 *
 * Each entry is a place that a program defines for this purpose. Nothing is guessed from the name
 * of a file elsewhere, so the owner's documents and projects stay readable.
 */
import { constants, type Dirent } from "node:fs";
import { type FileHandle, lstat, open, readdir, readlink, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { SHARED_FACE_FILE } from "./paired-owner-profile.ts";
import { linuxLedgerPaths, macLedgerPaths } from "./project-directory.ts";

/** Why something was not done, in words a worker can act on. */
export class Refused extends Error {}
/** It did not work this time, and the same can work later. */
export class NotNow extends Refused {}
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
  ".gnupg",
  // Password managers and the keyrings of macOS, GNOME and KDE
  "Library/Keychains",
  "Library/Application Support/1Password",
  "Library/Containers/com.1password.1password",
  "Library/Group Containers/2BUA8C4S2C.com.1password",
  ".1password",
  ".op",
  ".password-store",
  "Library/Application Support/Bitwarden",
  "Library/Application Support/Bitwarden CLI",
  "Library/Containers/com.bitwarden.desktop",
  "snap/bitwarden/current/.config/Bitwarden",
  ".var/app/com.bitwarden.desktop",
  // Keys that sops decrypts with, on macOS
  "Library/Application Support/sops/age",
  // Cloud and command-line sign-ins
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
/** Everything in a folder, except these. The expression is for the path below it, in lower case. */
const allBut = (...names: string[]) => new RegExp(`^/(?!(?:${names.join("|")})(?:$|/)).`, "u");
/** Folders below the home folder that hold keys beside other things, and what is closed in them. */
const PARTS: [folder: string, closed: RegExp][] = [
  [
    ".ssh",
    allBut("config", "config\\.d", "known_hosts(?:\\.old)?", "authorized_keys", "[^/]+\\.pub"),
  ],
  [".aws", allBut("config")],
  [".azure", allBut("config", "azureprofile\\.json")],
  [
    ".docker",
    /^\/(?:config\.json|\.token_seed|contexts\/tls|trust\/private|machine|(?:.*\/)?[^/]+\.pem)/u,
  ],
  // Each settings file of a cluster holds the key to it, whatever it is called.
  [".kube", allBut("kuberc", "cache(?!/)", "cache/(?:discovery|http)")],
];
/** The same below `~/.config` or `XDG_CONFIG_HOME`. */
const CONFIG_PARTS: typeof PARTS = [
  ["gcloud", allBut("active_config", "configurations", "logs")],
  ["gh", allBut("config\\.yml")],
];
/** Overseer's own folders. */
const OWN = allBut("diagnostics");
/** Below `~/.config` or `XDG_CONFIG_HOME`. "Overseer" is the desktop app's profile on Linux. */
const CONFIG = [
  "Overseer",
  "1Password",
  "op",
  "Bitwarden",
  "Bitwarden CLI",
  "sops/age",
  "containers/auth.json",
  "git/credentials",
  "rclone/rclone.conf",
];
/** Below `~/.local/share` or `XDG_DATA_HOME`. */
const DATA = ["keyrings", "kwalletd", "opencode/auth.json", "opencode/mcp-auth.json"];
/**
 * Browser profiles below the home folder. SIGN_INS says what is closed in them. The names with a
 * hyphen or a dot also stand for other channels, such as "google-chrome-beta". Those with a space
 * are named one by one.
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
  "Library/Application Support/Vivaldi",
  "Library/Application Support/Vivaldi Snapshot",
  "Library/Application Support/com.operasoftware.Opera",
  "Library/Application Support/com.operasoftware.OperaDeveloper",
  "Library/Application Support/com.operasoftware.OperaGX",
  "Library/Application Support/com.operasoftware.OperaNext",
  "Library/Application Support/Firefox",
  "Library/Application Support/zen",
  "Library/Safari",
  ".mozilla/firefox",
  ".zen",
  "snap/firefox/common/.mozilla/firefox",
  "snap/chromium/common/chromium",
  "snap/opera/current/.config/opera",
  "snap/vivaldi/current/.config/vivaldi",
  ".var/app/org.mozilla.firefox/.mozilla/firefox",
  ".var/app/org.mozilla.firefox/config/mozilla/firefox",
  ".var/app/com.google.Chrome/config/google-chrome",
  ".var/app/org.chromium.Chromium/config/chromium",
  ".var/app/com.brave.Browser/config/BraveSoftware",
  ".var/app/com.microsoft.Edge/config/microsoft-edge",
  ".var/app/com.opera.Opera/config/opera",
  ".var/app/com.vivaldi.Vivaldi/config/vivaldi",
  ".var/app/app.zen_browser.zen/.zen",
  ".var/app/app.zen_browser.zen/config/zen",
];
/** The same below `~/.config` or `XDG_CONFIG_HOME`. */
const CONFIG_BROWSERS = [
  "google-chrome",
  "chromium",
  "BraveSoftware",
  "microsoft-edge",
  "mozilla/firefox",
  "opera",
  "vivaldi",
  "zen",
];
/** What a browser keeps as cookies, passwords and the storage of sites and extensions. */
const SIGN_INS = new RegExp(
  `^(?:[-.][^/]*)?/(?:[^/]+/)*(?:${[
    // Chromium
    "(?:safe browsing |extension )?cookies",
    "login data",
    "web data",
    "account web data",
    "(?:local|sync) extension settings",
    "extension state",
    "local storage",
    "session storage",
    "webstorage",
    "indexeddb",
    "service worker",
    "file system",
    "sync data",
    "trust tokens",
    "device bound sessions",
    "gcm store",
    // Firefox. What restores its windows holds cookies too.
    "logins",
    "signons",
    "key[34]\\.db",
    "signedinuser",
    "sessionstore",
    "storage",
    "webappsstore",
    "browser-extension-data",
    // Safari
    "localstorage",
    "databases",
  ].join("|")})`,
  "u",
);
/** Cookies and what sites store, for Safari and its web apps. Its history is in `~/Library/Safari`. */
const SITE_DATA = ["Library/Cookies", "Library/Containers/com.apple.Safari"];
/** Settings whose value is a file with a key, a sign-in or settings of the daemon. */
const FILE_SETTING =
  /^(?:OVERSEER_[A-Z0-9_]+|GOOGLE_APPLICATION)_(?:CREDENTIALS?|KEY_FILE|CONFIG)$/u;
/** What the daemon keeps beside its ledger, which can be in a folder that holds other things too. */
const BESIDE_LEDGER = [
  "pictures.json",
  "onepassword.json",
  "1password-sa.token",
  "phone-line-passphrase.key",
  "phone-line-passphrase.enc",
  SHARED_FACE_FILE,
  "plugin-state",
  "js-variables",
];

/** What may follow the path of a closed place for a path to be closed with it. */
const INSIDE = /^(?:$|\/)/u;
/** Also a copy that is written before it takes the file's name, or that an editor or a person left. */
const COPIES = /^(?:$|\/|~$|\.(?:bak|old|orig)$|\.(?:[^/]+\.)?tmp$)/u;
/** A sign-in is written to `.<name>.<uuid>.tmp` beside the file it becomes. */
const BEING_WRITTEN = /^\.[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}\.tmp$/u;
/** Also SQLite's files beside a ledger, the attachments and the backups that upgrades make. */
const LEDGER = new RegExp(
  `${COPIES.source}|^(?:-(?:wal|shm|journal)$|\\.(?:attachments|v\\d+-[^/]+)(?:$|/))`,
  "u",
);
/** Also web apps, such as "com.apple.Safari.WebApp". */
const PROFILES = /^(?:$|[-./])/u;
/** The settings accept a 1Password token in any such file below the folder of the ledger. */
const TOKENS = /^\/(?:.*\/)?(?:[^/]+\.token|\.tmp-op-[^/]+)$/u;

export type ClosedPlacesOptions = {
  /** The ledger in use. */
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
const identity = ({ dev, ino }: { dev: bigint; ino: bigint }) => `${dev}:${ino}`;
const statOf = (path: string) => stat(path, { bigint: true }).catch(() => undefined);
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

/** The closed places. The folder of the ledger is not closed itself, only the tokens below it. */
function closedPaths({ ledger, environment = process.env, home = homedir() }: ClosedPlacesOptions) {
  const roots = (name: string, usual: string) => {
    const set = environment[name];
    return [join(home, usual), ...(set && isAbsolute(set) ? [set] : [])];
  };
  const [mac, linux] = [macLedgerPaths(home), linuxLedgerPaths(home, environment)];
  const parts = (folders: string[], within: typeof PARTS) =>
    within.map(([folder, rest]) => ({ paths: below(folders, [folder]), rest }));
  const own = [
    join(home, ".overseer"),
    // An upgrade can leave an earlier ledger at any of these.
    ...[mac.installed, mac.previous, linux.installed, linuxLedgerPaths(home, {}).installed].map(
      (path) => dirname(path),
    ),
  ];
  const places = [
    ...SYSTEM,
    ...below([home], HOME),
    ...below(roots("XDG_CONFIG_HOME", ".config"), CONFIG),
    ...below(roots("XDG_DATA_HOME", ".local/share"), DATA),
    ...below(roots("CODEX_HOME", ".codex"), ["auth.json"]),
    ...below(roots("T3CODE_HOME", ".t3"), ["userdata/secrets", "userdata/cloud-auth-token.json"]),
  ];
  const profiles = [
    ...below([home], BROWSERS),
    ...below(roots("XDG_CONFIG_HOME", ".config"), CONFIG_BROWSERS),
  ];
  const files = [
    // Named on its own as well, because it can be a link to a file elsewhere.
    join(home, ".overseer", "daemon.env"),
    ...Object.entries(environment).flatMap(([name, value]) =>
      value && FILE_SETTING.test(name) ? resolve(value) : [],
    ),
  ];
  const ledgers: string[] = [];
  const tokenFolders: string[] = [];
  if (ledger && ledger !== ":memory:") {
    const path = resolve(ledger);
    const folder = dirname(path);
    ledgers.push(path);
    files.push(...below([folder], BESIDE_LEDGER));
    tokenFolders.push(folder);
    // The one Overseer makes in a project. The usual folders of the app are listed above.
    if (plain(basename(folder)) === ".overseer") own.push(folder);
  }
  return {
    closed: [
      { paths: places, rest: INSIDE },
      { paths: below([home], SITE_DATA), rest: PROFILES },
      { paths: files, rest: COPIES },
      { paths: ledgers, rest: LEDGER },
    ],
    // The paths here only begin a closed name. What is at them is not closed.
    names: [
      { paths: own, rest: OWN },
      { paths: profiles, rest: SIGN_INS },
      ...parts([home], PARTS),
      ...parts(roots("XDG_CONFIG_HOME", ".config"), CONFIG_PARTS),
      { paths: tokenFolders, rest: TOKENS },
      {
        paths: files.map((path) => join(dirname(path), `.${basename(path)}`)),
        rest: BEING_WRITTEN,
      },
    ],
    tokenFolders,
  };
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
  readonly #closed: readonly { path: string; rest: RegExp }[];
  readonly #identities: ReadonlySet<string>;

  private constructor(closed: { path: string; rest: RegExp }[], identities: Set<string>) {
    this.#closed = closed;
    this.#identities = identities;
  }

  static async now(options: ClosedPlacesOptions = {}): Promise<ClosedPlaces> {
    const { closed, names, tokenFolders } = closedPaths(options);
    // Tokens have no fixed name, so the ones beside the ledger are looked up. One further down is
    // closed by its path only, because the folder can hold anything.
    const tokens = await Promise.all(
      tokenFolders.map(async (folder) =>
        (await readdir(folder).catch(() => []))
          .filter((name) => TOKENS.test(plain(`/${name}`)))
          .map((name) => join(folder, name)),
      ),
    );
    const looks = await Promise.all([
      ...closed.flatMap(({ paths }) => paths.filter((path) => !isContainer(path)).map(statOf)),
      // A name like that can also lead to a folder, which holds other things.
      ...tokens.flat().map(async (path) => {
        const info = await statOf(path);
        return info?.isFile() ? info : undefined;
      }),
    ]);
    const identities = looks.flatMap((info) => (info ? identity(info) : []));
    const written = await Promise.all(
      [...closed, ...names].map(async ({ paths, rest }) =>
        (await spellings(paths)).map((path) => ({ path, rest })),
      ),
    );
    return new ClosedPlaces(written.flat(), new Set(identities));
  }

  /** Whether a path as it is written leads into a closed place. It does not look at the disk. */
  has(path: string): boolean {
    const at = plain(path);
    return this.#closed.some(
      ({ path: place, rest }) => at.startsWith(place) && rest.test(at.slice(place.length)),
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
