import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import {
  linkSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import * as files from "node:fs/promises";
import * as os from "node:os";
import { basename, dirname, join } from "node:path";
import { ClosedPlaces, type ClosedPlacesOptions } from "./closed-places.ts";
import { linuxLedgerPaths, macLedgerPaths } from "./project-directory.ts";
import {
  FIND_FILES_TOOL_NAME,
  handFiles,
  READ_FILE_TOOL_NAME,
  workerFiles,
} from "./worker-files.ts";

/** Stands for a key. Every test invents its own home, and no real one is ever read. */
const KEY = "invented-key-4711";
const CLOSED = "closed to workers";

let root: string;
let home: string;
let homedir: ReturnType<typeof spyOn>;
beforeEach(() => {
  root = realpathSync(mkdtempSync(join(os.tmpdir(), "overseer-closed-places-")));
  home = join(root, "people/robin");
  mkdirSync(home, { recursive: true });
  homedir = spyOn(os, "homedir").mockReturnValue(home);
});
afterEach(() => {
  homedir.mockRestore();
  rmSync(root, { recursive: true, force: true });
});

/** Puts a file below the invented home, or at an absolute path below the test's own folder. */
function put(path: string, content = KEY) {
  const full = path.startsWith("/") ? path : join(home, path);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, content);
  return full;
}
type Reply = { kind: string; reason?: string; data: Record<string, any> };
const ask = (name: string, args: object, options: ClosedPlacesOptions = {}) =>
  workerFiles(() => true, { environment: {}, ...options }).invoke(name, args, {
    toolCallId: "call",
  }) as Promise<Reply>;
const read = (path: string, options?: ClosedPlacesOptions) =>
  ask(READ_FILE_TOOL_NAME, { path }, options);
const find = (args: object, options?: ClosedPlacesOptions) =>
  ask(FIND_FILES_TOOL_NAME, { folder: home, ...args }, options);

/** No tool gives out a file, by its path or by the folder it is in. */
async function expectClosed(path: string, options: ClosedPlacesOptions = {}) {
  const replies = [
    await read(path, options),
    await find({ folder: dirname(path), text: KEY }, options),
    await handFiles([path], { environment: {}, ...options }),
  ];
  expect(JSON.stringify(replies)).not.toContain(KEY);
  expect({ path, reason: replies[0] }).toMatchObject({
    reason: { kind: "unavailable", reason: expect.stringContaining(CLOSED) },
  });
  expect(replies[2]).toEqual({ refused: expect.stringContaining(CLOSED) });
}
/** Every tool gives out a file. */
async function expectOpen(path: string, options: ClosedPlacesOptions = {}) {
  expect({ path, text: (await read(path, options)).data?.text }).toEqual({ path, text: KEY });
  const { data } = await find({ folder: dirname(path), text: KEY }, options);
  expect(data.found.map((file: { path: string }) => file.path)).toContain(basename(path));
  expect(await handFiles([path], { environment: {}, ...options })).toMatchObject({
    files: [{ location: path, base64: btoa(KEY) }],
  });
}

describe("what is closed", () => {
  test.each([
    ".overseer/daemon.env",
    ".overseer/control-token",
    ".overseer/plugins/oak/state.json",
    ".ssh/id_ed25519",
    ".gnupg/private-keys-v1.d/a.key",
    "Library/Keychains/login.keychain-db",
    "Library/Application Support/1Password/a.json",
    "Library/Containers/com.1password.1password/a.json",
    "Library/Group Containers/2BUA8C4S2C.com.1password/a.json",
    ".1password/agent",
    ".config/1Password/settings.json",
    ".config/op/config",
    ".op/config",
    ".password-store/oak.gpg",
    "Library/Application Support/Bitwarden/data.json",
    "Library/Application Support/Bitwarden CLI/data.json",
    "Library/Containers/com.bitwarden.desktop/Data/a.json",
    ".config/Bitwarden/data.json",
    ".config/Bitwarden CLI/data.json",
    "snap/bitwarden/current/.config/Bitwarden/data.json",
    ".var/app/com.bitwarden.desktop/config/Bitwarden/data.json",
    "Library/Application Support/sops/age/keys.txt",
    ".config/sops/age/keys.txt",
    ".config/containers/auth.json",
    ".local/share/opencode/auth.json",
    ".local/share/opencode/mcp-auth.json",
    ".local/share/keyrings/login.keyring",
    ".local/share/kwalletd/kdewallet.kwl",
    ".aws/credentials",
    ".azure/tokens.json",
    ".aws/sso/cache/a.json",
    ".docker/config.json",
    ".docker/contexts/tls/a/docker/key.pem",
    ".kube/config",
    ".kube/homelab.yaml",
    ".kube/cache/oidc-login/a",
    ".config/gcloud/credentials.db",
    ".config/gh/hosts.yml",
    ".config/git/credentials",
    ".config/rclone/rclone.conf",
    ".cargo/credentials",
    ".cargo/credentials.toml",
    ".claude/.credentials.json",
    ".codex/auth.json",
    ".git-credentials",
    ".netrc",
    ".npmrc",
    ".pgpass",
    ".pypirc",
    ".t3/userdata/secrets/a",
    ".t3/userdata/cloud-auth-token.json",
    ".terraform.d/credentials.tfrc.json",
    ".vault-token",
    // Browser profiles
    ...[
      "Google/Chrome",
      "Chromium",
      "BraveSoftware/Brave-Browser",
      "Microsoft Edge",
      "Arc/User Data",
    ]
      .concat("Google/Chrome Beta", "Google/Chrome Dev", "Google/Chrome Canary")
      .concat("Google/Chrome for Testing", "Microsoft Edge Beta", "Microsoft Edge Dev")
      .concat("Microsoft Edge Canary", "Vivaldi", "Vivaldi Snapshot")
      .concat("com.operasoftware.Opera", "com.operasoftware.OperaDeveloper")
      .concat("com.operasoftware.OperaGX", "com.operasoftware.OperaNext")
      .map((browser) => `Library/Application Support/${browser}/Default/Cookies`),
    "Library/Application Support/Firefox/Profiles/a.default/logins.json",
    "Library/Application Support/zen/Profiles/a.default/logins.json",
    "Library/Safari/LocalStorage/a.localstorage",
    "Library/Cookies/Cookies.binarycookies",
    "Library/Containers/com.apple.Safari/Data/Library/Cookies/Cookies.binarycookies",
    "Library/Containers/com.apple.Safari.WebApp.4711/Data/Library/Cookies/Cookies.binarycookies",
    ".config/google-chrome/Default/Cookies",
    ".config/google-chrome/Default/Cookies-journal",
    ".config/google-chrome/Default/Network/Cookies",
    ".config/google-chrome/Default/Login Data",
    ".config/google-chrome/Default/Web Data",
    ".config/google-chrome/Default/Local Storage/leveldb/a.log",
    ".config/google-chrome/Default/Local Extension Settings/a/b.log",
    ".config/google-chrome-beta/Default/Cookies",
    ".config/chromium/Default/Cookies",
    ".config/BraveSoftware/Brave-Browser/Default/Cookies",
    ".config/microsoft-edge/Default/Cookies",
    ".config/microsoft-edge-dev/Default/Cookies",
    ".config/mozilla/firefox/a.default/logins.json",
    ".config/opera/Default/Cookies",
    ".config/vivaldi/Default/Cookies",
    ".config/vivaldi-snapshot/Default/Cookies",
    ".config/zen/a.default/logins.json",
    ".zen/a.default/logins.json",
    ".mozilla/firefox/a.default/logins.json",
    ".mozilla/firefox/a.default/key4.db",
    ".mozilla/firefox/a.default/cookies.sqlite",
    ".mozilla/firefox/a.default/sessionstore-backups/recovery.jsonlz4",
    "snap/firefox/common/.mozilla/firefox/a.default/logins.json",
    "snap/chromium/common/chromium/Default/Cookies",
    "snap/opera/current/.config/opera/Default/Cookies",
    "snap/vivaldi/current/.config/vivaldi/Default/Cookies",
    ".var/app/org.mozilla.firefox/.mozilla/firefox/a.default/logins.json",
    ".var/app/org.mozilla.firefox/config/mozilla/firefox/a.default/logins.json",
    ".var/app/com.google.Chrome/config/google-chrome/Default/Cookies",
    ".var/app/org.chromium.Chromium/config/chromium/Default/Cookies",
    ".var/app/com.brave.Browser/config/BraveSoftware/Brave-Browser/Default/Cookies",
    ".var/app/com.microsoft.Edge/config/microsoft-edge/Default/Cookies",
    ".var/app/com.opera.Opera/config/opera/Default/Cookies",
    ".var/app/com.vivaldi.Vivaldi/config/vivaldi/Default/Cookies",
    ".var/app/app.zen_browser.zen/.zen/a.default/logins.json",
    ".var/app/app.zen_browser.zen/config/zen/a.default/logins.json",
  ])("%s", (path) => expectClosed(put(path)));

  test("processes and devices", async () => {
    for (const path of ["/proc/self/environ", "/dev/null", "/dev/stdin"])
      expect((await read(path)).reason).toContain(CLOSED);
    expect((await find({ folder: "/dev" })).reason).toContain(CLOSED);
    const closed = await ClosedPlaces.now({ environment: {} });
    expect(closed.has("/Library/Keychains/System.keychain")).toBe(true);
  });

  test("the data folders of the app on both systems, with a ledger that an upgrade left", async () => {
    for (const { installed, previous } of [macLedgerPaths(home), linuxLedgerPaths(home, {})])
      for (const ledger of [installed, previous])
        await expectClosed(put(join(dirname(ledger), "1password-sa.token")));
    await expectClosed(put(".config/Overseer/Local Storage/a.log"));
  });

  test("the folder that Overseer makes in a project, with a ledger in use there", async () => {
    const ledger = put("projects/kate/.overseer/overseer.sqlite", "");
    for (const name of ["overseer.sqlite", "added-later.json"])
      await expectClosed(put(join(dirname(ledger), name)), { ledger });
    await expectOpen(put("projects/kate/oak.txt"), { ledger });
  });

  test("also if the folder in the project is written with other capitals", async () => {
    const ledger = put("projects/kate/.Overseer/overseer.sqlite", "");
    await expectClosed(put("projects/kate/.Overseer/added-later.json"), { ledger });
  });

  test.each([
    "Projects/oak",
    "Projects/overseer",
    "Documents",
    "Documents/Work",
    "Library/Mobile Documents/com~apple~CloudDocs",
    ".local/share",
    "overseer-data",
    "../../Volumes/Archive",
    ".",
  ])("in any other folder only what belongs to Overseer: %s", async (folder) => {
    const ledger = put(join(home, folder, "ledger.sqlite"), "");
    for (const name of [
      "ledger.sqlite",
      "ledger.sqlite-wal",
      "ledger.sqlite-shm",
      "ledger.sqlite-journal",
      "ledger.sqlite.bak",
      "ledger.sqlite.v58-before-main-conversation",
      "ledger.sqlite.v58-before-main-conversation.partial/ledger.sqlite",
      "ledger.sqlite.attachments/a",
      "onepassword.json",
      "1password-sa.token",
      "1password-sa.token.bak",
      // The settings accept any of these for the token, also further down.
      "my-account.token",
      "sign-ins/my-account.token",
      ".tmp-op-77-5f1c",
      "sign-ins/.tmp-op-77-5f1c",
      "phone-line-passphrase.key",
      "js-variables/chat/main@0",
      "phone-line-passphrase.enc",
      "phone-line-passphrase.key.77.5f1c.tmp",
      "phone-line-passphrase.enc.77.5f1c.tmp",
      "shared-owner-face.json",
      "shared-owner-face.json.77.5f1c.tmp",
      "plugin-state/oauth/a.json",
    ])
      await expectClosed(put(join(home, folder, name)), { ledger });
    for (const name of [
      "rent.txt",
      "house/plan.txt",
      "ledger of 2025.txt",
      "ledger.sqlite-notes.txt",
      "onepassword.json.txt",
      "diagnostics/a.jsonl",
      "my-account.token.txt",
    ])
      await expectOpen(put(join(home, folder, name)), { ledger });
  });

  test("the files that the settings name, with the copies made while one is written", async () => {
    const environment = {
      OVERSEER_BRAIN_CREDENTIALS: join(home, "keep/brain.json"),
      OVERSEER_ANTHROPIC_CREDENTIALS: join(home, "keep/one"),
      OVERSEER_OLLAMA_CREDENTIALS: join(home, "keep/two"),
      OVERSEER_FIREWORKS_KEY_FILE: join(home, "keep/three"),
      OVERSEER_T3_CREDENTIAL: join(home, "keep/four"),
      OVERSEER_FASTMAIL_READ_CONFIG: join(home, "keep/five"),
      OVERSEER_GOOGLE_CALENDAR_READ_CONFIG: join(home, "keep/six"),
      OVERSEER_GOOGLE_CONTACTS_READ_CONFIG: join(home, "keep/seven"),
      OVERSEER_GOOGLE_DRIVE_READ_CONFIG: join(home, "keep/eight"),
      OVERSEER_GOOGLE_GMAIL_READ_CONFIG: join(home, "keep/nine"),
      OVERSEER_PHONE_CALENDAR_CONFIG: join(home, "keep/ten"),
      OVERSEER_PORTABLE_READ_CONFIG: join(home, "keep/eleven"),
      OVERSEER_SUBAGENTS_CONFIG: join(home, "keep/twelve"),
      GOOGLE_APPLICATION_CREDENTIALS: join(home, "keep/thirteen"),
    };
    for (const path of Object.values(environment)) await expectClosed(put(path), { environment });
    for (const copy of [".77.tmp", ".77.5f1c.tmp", ".tmp", ".bak", ".old", ".orig", "~"])
      await expectClosed(put(`keep/brain.json${copy}`), { environment });
    // Neighbours whose names only begin the same way.
    for (const name of [
      "one more thing.txt",
      "one.ts",
      "one-old/a.txt",
      "one.d/a.txt",
      "one-b.txt",
    ])
      await expectOpen(put(join("keep", name)), { environment });
    await expectOpen(put("keep/one"));
  });

  test("a sign-in that is being written under another name", async () => {
    const environment = { OVERSEER_BRAIN_CREDENTIALS: join(home, "keep/brain.json") };
    const id = crypto.randomUUID();
    await expectClosed(put(`keep/.brain.json.${id}.tmp`), { environment });
    // Neighbours, one of them with a name that begins the same way.
    for (const name of [`.oak.json.${id}.tmp`, ".brain.json.notes.tmp", ".brain.json"])
      await expectOpen(put(join("keep", name)), { environment });
  });

  test("the folders that the settings move", async () => {
    const moved = join(root, "moved");
    const environment = {
      XDG_CONFIG_HOME: join(moved, "config"),
      XDG_DATA_HOME: join(moved, "data"),
      CODEX_HOME: join(moved, "codex"),
      T3CODE_HOME: join(moved, "t3"),
    };
    for (const name of [
      "config/gh/hosts.yml",
      "config/chromium/Default/Cookies",
      "data/keyrings/a",
      "data/overseer/control",
      "codex/auth.json",
      "t3/userdata/secrets/a",
    ])
      await expectClosed(put(join(moved, name)), { environment });
  });
});

test.each([
  ".config/google-chrome/Default/History",
  ".config/google-chrome/Default/Bookmarks",
  ".config/google-chrome/Default/Preferences",
  ".config/google-chrome-beta/Default/History",
  ".config/BraveSoftware/Brave-Browser/Default/History",
  ".mozilla/firefox/a.default/places.sqlite",
  ".mozilla/firefox/a.default/prefs.js",
  "Library/Application Support/Google/Chrome/Default/History",
  "Library/Application Support/Arc/User Data/Default/Bookmarks",
  "Library/Safari/History.db",
  "Library/Safari/Bookmarks.plist",
  ".ssh/config",
  ".ssh/config.d/home",
  ".ssh/known_hosts",
  ".ssh/id_ed25519.pub",
  ".docker/daemon.json",
  ".docker/contexts/meta/a/meta.json",
  ".kube/kuberc",
  ".aws/config",
  ".config/gh/config.yml",
  ".config/gcloud/configurations/config_default",
  ".overseer/diagnostics/a.jsonl",
  "Library/Application Support/Overseer/diagnostics/a.jsonl",
  ".local/share/overseer/diagnostics/a.jsonl",
])("history, bookmarks, settings and diagnostics are open beside the keys: %s", async (path) => {
  await expectOpen(put(path));
});

test("the owner's own files stay open, whatever they are called", async () => {
  for (const path of [
    "Documents/passwords and keys.txt",
    "Documents/ssh/id_rsa notes.md",
    "Downloads/credentials.json",
    "Notes/.overseer.md",
    ".sshrc",
    ".config/oak/settings.toml",
    ".codex/AGENTS.md",
    ".t3/userdata/attachments/a.txt",
    // Readable before as well. A project's settings are the project's own.
    "projects/oak/.env",
    "projects/oak/.npmrc",
  ])
    await expectOpen(put(path));
});

test("what plugins and apps save for the owner stays open", async () => {
  for (const path of [
    // Where Sky CUA puts what it captures, with and without a runtime folder.
    join(root, "sky-cua-uid-501/captures/a.png"),
    join(root, "run/sky-cua/appshots/a.webp"),
    // The media folder of the WhatsApp app itself.
    "Library/Group Containers/group.net.whatsapp.WhatsApp.shared/Message/Media/a.jpg",
    "Downloads/Google/Chrome/a.html",
    "Music/Oak/a.flac",
    // The owner may want their mail searched.
    ".thunderbird/a.default/Mail/Local Folders/Inbox",
    "Library/Thunderbird/Profiles/a.default/Mail/Local Folders/Inbox",
    "Library/Mail/V10/a.emlx",
  ])
    await expectOpen(put(path));
});

test("the data of another app is not looked at to find out that it is closed", async () => {
  const containers = [
    "Library/Containers/com.apple.Safari",
    "Library/Group Containers/2BUA8C4S2C.com.1password",
  ];
  for (const path of containers) mkdirSync(join(home, path), { recursive: true });
  const looks = (["stat", "lstat", "realpath"] as const).map((name) => spyOn(files, name));
  try {
    const closed = await ClosedPlaces.now({ environment: {} });
    for (const path of containers) {
      expect(closed.has(join(home, path))).toBe(true);
      await expect(closed.follow(join(home, path, "Data/a"))).rejects.toThrow(CLOSED);
    }
    const seen = looks.flatMap((look) => look.mock.calls.map(([path]) => String(path)));
    expect(seen).toContain(join(home, ".gnupg"));
    expect(seen.filter((path) => containers.some((name) => path.includes(name)))).toEqual([]);
  } finally {
    for (const look of looks) look.mockRestore();
  }
});

describe("other ways to a closed place", () => {
  test("through links, from outside and out of it", async () => {
    put(".ssh/id");
    symlinkSync(join(home, ".ssh"), join(home, "work"));
    symlinkSync(join(home, ".ssh/id"), join(home, "letter.txt"));
    await expectClosed(join(home, "work/id"));
    expect((await read(join(home, "letter.txt"))).reason).toContain(CLOSED);
    expect((await read(join(home, "work/../.ssh/id"))).reason).toContain(CLOSED);

    // What a closed place links to is closed by that way, also with another link in between.
    put("dotfiles/ssh-config");
    symlinkSync(join(home, "dotfiles/ssh-config"), join(home, ".ssh/work"));
    symlinkSync(join(home, ".ssh/work"), join(home, "second"));
    for (const way of [".ssh/work", "second"])
      expect((await read(join(home, way))).reason).toContain(CLOSED);

    const environment = { OVERSEER_BRAIN_CREDENTIALS: join(home, "keep/brain.json") };
    mkdirSync(join(home, "keep"));
    symlinkSync(join(home, "dotfiles/ssh-config"), join(home, "keep/brain.json.old"));
    const copy = await read(join(home, "keep/brain.json.old"), { environment });
    expect(copy.reason).toContain(CLOSED);
  });

  test("where the closed place itself is a link", async () => {
    put("stuff/keys/id");
    symlinkSync(join(home, "stuff/keys"), join(home, ".ssh"));
    put("dotfiles/daemon.env");
    mkdirSync(join(home, ".overseer"));
    symlinkSync(join(home, "dotfiles/daemon.env"), join(home, ".overseer/daemon.env"));
    await expectClosed(join(home, "stuff/keys/id"));
    await expectClosed(join(home, "dotfiles/daemon.env"));
  });

  test("by another name for the same file", async () => {
    linkSync(put(".netrc"), join(home, "same.txt"));
    await expectClosed(join(home, "same.txt"));
  });

  test("by another name for a token beside the ledger", async () => {
    const ledger = put("projects/kate/ledger.sqlite", "");
    linkSync(put("projects/kate/my-account.token"), join(home, "same.txt"));
    await expectClosed(join(home, "same.txt"), { ledger });
    // A link with such a name can lead to a file, but an ordinary folder stays open.
    symlinkSync(put("dotfiles/account"), join(home, "projects/kate/other.token"));
    await expectClosed(join(home, "dotfiles/account"), { ledger });
    const plan = put("Documents/plan.txt");
    symlinkSync(dirname(plan), join(home, "projects/kate/papers.token"));
    await expectOpen(plan, { ledger });
    await expectOpen(put("projects/kate/oak.txt"), { ledger });
  });

  test("by another spelling, or by the volume that macOS shows", async () => {
    const closed = await ClosedPlaces.now({ environment: {} });
    for (const path of [".SSH/id", ".Overseer/daemon.env", "library/KEYCHAINS/a"])
      expect(closed.has(join(home, path))).toBe(true);
    expect(closed.has(join("/System/Volumes/Data", home, ".ssh/id"))).toBe(true);
    expect(closed.has(join("/System/Volumes/Data", home, "Documents/a"))).toBe(false);
    await expectClosed(put(".SSH/id"));
  });

  test("a home that is reached through a link", async () => {
    symlinkSync(join(root, "people"), join(root, "home"));
    homedir.mockReturnValue(join(root, "home/robin"));
    await expectClosed(put(".aws/credentials"));
    // Its real name counts before the file that the setting names is there.
    const environment = { OVERSEER_BRAIN_CREDENTIALS: join(root, "home/robin/brain.json") };
    await expectClosed(put("brain.json.77.tmp"), { environment });
  });

  test("a path that changes between the check and the opening", async () => {
    put(".ssh/a.txt");
    const { open } = files;
    const swapped = async (change: () => void, undo: () => void) => {
      const spy = spyOn(files, "open").mockImplementationOnce((...args) => {
        change();
        return open(...args);
      });
      try {
        const reply = await read(join(home, "Documents/a.txt"));
        expect(spy).toHaveBeenCalledTimes(1);
        expect(reply.kind).toBe("unavailable");
        expect(JSON.stringify(reply)).not.toContain(KEY);
      } finally {
        spy.mockRestore();
        undo();
      }
    };
    put("Documents/a.txt", "harmless");
    const [folder, aside] = [join(home, "Documents"), join(home, "aside")];
    // The folder on the way becomes a link, then the file itself does.
    await swapped(
      () => {
        renameSync(folder, aside);
        symlinkSync(join(home, ".ssh"), folder);
      },
      () => {
        rmSync(folder);
        renameSync(aside, folder);
      },
    );
    await swapped(
      () => {
        renameSync(join(folder, "a.txt"), aside);
        symlinkSync(join(home, ".ssh/a.txt"), join(folder, "a.txt"));
      },
      () => {},
    );
  });

  test("a folder that changes while it is listed", async () => {
    put(".ssh/oak-key.txt");
    put("Documents/a.txt");
    const { readdir } = files;
    const list = spyOn(files, "readdir").mockImplementationOnce(((
      path: string,
      options: object,
    ) => {
      rmSync(join(home, "Documents"), { recursive: true });
      symlinkSync(join(home, ".ssh"), join(home, "Documents"));
      return readdir(path, options as { withFileTypes: true });
    }) as typeof readdir);
    try {
      const reply = await find({ folder: join(home, "Documents") });
      expect(reply.kind).toBe("unavailable");
      expect(JSON.stringify(reply)).not.toContain("oak-key");
    } finally {
      list.mockRestore();
    }
  });
});

describe("a search that starts above a closed place", () => {
  test("reads nothing in it and names it as closed", async () => {
    put("a.txt");
    put(".gnupg/id.txt");
    put(".netrc");
    symlinkSync(join(home, ".gnupg"), join(home, "work"));
    symlinkSync(join(home, ".gnupg/id.txt"), join(home, "letter.txt"));
    const { data } = await find({ text: KEY });
    expect(data.found.map(({ path }: { path: string }) => path)).toEqual(["a.txt"]);
    expect(data.closedToWorkers).toEqual({
      count: 4,
      names: [".gnupg/", ".netrc", "letter.txt", "work"],
    });
    // Closed places are not among those it is told to look in itself.
    expect(data).not.toHaveProperty("foldersNotSearched");
    expect(data).not.toHaveProperty("linkedFoldersNotSearched");

    const listed = (await find({})).data;
    expect(listed.found.map(({ path }: { path: string }) => path)).toEqual(["a.txt"]);
    expect(listed.closedToWorkers.names).toContain(".gnupg/");
    expect((await find({ name: "a*" })).data).not.toHaveProperty("closedToWorkers");
  });

  test("does not go into one that has another path", async () => {
    // This folder is not hidden like the others.
    const ledger = put("projects/kate/ledger.sqlite", "");
    put("projects/kate/plugin-state/note.txt");
    const { data } = await find({ text: KEY }, { ledger });
    expect(data).toMatchObject({
      found: [],
      closedToWorkers: { names: ["projects/kate/ledger.sqlite", "projects/kate/plugin-state/"] },
    });
  });
});

test.skipIf(!Bun.which("mkfifo"))("does not wait for a pipe", async () => {
  const pipe = join(home, "pipe");
  Bun.spawnSync(["mkfifo", pipe]);
  expect((await read(pipe)).reason).toBe("This is not a regular file.");
});
