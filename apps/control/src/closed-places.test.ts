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
    ".local/share/keyrings/login.keyring",
    ".local/share/kwalletd/kdewallet.kwl",
    ".aws/credentials",
    ".azure/tokens.json",
    ".docker/config.json",
    ".kube/config",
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
      .concat("Microsoft Edge Canary")
      .map((browser) => `Library/Application Support/${browser}/Default/Cookies`),
    "Library/Application Support/Firefox/Profiles/a.default/logins.json",
    "Library/Safari/History.db",
    "Library/Cookies/Cookies.binarycookies",
    "Library/Containers/com.apple.Safari/Data/Library/Cookies/Cookies.binarycookies",
    "Library/Containers/com.apple.Safari.WebApp.4711/Data/Library/Cookies/Cookies.binarycookies",
    ".config/google-chrome/Default/Cookies",
    ".config/google-chrome-beta/Default/Cookies",
    ".config/chromium/Default/Cookies",
    ".config/BraveSoftware/Brave-Browser/Default/Cookies",
    ".config/microsoft-edge/Default/Cookies",
    ".config/microsoft-edge-dev/Default/Cookies",
    ".config/mozilla/firefox/a.default/logins.json",
    ".mozilla/firefox/a.default/logins.json",
    "snap/firefox/common/.mozilla/firefox/a.default/logins.json",
    "snap/chromium/common/chromium/Default/Cookies",
    ".var/app/org.mozilla.firefox/.mozilla/firefox/a.default/logins.json",
    ".var/app/org.mozilla.firefox/config/mozilla/firefox/a.default/logins.json",
    ".var/app/com.google.Chrome/config/google-chrome/Default/Cookies",
    ".var/app/org.chromium.Chromium/config/chromium/Default/Cookies",
    ".var/app/com.brave.Browser/config/BraveSoftware/Brave-Browser/Default/Cookies",
    ".var/app/com.microsoft.Edge/config/microsoft-edge/Default/Cookies",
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

  test("the folder of the ledger in use, wherever it is", async () => {
    const ledger = put(join(root, "disk/kate/ledger.sqlite"), "");
    for (const name of [
      "ledger.sqlite",
      "ledger.sqlite-wal",
      "ledger.sqlite.v58-before-main-conversation",
      "ledger.sqlite.attachments/a",
      "phone-line-passphrase.key",
      "plugin-state/oauth/a.json",
      "added-later.token",
    ])
      await expectClosed(put(join(dirname(ledger), name)), { ledger });
    await expectOpen(put(join(root, "disk/oak.txt")), { ledger });
  });

  test("beside a ledger in a folder for other things, only what belongs to Overseer", async () => {
    const ledger = put("Documents/ledger.sqlite", "");
    for (const name of [
      "ledger.sqlite",
      "ledger.sqlite-wal",
      "ledger.sqlite.v58-before-main-conversation",
      "onepassword.json",
      "1password-sa.token",
      "phone-line-passphrase.key",
      "phone-line-passphrase.enc",
      "plugin-state/oauth/a.json",
      "diagnostics/a.log",
    ])
      await expectClosed(put(join("Documents", name)), { ledger });
    await expectOpen(put("Documents/ledger of 2025.txt"), { ledger });
    const above = put("ledger.sqlite", "");
    await expectOpen(put("Documents/rent.txt"), { ledger: above });
    const temporary = join(os.tmpdir(), "invented-ledger.sqlite");
    await expectOpen(join(home, "Documents/rent.txt"), {
      ledger: temporary,
      home: "/invented/robin",
    });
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
    await expectClosed(put("keep/brain.json.77.tmp"), { environment });
    await expectOpen(put("keep/one more thing.txt"), { environment });
    await expectOpen(put("keep/one"));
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
    expect(seen).toContain(join(home, ".ssh"));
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
    symlinkSync(join(home, "dotfiles/ssh-config"), join(home, ".ssh/config"));
    symlinkSync(join(home, ".ssh/config"), join(home, "second"));
    for (const way of [".ssh/config", "second"])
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
    put(".ssh/id.txt");
    put(".netrc");
    symlinkSync(join(home, ".ssh"), join(home, "work"));
    symlinkSync(join(home, ".ssh/id.txt"), join(home, "letter.txt"));
    const { data } = await find({ text: KEY });
    expect(data.found.map(({ path }: { path: string }) => path)).toEqual(["a.txt"]);
    expect(data.closedToWorkers).toEqual({
      count: 4,
      names: [".netrc", ".ssh/", "letter.txt", "work"],
    });
    // Closed places are not among those it is told to look in itself.
    expect(data).not.toHaveProperty("foldersNotSearched");
    expect(data).not.toHaveProperty("linkedFoldersNotSearched");

    const listed = (await find({})).data;
    expect(listed.found.map(({ path }: { path: string }) => path)).toEqual(["a.txt"]);
    expect(listed.closedToWorkers.names).toContain(".ssh/");
    expect((await find({ name: "a*" })).data).not.toHaveProperty("closedToWorkers");
  });

  test("does not go into one that has another path", async () => {
    // Only the ledger's folder is closed here, and it is not hidden like the others.
    const ledger = put("projects/kate/data/ledger.sqlite", "");
    put("projects/kate/data/note.txt");
    const { data } = await find({ text: KEY }, { ledger });
    expect(data).toMatchObject({
      found: [],
      closedToWorkers: { names: ["projects/kate/data/"] },
    });
  });
});

test.skipIf(!Bun.which("mkfifo"))("does not wait for a pipe", async () => {
  const pipe = join(home, "pipe");
  Bun.spawnSync(["mkfifo", pipe]);
  expect((await read(pipe)).reason).toBe("This is not a regular file.");
});
