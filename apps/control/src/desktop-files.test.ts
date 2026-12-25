import { describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
  utimesSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate } from "node:timers/promises";
import { DesktopAccess } from "./desktop-access.ts";
import {
  createDesktopFiles,
  desktopFileRefusals,
  desktopFileTools,
  isDesktopFileRead,
  type DesktopFiles,
  type DesktopFilesResult,
  type FileOutcome,
} from "./desktop-files.ts";
import { openDesktopRoot, type DesktopRoot } from "./desktop-files-native.ts";

const list = "desktop_list_folder";
const find = "desktop_find_entries";
const metadata = "desktop_entry_metadata";
const move = "desktop_move_file";
const rename = "desktop_rename_file";
const owner = {
  sessionId: "mac",
  ownerId: "owner",
  connectionEpoch: 3,
  threadGeneration: 2,
  contextEpoch: 1,
};
type Grant = Parameters<DesktopFiles["invoke"]>[2];

const identity = (path: string) => {
  const { dev, ino } = statSync(path, { bigint: true });
  return { dev: String(dev), ino: String(ino) };
};

function countedRoot(counts: {
  inspects: number;
  entryInspects: number;
  directoryScans: number;
  renames: number;
}) {
  return (path: string): DesktopRoot | undefined => {
    const native = openDesktopRoot(path);
    if (!native) return;
    return {
      inspect(relative) {
        counts.inspects++;
        return native.inspect(relative);
      },
      inspectEntry(relative) {
        counts.entryInspects++;
        return native.inspectEntry(relative);
      },
      pinned: () => native.pinned(),
      *names(relative, expected) {
        counts.directoryScans++;
        yield* native.names(relative, expected);
      },
      sourceDescriptor: () => native.sourceDescriptor(),
      rename(from, to, source) {
        counts.renames++;
        return native.rename(from, to, source);
      },
      close: () => native.close(),
    };
  };
}

function fixture(outcome?: FileOutcome) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "desktop-files-")));
  const root = join(base, "Work");
  const outside = join(base, "Elsewhere");
  mkdirSync(root);
  mkdirSync(outside);
  mkdirSync(join(root, "Ready"));
  mkdirSync(join(root, "Archive"));
  writeFileSync(join(root, "alpha.txt"), "synthetic-only");
  writeFileSync(join(root, "alpha-copy.txt"), "control");
  const expected = identity(root);
  const work = { inspects: 0, entryInspects: 0, directoryScans: 0, renames: 0 };
  const service = createDesktopFiles(root, expected, outcome, undefined, countedRoot(work))!;
  const stop = new AbortController();
  let next = 0;
  const grant = (): Grant => ({
    signal: stop.signal,
    isCurrent: () => true,
    toolCallId: String(++next),
    input: { ready: async () => true, dispatchable: () => true, speechEpoch: () => 0 },
  });
  const invoke = (name: string, args: unknown = {}, call = grant()) =>
    service.invoke(name, args, call);
  return {
    base,
    root,
    outside,
    expected,
    identity,
    work,
    service,
    stop,
    grant,
    invoke,
    [Symbol.dispose]() {
      service?.dispose();
      rmSync(base, { recursive: true });
    },
  };
}

function entries(result: DesktopFilesResult) {
  if (result.kind !== "entries") throw new Error("Expected folder discovery");
  return result;
}
function handle(result: DesktopFilesResult, name: string) {
  const match = entries(result).entries.find((item) => item.name === name);
  if (!match) throw new Error("Missing test handle");
  return match.handle;
}

describe.if(process.platform === "darwin")("named child of the original Finder folder", () => {
  test("independent reads issue normal checked handles without first listing unrelated siblings", async () => {
    using f = fixture();
    writeFileSync(join(f.root, "Ready", "brief.txt"), "example");
    const [first, second] = await Promise.all([
      f.invoke(list, { child: "Ready" }),
      f.invoke(list, { folder: "root", child: "Archive" }),
    ]);
    const from = entries(first);
    const to = entries(second);
    expect(from).toMatchObject({
      folderName: "Ready",
      complete: true,
      entries: [{ name: "brief.txt" }],
    });
    expect(to).toMatchObject({ folderName: "Archive", complete: true, entries: [] });
    expect(JSON.stringify([from, to])).not.toContain("alpha");
    expect(from.folder).not.toBe(from.root.handle);
    const source = handle(from, "brief.txt");
    expect(await f.invoke(move, { source, folder: to.folder })).toMatchObject({
      effect: "verified",
    });
    expect(handle(await f.invoke(list), "Ready")).toBe(from.folder);
    expect(readFileSync(join(f.root, "Archive", "brief.txt"), "utf8")).toBe("example");
  });

  test("only one exact visible folder name resolves, without links, paths, hidden entries or fallback", async () => {
    using f = fixture();
    mkdirSync(join(f.root, ".hidden"));
    mkdirSync(join(f.root, "root"));
    symlinkSync(f.outside, join(f.root, "Linked"));
    writeFileSync(join(f.outside, "never-read.txt"), "private");
    for (const child of [
      "",
      " ",
      ".hidden",
      ".",
      "..",
      "../Elsewhere",
      "/tmp",
      "Ready/..",
      "Ready\\",
      "Ready:",
      "Ready\0more",
      "a".repeat(256),
    ]) {
      expect(await f.invoke(list, { child })).toMatchObject({ code: "InvalidArguments" });
    }
    for (const child of ["ready", "Absent", "Linked", "alpha.txt"]) {
      expect(await f.invoke(list, { child })).toMatchObject({ code: "StaleEntry" });
    }
    const original = entries(await f.invoke(list));
    const literal = entries(await f.invoke(list, { child: "root" }));
    expect(literal.folder).toBe(handle(original, "root"));
    expect(await f.invoke(list, { child: "Ready", folder: literal.folder })).toMatchObject({
      code: "InvalidArguments",
    });
    expect(await f.invoke(list, { child: "Ready", folder: original.root.handle })).toMatchObject({
      code: "InvalidArguments",
    });
    expect(await f.invoke(find, { child: "Ready", name: "alpha" })).toMatchObject({
      code: "InvalidArguments",
    });
    expect(
      await f.invoke(move, { source: handle(original, "alpha.txt"), child: "Ready" }),
    ).toMatchObject({ code: "InvalidArguments" });
  });

  test("a cursor keeps the original directory, and a replacement needs fresh handles", async () => {
    using f = fixture();
    const dir = join(f.root, "Ready");
    for (let i = 0; i < 68; i++) writeFileSync(join(dir, "item" + i), "");
    const first = entries(await f.invoke(list, { child: "Ready" }));
    expect(first.truncated).toBe(true);
    const cursor = first.cursor!;
    expect(await f.invoke(list, { child: "Ready", cursor })).toMatchObject({
      code: "InvalidArguments",
    });
    const last = entries(await f.invoke(list, { cursor }));
    expect(last.folder).toBe(first.folder);
    expect(first.entries.length + last.entries.length).toBe(68);
    renameSync(dir, join(f.root, "Previous"));
    mkdirSync(dir);
    expect(await f.invoke(list, { cursor })).toMatchObject({ code: "StaleEntry" });
    const fresh = entries(await f.invoke(list, { child: "Ready" }));
    expect(fresh.folder).not.toBe(first.folder);
    expect(
      await f.invoke(move, { source: first.entries[0]!.handle, folder: fresh.folder }),
    ).toMatchObject({ code: "StaleEntry" });
    expect(readdirSync(dir)).toEqual([]);
    f.stop.abort();
    expect(await f.invoke(list, { child: "Ready" })).toMatchObject({ kind: "cancelled" });
  });

  test("the literal pinned root name as child lists the root unless something visible there has that name", async () => {
    using f = fixture();
    const { dlopen } = require("bun:ffi") as typeof import("bun:ffi");
    const libc = dlopen("/usr/lib/libSystem.B.dylib", {
      chflags: { args: ["ptr", "u32"], returns: "i32" },
    });
    const hiddenRootChild = join(f.root, "Work");
    try {
      const root = entries(await f.invoke(list, { folder: "root" }));
      for (const args of [{ child: "Work" }, { folder: "root", child: "Work" }])
        expect(entries(await f.invoke(list, args))).toEqual(root);

      // Hidden same-named child behaves identically to absent so hidden entries are never leaked.
      mkdirSync(hiddenRootChild);
      expect(libc.symbols.chflags(Buffer.from(hiddenRootChild + "\0"), 0x8000)).toBe(0);
      const besideHidden = entries(await f.invoke(list, { child: "Work" }));
      expect(besideHidden).toEqual(entries(await f.invoke(list, { folder: "root" })));
      expect(besideHidden.folder).toBe(besideHidden.root.handle);
      expect(besideHidden.entries.map((entry) => entry.name)).not.toContain("Work");
      expect(libc.symbols.chflags(Buffer.from(hiddenRootChild + "\0"), 0)).toBe(0);
      rmSync(hiddenRootChild, { recursive: true });

      // Wrong case or non-root child names keep the generic StaleEntry refusal.
      for (const child of ["work", "Absent", "Elsewhere"]) {
        expect(await f.invoke(list, { child })).toEqual({
          kind: "refused",
          code: "StaleEntry",
          reason: desktopFileRefusals.StaleEntry,
        });
      }

      // Non-folder, symlink, or case-different child at the root name keeps generic StaleEntry.
      writeFileSync(join(f.root, "Work"), "not-a-folder");
      expect(await f.invoke(list, { child: "Work" })).toEqual({
        kind: "refused",
        code: "StaleEntry",
        reason: desktopFileRefusals.StaleEntry,
      });
      rmSync(join(f.root, "Work"));

      symlinkSync(f.outside, join(f.root, "Work"));
      expect(await f.invoke(list, { child: "Work" })).toEqual({
        kind: "refused",
        code: "StaleEntry",
        reason: desktopFileRefusals.StaleEntry,
      });
      rmSync(join(f.root, "Work"));

      // Finder alias at the root name is omitted, not absent -> generic StaleEntry.
      const setxattr = dlopen("/usr/lib/libSystem.B.dylib", {
        setxattr: { args: ["ptr", "ptr", "ptr", "u64", "u32", "i32"], returns: "i32" },
      });
      try {
        const aliasPath = join(f.root, "Work");
        writeFileSync(aliasPath, "");
        const aliasInfo = Buffer.alloc(32);
        aliasInfo.writeUInt16BE(0x8000, 8);
        expect(
          setxattr.symbols.setxattr(
            Buffer.from(aliasPath + "\0"),
            Buffer.from("com.apple.FinderInfo\0"),
            aliasInfo,
            32,
            0,
            0,
          ),
        ).toBe(0);
        expect(await f.invoke(list, { child: "Work" })).toEqual({
          kind: "refused",
          code: "StaleEntry",
          reason: desktopFileRefusals.StaleEntry,
        });
        rmSync(aliasPath);
      } finally {
        setxattr.close();
      }

      mkdirSync(join(f.root, "work"));
      expect(await f.invoke(list, { child: "Work" })).toEqual({
        kind: "refused",
        code: "StaleEntry",
        reason: desktopFileRefusals.StaleEntry,
      });
      rmSync(join(f.root, "work"), { recursive: true });

      // A genuine visible subfolder with the same literal name as the root still resolves and proves moves.
      mkdirSync(join(f.root, "Work"));
      writeFileSync(join(f.root, "Work", "nested.txt"), "inside-same-named-child");
      const sameNamed = entries(await f.invoke(list, { child: "Work" }));
      expect(sameNamed).toMatchObject({
        folderName: "Work",
        complete: true,
        entries: [{ name: "nested.txt", type: "file" }],
      });
      expect(sameNamed.folder).not.toBe(sameNamed.root.handle);
      const ready = entries(await f.invoke(list, { child: "Ready" }));
      expect(
        await f.invoke(move, {
          source: handle(sameNamed, "nested.txt"),
          folder: ready.folder,
        }),
      ).toMatchObject({
        kind: "action",
        completed: true,
        effect: "verified",
        proof: {
          kind: "file_moved",
          folder: ready.folder,
          folderName: "Ready",
          sourceFolderName: "Work",
          name: "nested.txt",
          sourceAbsent: true,
        },
      });
      expect(readFileSync(join(f.root, "Ready", "nested.txt"), "utf8")).toBe(
        "inside-same-named-child",
      );
      expect(existsSync(join(f.root, "Work", "nested.txt"))).toBe(false);
    } finally {
      if (existsSync(hiddenRootChild)) {
        libc.symbols.chflags(Buffer.from(hiddenRootChild + "\0"), 0);
      }
      libc.close();
    }
  });

  test("root-name child listing preserves NFC literal rules, stale-root races, correction scope, and Stop", async () => {
    const base = realpathSync(mkdtempSync(join(tmpdir(), "desktop-files-nfc-")));
    const nfc = "R\u00e9sum\u00e9";
    const nfd = "Re\u0301sume\u0301";
    const rootPath = join(base, nfc);
    const outsidePath = join(base, "Elsewhere");
    mkdirSync(rootPath);
    mkdirSync(outsidePath);
    const svc = createDesktopFiles(rootPath, identity(rootPath))!;
    const stop = new AbortController();
    let callNum = 0;
    const makeGrant = (): Grant => ({
      signal: stop.signal,
      isCurrent: () => true,
      toolCallId: `nfc-${++callNum}`,
      input: { ready: async () => true, dispatchable: () => true, speechEpoch: () => 0 },
    });
    try {
      const rootListing = entries(await svc.invoke(list, { folder: "root" }, makeGrant()));
      const actualRootName = rootListing.root.name;
      const otherForm = actualRootName === nfc ? nfd : nfc;

      // The exact root name lists the root. Its other NFC/NFD form does not.
      expect(entries(await svc.invoke(list, { child: actualRootName }, makeGrant())).folder).toBe(
        rootListing.root.handle,
      );

      expect(await svc.invoke(list, { child: otherForm }, makeGrant())).toEqual({
        kind: "refused",
        code: "StaleEntry",
        reason: desktopFileRefusals.StaleEntry,
      });

      // A child stored in the other Unicode normalization form is NOT absent -> generic StaleEntry.
      mkdirSync(join(rootPath, otherForm));
      const actualChild = readdirSync(rootPath)[0];
      if (actualChild && actualChild !== actualRootName) {
        expect(await svc.invoke(list, { child: actualRootName }, makeGrant())).toEqual({
          kind: "refused",
          code: "StaleEntry",
          reason: desktopFileRefusals.StaleEntry,
        });
        const resolvedOther = entries(await svc.invoke(list, { child: actualChild }, makeGrant()));
        expect(resolvedOther.folder).not.toBe(rootListing.root.handle);
        expect(resolvedOther.folderName).toBe(actualChild);
      }
      rmSync(join(rootPath, otherForm), { recursive: true });

      // A correction can list the intact root by name and still rejects wrong roots.
      const outcome: FileOutcome = {};
      using corr = fixture(outcome);
      const corrRoot = entries(await corr.invoke(list));
      expect(
        await corr.invoke(move, {
          source: handle(corrRoot, "alpha.txt"),
          folder: handle(corrRoot, "Archive"),
        }),
      ).toMatchObject({ effect: "verified" });
      corr.service.dispose();
      const correcting = createDesktopFiles(corr.root, corr.expected, {
        correcting: outcome.verified,
      })!;
      try {
        const named = entries(await correcting.invoke(list, { child: "Work" }, corr.grant()));
        expect(named.folder).toBe(named.root.handle);
        expect(
          createDesktopFiles(corr.outside, undefined, { correcting: outcome.verified }),
        ).toBeUndefined();
      } finally {
        correcting.dispose();
      }

      // Speech change during readiness refuses with SpeechChanged rather than listing the root.
      const speechGrant = makeGrant();
      speechGrant.input.ready = async () => {
        speechGrant.input.speechEpoch = () => 1;
        return true;
      };
      expect(await svc.invoke(list, { child: actualRootName }, speechGrant)).toMatchObject({
        kind: "refused",
        code: "SpeechChanged",
      });

      // Replacing the pinned root during readiness returns generic StaleEntry (root is no longer accessible).
      const raceGrant = makeGrant();
      raceGrant.input.ready = async () => {
        renameSync(rootPath, join(outsidePath, "moved-root"));
        mkdirSync(rootPath);
        return true;
      };
      expect(await svc.invoke(list, { child: actualRootName }, raceGrant)).toEqual({
        kind: "refused",
        code: "StaleEntry",
        reason: desktopFileRefusals.StaleEntry,
      });

      // Removing the pinned root entirely fails closed as FileUnavailable.
      rmSync(rootPath, { recursive: true });
      expect(await svc.invoke(list, { child: actualRootName }, makeGrant())).toEqual({
        kind: "refused",
        code: "FileUnavailable",
        reason: desktopFileRefusals.FileUnavailable,
      });

      // Stop still cancels immediately even when child matches pinned root name.
      stop.abort();
      expect(await svc.invoke(list, { child: actualRootName }, makeGrant())).toEqual({
        kind: "cancelled",
        dispatched: false,
      });
    } finally {
      svc.dispose();
      rmSync(base, { recursive: true });
    }
  });
});

test
  .if(process.platform === "darwin")
  .each(["unchanged", "changed", "replaced", "renamed", "other root"])(
  "a completed file correction can change only the same file in a freshly checked root (%s)",
  async (event) => {
    const outcome: FileOutcome = {};
    using f = fixture(outcome);
    const from = await f.invoke(list);
    const source = handle(from, "alpha.txt");
    const folder = handle(from, "Archive");
    const result = await f.invoke(move, { source, folder });
    expect(result).toMatchObject({ effect: "verified" });
    f.service.dispose();
    const receipt = JSON.stringify(outcome.verified);
    expect(outcome.verified).toHaveLength(1);
    for (const secret of [source, folder, "alpha", f.root, "Archive"])
      expect(receipt).not.toContain(secret);
    const file = join(f.root, "Archive", "alpha.txt");
    const again = { correcting: outcome.verified };
    if (event === "other root") {
      expect(createDesktopFiles(f.outside, undefined, again)).toBeUndefined();
      return;
    }
    if (event === "changed") writeFileSync(file, "different");
    if (event === "replaced") {
      renameSync(file, join(f.outside, "old.txt"));
      writeFileSync(file, "synthetic-only");
    }
    if (event === "renamed") renameSync(file, join(f.root, "Archive", "new.txt"));
    // Same name, same contents, different file at the original location.
    writeFileSync(join(f.root, "alpha.txt"), "synthetic-only");
    const fresh = createDesktopFiles(f.root, f.expected, again)!;
    try {
      const byName = entries(await fresh.invoke(list, { child: "Archive" }, f.grant()));
      expect(byName.folder).not.toBe(folder);
      expect(byName.entries[0]!.earlierChange === true).toBe(event === "unchanged");
      const current = entries(await fresh.invoke(list, {}, f.grant()));
      expect(current.entries.find((e) => e.name === "Archive")?.earlierDestination).toBe(true);
      const ready = handle(current, "Ready");
      const fake = handle(current, "alpha.txt");
      expect(await fresh.invoke(move, { source: fake, folder: ready }, f.grant())).toMatchObject({
        kind: "refused",
        code: "StaleEntry",
      });
      const saved = entries(
        await fresh.invoke(list, { folder: handle(current, "Archive") }, f.grant()),
      );
      const item = saved.entries[0]!;
      expect(item.handle).toBe(byName.entries[0]!.handle);
      expect(item.earlierChange === true).toBe(event === "unchanged");
      expect(item.handle).not.toBe(source);
      const change = await fresh.invoke(move, { source: item.handle, folder: ready }, f.grant());
      expect(change.kind).toBe(event === "unchanged" ? "action" : "refused");
      expect(existsSync(join(f.root, "Ready", item.name))).toBe(event === "unchanged");
      expect(existsSync(join(f.root, "alpha.txt"))).toBe(true);
    } finally {
      fresh.dispose();
    }
  },
);

test("the first file lookup needs no handle and never offers a placeholder capability", () => {
  const listing = desktopFileTools.find((tool) => tool.name === list)!;
  const search = desktopFileTools.find((tool) => tool.name === find)!;
  expect(listing.inputSchema.safeParse({}).success).toBe(true);
  expect(search.inputSchema.safeParse({ name: "Inbox" }).success).toBe(true);
  for (const placeholder of [
    "00000000-0000-0000-0000-000000000000",
    "ffffffff-ffff-ffff-ffff-ffffffffffff",
  ]) {
    for (const tool of desktopFileTools) {
      expect(JSON.stringify(tool.inputSchema.toJSONSchema({ io: "input" }))).not.toContain(
        placeholder,
      );
    }
    expect(listing.inputSchema.safeParse({ folder: placeholder }).success).toBe(false);
    expect(listing.inputSchema.safeParse({ cursor: placeholder }).success).toBe(false);
    expect(search.inputSchema.safeParse({ name: "Inbox", folder: placeholder }).success).toBe(
      false,
    );
  }
  expect(listing.description).toContain('{"folder":"root"}');
  expect(listing.description).toContain("without a folder handle or cursor");
  expect(listing.description.length).toBeLessThanOrEqual(584);
  const listSchemaJson = listing.inputSchema.toJSONSchema({ io: "input" }) as {
    properties?: { child?: { description?: string } };
  };
  const childDesc = listSchemaJson.properties?.child?.description ?? "";
  expect(childDesc).toContain("not the root itself");
  expect(childDesc).toContain("never pass a folder handle or cursor");
  expect(childDesc.length).toBeLessThanOrEqual(133);
  const rootHandle = crypto.randomUUID();
  const invalidWithHandle = listing.inputSchema.safeParse({
    child: "Drawings",
    folder: rootHandle,
  });
  expect(invalidWithHandle.success).toBe(false);
  if (!invalidWithHandle.success) {
    expect(invalidWithHandle.error.issues.every((issue) => issue.path.length === 0)).toBe(true);
  }
  expect(listing.inputSchema.safeParse({ child: "Drawings" }).success).toBe(true);
  expect(listing.inputSchema.safeParse({ child: "Drawings", folder: "root" }).success).toBe(true);
  expect(listing.inputSchema.safeParse({ folder: rootHandle }).success).toBe(true);
  for (const tool of [listing, search]) {
    const schema = JSON.stringify(tool.inputSchema.toJSONSchema({ io: "input" }));
    expect(schema).toContain("Omit cursor");
    expect(schema).toContain("same truncated listing or search");
  }
});

test("all file tools require strict raw arguments and opaque handles", () => {
  expect(desktopFileTools.filter((t) => isDesktopFileRead(t.name)).map((t) => t.name)).toEqual([
    list,
    find,
    metadata,
    "desktop_claim_revealed_file",
  ]);
  for (const tool of desktopFileTools) {
    expect(tool.validateRawArguments).toBe(true);
    expect(tool.inputSchema.safeParse({ path: "outside" }).success).toBe(false);
  }
  const listSchema = desktopFileTools.find((t) => t.name === list)!.inputSchema;
  const findSchema = desktopFileTools.find((t) => t.name === find)!.inputSchema;
  for (const badCursor of ["", "0", "../outside", "offset:64", "entry-064.txt"]) {
    expect(listSchema.safeParse({ cursor: badCursor }).success).toBe(false);
    expect(findSchema.safeParse({ name: "entry", cursor: badCursor }).success).toBe(false);
  }
  expect(listSchema.safeParse({ cursor: crypto.randomUUID() }).success).toBe(true);
  expect(findSchema.safeParse({ name: "entry", cursor: crypto.randomUUID() }).success).toBe(true);
  const schema = desktopFileTools.find((t) => t.name === rename)!.inputSchema;
  for (const name of [
    "",
    ".",
    "..",
    ".hidden",
    "../outside",
    "a/b",
    "a:b",
    "a\\b",
    "a\0b",
    "a\nb",
    "\ud800",
    "é".repeat(130),
  ])
    expect(schema.safeParse({ source: crypto.randomUUID(), new_name: name }).success).toBe(false);
});

describe.skipIf(process.platform !== "darwin")("native Mac files", () => {
  test("the original folder selector is a read, never a source or destination handle", async () => {
    using f = fixture();
    const found = entries(await f.invoke(list, { folder: "root" }));
    expect(found.folder).toEqual(found.root.handle);
    expect(entries(await f.invoke(find, { folder: "root", name: "alpha" })).entries).toHaveLength(
      2,
    );
    for (const folder of ["null", "/", "..", "home", "Inbox"]) {
      expect(await f.invoke(list, { folder })).toMatchObject({
        kind: "refused",
        code: "InvalidArguments",
      });
    }
    const source = handle(found, "alpha.txt");
    expect(await f.invoke(move, { source, folder: "root" })).toMatchObject({
      kind: "refused",
      code: "InvalidArguments",
    });
    expect(await f.invoke(move, { source: "root", folder: handle(found, "Ready") })).toMatchObject({
      kind: "refused",
      code: "InvalidArguments",
    });
    expect(await f.invoke(list, { folder: crypto.randomUUID() })).toMatchObject({
      kind: "refused",
      code: "StaleEntry",
    });
    expect(readFileSync(join(f.root, "alpha.txt"), "utf8")).toBe("synthetic-only");
  });

  test("the host pins a physical directory and matches the Finder identity", () => {
    using f = fixture();
    expect(f.service).toBeDefined();
    for (const field of ["dev", "ino"])
      expect(createDesktopFiles(f.root, { ...f.expected, [field]: "0" })).toBeUndefined();
    symlinkSync(f.root, join(f.base, "shortcut"));
    for (const path of [
      "",
      "/",
      "relative",
      join(f.base, "shortcut"),
      join(f.base, "shortcut", "Ready"),
      f.root + "/..",
      f.root + "\0suffix",
    ])
      expect(createDesktopFiles(path)).toBeUndefined();
  });

  test("the enumeration descriptor must still name the confirmed directory", () => {
    using f = fixture();
    const native = openDesktopRoot(f.root)!;
    try {
      const original = native.inspect("Ready");
      if (!original || original === "absent") throw new Error("Missing test folder");
      const stream = native.names("Ready", original);
      renameSync(join(f.root, "Ready"), join(f.outside, "old"));
      mkdirSync(join(f.root, "Ready"));
      expect(() => stream.next()).toThrow();
    } finally {
      native.close();
    }
  });

  test("the rename syscall itself refuses path escape and symlink substitution", () => {
    using f = fixture();
    const native = openDesktopRoot(f.root)!;
    try {
      symlinkSync(f.outside, join(f.root, "link"));
      for (const to of ["../Elsewhere/result", "link/result", join(f.outside, "result")])
        expect(native.rename("alpha.txt", to)).not.toBe(0);
      expect(existsSync(join(f.root, "alpha.txt"))).toBe(true);
      expect(readdirSync(f.outside)).toEqual([]);
    } finally {
      native.close();
    }
  });

  test.each([
    ["America/St_Johns", "2026-01-04T05:06:07Z", "2026-01-04T01:36:07-03:30"],
    ["America/St_Johns", "2026-07-04T05:06:07Z", "2026-07-04T02:36:07-02:30"],
    ["Asia/Kolkata", "2026-07-04T20:06:07Z", "2026-07-05T01:36:07+05:30"],
  ])("a file's date is this Mac's local time in %s at %s", async (zone, changed, local) => {
    const before = process.env.TZ;
    process.env.TZ = zone;
    try {
      using f = fixture();
      writeFileSync(join(f.root, "Ready", "target.txt"), "synthetic");
      utimesSync(join(f.root, "Ready", "target.txt"), new Date(changed), new Date(changed));
      const folder = handle(entries(await f.invoke(list)), "Ready");
      const entry = handle(entries(await f.invoke(list, { folder })), "target.txt");
      expect(await f.invoke(metadata, { entry })).toMatchObject({
        entry: { modifiedAt: local },
        folderName: "Ready",
      });
    } finally {
      if (before === undefined) delete process.env.TZ;
      else process.env.TZ = before;
    }
  });

  test("discovery is bounded, nonrecursive and returns every ambiguous match without selecting one", async () => {
    using f = fixture();
    writeFileSync(join(f.root, "Ready", "alpha.txt"), "nested");
    writeFileSync(join(f.root, "Résumé"), "synthetic");
    const result = entries(await f.invoke(find, { name: "ALPHA" }));
    expect(result.entries.map((e) => e.name).toSorted()).toEqual(["alpha-copy.txt", "alpha.txt"]);
    expect(result.root).toMatchObject({ name: "Work", type: "folder", handle: result.folder });
    expect(result.truncated).toBe(false);
    expect(JSON.stringify(result)).not.toContain(f.root);
    expect(JSON.stringify(result)).not.toContain("synthetic-only");
    expect(entries(await f.invoke(find, { name: "re\u0301sume\u0301" })).entries).toHaveLength(1);
    const entry = handle(result, "alpha.txt");
    expect(await f.invoke(metadata, { entry })).toMatchObject({
      kind: "metadata",
      entry: { name: "alpha.txt", type: "file", sizeBytes: 14 },
    });
    for (let i = 0; i < 80; i++) writeFileSync(join(f.root, "item-" + i), "");
    const page = entries(await f.invoke(list));
    expect(page.truncated).toBe(true);
    expect(page.entries.length).toBeLessThanOrEqual(64);
  });

  test("ordinary moves cannot rewrite a spoken filename or accept a proposed spelling", async () => {
    using f = fixture();
    const before = join(f.root, "launch-brief.txt");
    writeFileSync(before, "written by the owner");
    const initial = await f.invoke(list);
    const source = handle(initial, "launch-brief.txt");
    const folder = handle(initial, "Archive");
    const args = { source, folder, new_name: "Launch Brief.txt" };
    expect(await f.invoke(move, args)).toMatchObject({ kind: "refused", code: "InvalidArguments" });
    expect(readFileSync(before, "utf8")).toBe("written by the owner");
    expect(readdirSync(join(f.root, "Archive"))).toEqual([]);
    expect(
      desktopFileTools.find((tool) => tool.name === move)!.inputSchema.safeParse(args).success,
    ).toBe(false);
    expect(await f.invoke(move, { source, folder })).toMatchObject({
      kind: "action",
      effect: "verified",
      proof: { kind: "file_moved", name: "launch-brief.txt", sourceAbsent: true },
    });
    expect(readdirSync(join(f.root, "Archive"))).toEqual(["launch-brief.txt"]);
  });

  test("an explicit rename can change the folder in the same exclusive operation", async () => {
    using f = fixture();
    using foreign = fixture();
    const original = f.identity(join(f.root, "alpha.txt"));
    const root = await f.invoke(list);
    const source = handle(root, "alpha.txt"),
      folder = handle(root, "Ready");
    const new_name = "Renamed.txt";
    const mixed = await f.invoke(rename, {
      source,
      folder: handle(await foreign.invoke(list), "Ready"),
      new_name,
    });
    expect(mixed).toMatchObject({ kind: "refused", code: "StaleEntry" });
    expect(existsSync(join(f.root, new_name))).toBe(false);
    const result = await f.invoke(rename, { source, folder, new_name });
    expect(result).toMatchObject({
      kind: "action",
      effect: "verified",
      proof: {
        kind: "file_renamed",
        name: new_name,
        folder,
        folderName: "Ready",
        sourceAbsent: true,
      },
    });
    expect(f.identity(join(f.root, "Ready", new_name))).toEqual(original);
    expect(existsSync(join(f.root, new_name))).toBe(false);
    expect(existsSync(join(f.root, "alpha.txt"))).toBe(false);
  });

  test("move and rename verify a fresh destination identity and absence at the source", async () => {
    using f = fixture();
    const original = f.identity(join(f.root, "alpha.txt"));
    const control = f.identity(join(f.root, "alpha-copy.txt"));
    const initial = await f.invoke(list);
    const folder = handle(initial, "Ready");
    const source = handle(initial, "alpha.txt");
    expect(await f.invoke(move, { source, folder })).toMatchObject({
      kind: "action",
      completed: true,
      effect: "verified",
      proof: {
        kind: "file_moved",
        folder,
        folderName: "Ready",
        name: "alpha.txt",
        sourceAbsent: true,
      },
    });
    expect(await f.invoke(metadata, { entry: source })).toMatchObject({ code: "StaleEntry" });
    const nested = await f.invoke(list, { folder });
    const again = handle(nested, "alpha.txt");
    expect(await f.invoke(rename, { source: again, new_name: "résumé.txt" })).toMatchObject({
      kind: "action",
      effect: "verified",
      proof: { kind: "file_renamed", name: "résumé.txt", folderName: "Ready", sourceAbsent: true },
    });
    expect(f.identity(join(f.root, "Ready", "résumé.txt"))).toEqual(original);
    expect(f.identity(join(f.root, "alpha-copy.txt"))).toEqual(control);
    expect(readdirSync(join(f.root, "Archive"))).toEqual([]);
    expect(existsSync(join(f.root, "alpha.txt"))).toBe(false);
    expect(existsSync(join(f.root, "Ready", "alpha.txt"))).toBe(false);
  });

  test("existing names, folded aliases, and a late collision cannot be overwritten", async () => {
    using f = fixture();
    const destination = join(f.root, "Ready", "Résumé");
    writeFileSync(destination, "unchanged");
    const original = f.identity(destination);
    const initial = await f.invoke(list);
    const source = handle(initial, "alpha.txt");
    const folder = handle(initial, "Ready");
    for (const new_name of ["Résumé", "Re\u0301sume\u0301", "résumé"]) {
      // On a case-sensitive volume the latter may really be a different name.
      if (existsSync(join(f.root, "Ready", new_name)))
        expect(await f.invoke(rename, { source, folder, new_name })).toMatchObject({
          kind: "refused",
          code: "DestinationExists",
        });
    }
    const native = openDesktopRoot(f.root)!;
    try {
      expect(native.inspect("late")).toBe("absent");
      writeFileSync(join(f.root, "late"), "control");
      expect(native.rename("alpha.txt", "late")).toBe(17);
    } finally {
      native.close();
    }
    expect(f.identity(destination)).toEqual(original);
    expect(existsSync(join(f.root, "alpha.txt"))).toBe(true);
  });

  test("no path arguments, unlisted source names, foreign handles, aliases, links or directory moves", async () => {
    using f = fixture();
    using other = fixture();
    symlinkSync(f.outside, join(f.root, "external"));
    symlinkSync(join(f.root, "Ready"), join(f.root, "internal"));
    writeFileSync(join(f.outside, "control"), "control");
    linkSync(join(f.outside, "control"), join(f.root, "linked"));
    writeFileSync(join(f.root, ".hidden"), "hidden");
    // Finder aliases are regular files with kIsAlias in the Finder flags.
    const { dlopen } = require("bun:ffi") as typeof import("bun:ffi");
    const lib = dlopen("/usr/lib/libSystem.B.dylib", {
      setxattr: { args: ["ptr", "ptr", "ptr", "u64", "u32", "i32"], returns: "i32" },
    });
    const alias = join(f.root, "Alias");
    writeFileSync(alias, "");
    const info = Buffer.alloc(32);
    info.writeUInt16BE(0x8000, 8);
    expect(
      lib.symbols.setxattr(
        Buffer.from(alias + "\0"),
        Buffer.from("com.apple.FinderInfo\0"),
        info,
        32,
        0,
        0,
      ),
    ).toBe(0);
    lib.close();
    const initial = entries(await f.invoke(list));
    expect(initial.entries.map((e) => e.name).toSorted()).toEqual([
      "Archive",
      "Ready",
      "alpha-copy.txt",
      "alpha.txt",
    ]);
    const source = handle(initial, "alpha.txt");
    const folder = handle(initial, "Ready");
    const foreign = handle(await other.invoke(list), "Ready");
    for (const args of [
      { source, folder: foreign },
      { source: folder, folder },
      { source, folder: source },
      { source: "alpha.txt", folder },
      { source, folder: f.outside },
      { source, folder, new_name: "../out" },
    ]) {
      const result = await f.invoke(move, args);
      expect(result.kind).toBe("refused");
      expect(JSON.stringify(result)).not.toContain(f.base);
    }
    expect(readdirSync(f.outside)).toEqual(["control"]);
  });

  for (const swap of ["root", "folder", "link", "source", "modified", "case"] as const) {
    test("rejects stale handles after changing " + swap + " during readiness", async () => {
      using f = fixture();
      const initial = await f.invoke(list);
      const source = handle(initial, "alpha.txt");
      const folder = handle(initial, "Ready");
      const grant = f.grant();
      grant.input.ready = async () => {
        const path = join(f.root, "alpha.txt");
        const ready = join(f.root, "Ready");
        if (swap === "root") {
          renameSync(f.root, join(f.outside, "old"));
          mkdirSync(f.root);
        } else if (swap === "source") {
          renameSync(path, join(f.outside, "old"));
          writeFileSync(path, "replacement");
        } else if (swap === "modified") writeFileSync(path, "changed");
        else if (swap === "case") renameSync(ready, join(f.root, "READY"));
        else {
          renameSync(ready, join(f.outside, "old"));
          if (swap === "folder") mkdirSync(ready);
          else symlinkSync(f.outside, ready);
        }
        return true;
      };
      expect(await f.invoke(move, { source, folder }, grant)).toMatchObject({
        kind: "refused",
        code: "StaleEntry",
      });
      expect(existsSync(join(f.outside, "alpha.txt"))).toBe(false);
      expect(existsSync(join(f.root, "Ready", "alpha.txt"))).toBe(false);
    });
  }

  test("a correction during a speech hold revokes Archive and the next run chooses Ready", async () => {
    using f = fixture();
    const access = new DesktopAccess({
      preview: { start() {}, stop() {}, latest: () => undefined },
      available: () => true,
      invalidate() {},
      interrupt() {},
    });
    access.attach(
      owner,
      () => true,
      () => {},
    );
    access.set(owner, true);
    const run = access.begin(owner, "first", "on")!;
    const grant: Grant = {
      signal: run.signal,
      isCurrent: run.current,
      input: run,
      toolCallId: "before",
    };
    const first = await f.invoke(list, {}, grant);
    const source = handle(first, "alpha.txt");
    access.speech(owner, "start");
    const pending = f.invoke(move, { source, folder: handle(first, "Archive") }, grant);
    await setImmediate();
    expect(existsSync(join(f.root, "alpha.txt"))).toBe(true);
    access.speech(owner, "replace");
    expect(await pending).toEqual({ kind: "cancelled", dispatched: false });
    f.service.dispose();
    const next = access.begin(owner, "correction", "on")!;
    const service = createDesktopFiles(f.root, f.expected)!;
    try {
      const current: Grant = {
        signal: next.signal,
        isCurrent: next.current,
        input: next,
        toolCallId: "after",
      };
      const second = await service.invoke(list, {}, current);
      expect(await service.invoke(metadata, { entry: source }, current)).toMatchObject({
        code: "StaleEntry",
      });
      const result = await service.invoke(
        move,
        { source: handle(second, "alpha.txt"), folder: handle(second, "Ready") },
        current,
      );
      expect(result).toMatchObject({ effect: "verified" });
      expect(readdirSync(join(f.root, "Ready"))).toEqual(["alpha.txt"]);
      expect(readdirSync(join(f.root, "Archive"))).toEqual([]);
    } finally {
      service.dispose();
      next.finish();
    }
  });

  for (const reason of ["Stop", "revoke", "epoch", "hold", "disconnect"] as const) {
    test("checks " + reason + " at the final dispatch boundary", async () => {
      using f = fixture();
      const source = handle(await f.invoke(list), "alpha.txt");
      let checks = 0;
      const grant = f.grant();
      grant.isCurrent = () => {
        if (checks < 2) return true;
        if (reason === "disconnect") throw new Error("disconnected");
        return reason !== "revoke";
      };
      grant.input.dispatchable = () => {
        if (++checks === 2) {
          if (reason === "Stop") f.stop.abort();
          if (reason === "epoch") grant.input.speechEpoch = () => 1;
          if (reason === "hold") return false;
        }
        return true;
      };
      const result = await f.invoke(rename, { source, new_name: "changed" }, grant);
      expect(checks).toBe(2);
      expect(result.kind).toBe(reason === "epoch" || reason === "hold" ? "refused" : "cancelled");
      expect(existsSync(join(f.root, "alpha.txt"))).toBe(true);
    });
  }

  test("Stop releases a hold even if readiness never resolves", async () => {
    using f = fixture();
    const source = handle(await f.invoke(list), "alpha.txt");
    const grant = f.grant();
    grant.input.ready = () => new Promise(() => {});
    const pending = f.invoke(rename, { source, new_name: "changed" }, grant);
    await setImmediate();
    f.stop.abort();
    expect(await pending).toEqual({ kind: "cancelled", dispatched: false });
    expect(existsSync(join(f.root, "alpha.txt"))).toBe(true);
  });

  test("independent reads overlap and a queued input waits for both", async () => {
    using f = fixture();
    const source = handle(await f.invoke(list), "alpha.txt");
    const gate = Promise.withResolvers<boolean>();
    const slow = f.grant();
    slow.input.ready = () => gate.promise;
    const first = f.invoke(list, {}, slow);
    const second = f.invoke(find, { name: "alpha" });
    const write = f.invoke(rename, { source, new_name: "changed" });
    const later = f.invoke(list);
    expect(entries(await second).entries).toHaveLength(2);
    expect(existsSync(join(f.root, "changed"))).toBe(false);
    gate.resolve(true);
    expect(handle(await first, "alpha.txt")).toBeTruthy();
    expect(await write).toMatchObject({ effect: "verified" });
    expect(handle(await later, "changed")).toBeTruthy();
  });

  test("concurrent duplicate attempts and earlier handles cannot repeat a completed input", async () => {
    using f = fixture();
    const source = handle(await f.invoke(list), "alpha.txt");
    const alias = handle(await f.invoke(list), "alpha.txt");
    const grant = f.grant();
    const args = { source, new_name: "changed" };
    const [first, duplicate, another] = await Promise.all([
      f.invoke(rename, args, grant),
      f.invoke(rename, args, grant),
      f.invoke(rename, { source: alias, new_name: "again" }),
    ]);
    expect(first).toMatchObject({ effect: "verified" });
    expect(duplicate).toMatchObject({ code: "DuplicateAction" });
    expect(another).toMatchObject({ code: "StaleEntry" });
    expect(existsSync(join(f.root, "changed"))).toBe(true);
  });

  for (const failure of ["destination", "parent", "source", "stop"] as const) {
    test(
      "no replay after an unverified effect when " + failure + " changes during readback",
      async () => {
        using f = fixture();
        const initial = await f.invoke(list);
        const source = handle(initial, "alpha.txt");
        const folder = handle(initial, "Ready");
        const grant = f.grant();
        let dispatched = 0;
        grant.input.onInputCheck = (allowed) => {
          if (!allowed) return;
          dispatched++;
          const ready = join(f.root, "Ready");
          const destination = join(ready, "alpha.txt");
          if (failure === "parent") {
            renameSync(ready, join(f.root, "Previous"));
            mkdirSync(ready);
            renameSync(join(f.root, "Previous", "alpha.txt"), destination);
          } else if (failure === "destination") {
            renameSync(destination, join(f.root, "Previous"));
            writeFileSync(destination, "synthetic-only");
          } else if (failure === "source") writeFileSync(join(f.root, "alpha.txt"), "replacement");
          else f.stop.abort();
        };
        const result = await f.invoke(move, { source, folder }, grant);
        expect(dispatched).toBe(1);
        if (failure === "stop") expect(result).toEqual({ kind: "cancelled", dispatched: true });
        else {
          expect(result).toMatchObject({ kind: "action", completed: true, effect: "unknown" });
          expect(await f.invoke(move, { source, folder }, grant)).toMatchObject({
            code: "UncertainChange",
          });
          const refreshed = handle(await f.invoke(list), "Ready");
          const fresh = handle(await f.invoke(list, { folder: refreshed }), "alpha.txt");
          expect(await f.invoke(rename, { source: fresh, new_name: "again" })).toMatchObject({
            code: "UncertainChange",
          });
        }
        expect(dispatched).toBe(1);
        expect(existsSync(join(f.root, "Ready", "alpha.txt"))).toBe(true);
      },
    );
  }

  test("finds 257th and 300th entries and pages list and find via cursor", async () => {
    using f = fixture();
    for (let i = 1; i <= 300; i++) {
      writeFileSync(join(f.root, `entry-${String(i).padStart(3, "0")}.txt`), "");
    }

    const found257 = entries(await f.invoke(find, { name: "entry-257" }));
    expect(found257.truncated).toBe(false);
    expect(found257.cursor).toBeUndefined();
    expect(found257.entries.map((e) => e.name)).toEqual(["entry-257.txt"]);

    const found300 = entries(await f.invoke(find, { name: "entry-300" }));
    expect(found300.truncated).toBe(false);
    expect(found300.cursor).toBeUndefined();
    expect(found300.entries.map((e) => e.name)).toEqual(["entry-300.txt"]);

    const listedNames: string[] = [];
    let cursor: string | undefined;
    let pages = 0;
    let lastHandle = "";
    for (;;) {
      const page = entries(await f.invoke(list, cursor ? { cursor } : {}));
      pages++;
      expect(JSON.stringify(page)).not.toContain(f.root);
      listedNames.push(...page.entries.map((e) => e.name));
      if (page.entries.some((e) => e.name === "entry-300.txt")) {
        lastHandle = handle(page, "entry-300.txt");
      }
      if (!page.truncated) {
        expect(page.cursor).toBeUndefined();
        break;
      }
      expect(page.entries).toHaveLength(64);
      expect(page.cursor).toBeTruthy();
      cursor = page.cursor;
    }
    expect(pages).toBe(5);
    expect(new Set(listedNames).size).toBe(304);
    expect(listedNames).toHaveLength(304);
    expect(listedNames).toContain("entry-257.txt");
    expect(listedNames).toContain("entry-300.txt");
    expect(await f.invoke(metadata, { entry: lastHandle })).toMatchObject({
      kind: "metadata",
      entry: { name: "entry-300.txt", type: "file" },
    });

    const searchedNames: string[] = [];
    let findCursor: string | undefined;
    for (;;) {
      const page = entries(
        await f.invoke(
          find,
          findCursor ? { name: "ENTRY-", cursor: findCursor } : { name: "ENTRY-" },
        ),
      );
      searchedNames.push(...page.entries.map((e) => e.name));
      if (!page.truncated) {
        expect(page.cursor).toBeUndefined();
        break;
      }
      expect(page.cursor).toBeTruthy();
      findCursor = page.cursor;
    }
    expect(new Set(searchedNames).size).toBe(300);
    expect(searchedNames).toHaveLength(300);
  });

  test("a final check finds each requested file whatever page it is on", async () => {
    using f = fixture();
    const ready = join(f.root, "Ready");
    for (let i = 0; i < 70; i++) writeFileSync(join(ready, `entry-${i}.txt`), "");
    writeFileSync(join(ready, "a-first.png"), "picture");
    writeFileSync(join(ready, "zz-drawing.png"), "picture");
    writeFileSync(join(ready, "zz-empty.png"), "");
    mkdirSync(join(ready, "zz-folder.png"));
    symlinkSync(join(ready, "zz-drawing.png"), join(ready, "zz-link.png"));
    const unready = ["zz-empty.png", "zz-folder.png", "zz-link.png", "ZZ-Drawing.png", "zz-no.png"];
    const page = entries(
      await f.invoke(list, {
        child: "Ready",
        finish_with: ["a-first.png", "zz-drawing.png", ...unready],
      }),
    );
    expect(page).toMatchObject({ truncated: true, complete: false });
    expect(page.entries.map(({ name }) => name)).not.toContain("zz-drawing.png");
    expect(page.notReady).toEqual(unready);
  });

  test("64 visible items with hidden entries and symlinks is not falsely truncated", async () => {
    using f = fixture();
    const ready = handle(await f.invoke(list), "Ready");
    for (let i = 1; i <= 64; i++) {
      writeFileSync(join(f.root, "Ready", `file-${String(i).padStart(2, "0")}.txt`), "");
    }
    writeFileSync(join(f.root, "Ready", ".DS_Store"), "hidden");
    symlinkSync(f.outside, join(f.root, "Ready", "zzz-link"));

    const page = entries(await f.invoke(list, { folder: ready }));
    expect(page.entries).toHaveLength(64);
    expect(page.truncated).toBe(false);
    expect(page.cursor).toBeUndefined();
  });

  test("cursors enforce binding, stale-parent invalidation, and mid-scan cancel", async () => {
    using f = fixture();
    for (let i = 1; i <= 80; i++) {
      writeFileSync(join(f.root, "Ready", `sub-${String(i).padStart(3, "0")}.txt`), "");
    }
    const rootPage = await f.invoke(list);
    const ready = handle(rootPage, "Ready");
    const archive = handle(rootPage, "Archive");

    const first = entries(await f.invoke(list, { folder: ready }));
    expect(first.truncated).toBe(true);
    const readyCursor = first.cursor!;

    // Unknown, wrong-folder, and cross-tool cursors are refused.
    expect(await f.invoke(list, { cursor: crypto.randomUUID() })).toMatchObject({
      kind: "refused",
      code: "StaleEntry",
    });
    expect(await f.invoke(list, { folder: archive, cursor: readyCursor })).toMatchObject({
      kind: "refused",
      code: "StaleEntry",
    });
    expect(await f.invoke(find, { folder: ready, name: "sub", cursor: readyCursor })).toMatchObject(
      {
        kind: "refused",
        code: "StaleEntry",
      },
    );

    // Omitting folder continues the cursor's bound subfolder cleanly.
    const second = entries(await f.invoke(list, { cursor: readyCursor }));
    expect(second.folder).toBe(ready);
    expect(second.entries).toHaveLength(16);
    expect(second.truncated).toBe(false);

    // Replacing Ready on disk invalidates the cursor on continuation.
    renameSync(join(f.root, "Ready"), join(f.outside, "old-ready"));
    mkdirSync(join(f.root, "Ready"));
    expect(await f.invoke(list, { cursor: readyCursor })).toMatchObject({
      kind: "refused",
      code: "StaleEntry",
    });

    // Mid-scan Stop and speech-epoch changes cancel or refuse promptly on a large folder.
    for (let i = 1; i <= 260; i++) {
      writeFileSync(join(f.root, "Archive", `scan-${String(i).padStart(3, "0")}.txt`), "");
    }
    let stopChecks = 0;
    const stopGrant = f.grant();
    stopGrant.input.dispatchable = () => {
      if (++stopChecks >= 3) f.stop.abort();
      return !f.stop.signal.aborted;
    };
    expect(await f.invoke(list, { folder: archive }, stopGrant)).toEqual({
      kind: "cancelled",
      dispatched: false,
    });

    let epochChecks = 0;
    const speechController = new AbortController();
    const speechGrant: Grant = {
      signal: speechController.signal,
      isCurrent: () => true,
      toolCallId: "speech-mid-scan",
      input: {
        ready: async () => true,
        dispatchable: () => true,
        speechEpoch: () => (++epochChecks >= 4 ? 1 : 0),
      },
    };
    expect(await f.invoke(list, { folder: archive }, speechGrant)).toMatchObject({
      kind: "refused",
      code: "SpeechChanged",
    });
  });

  test("repeated listings reuse handles past 16x and preserve stale parents", async () => {
    using f = fixture();
    for (let i = 1; i <= 64; i++) {
      writeFileSync(join(f.root, "Ready", `item-${String(i).padStart(2, "0")}.txt`), "v1-" + i);
    }
    const initialRoot = await f.invoke(list);
    const ready = handle(initialRoot, "Ready");

    const first = entries(await f.invoke(list, { folder: ready }));
    expect(first.entries).toHaveLength(64);
    const firstHandles = first.entries.map((e) => e.handle);

    // Listing the same 64 items 20 times reuses all handles without hitting FileLimit on 16th+.
    for (let round = 0; round < 20; round++) {
      const again = entries(await f.invoke(list, { folder: ready }));
      expect(again.entries.map((e) => e.handle)).toEqual(firstHandles);
    }

    // Find reuses the exact handle issued by list for an unchanged entry.
    const found = entries(await f.invoke(find, { folder: ready, name: "item-01" }));
    expect(found.entries[0]!.handle).toBe(handle(first, "item-01.txt"));

    // Modifying one file mints a new handle for it while reusing the other 63 unchanged handles.
    const oldItem01 = handle(first, "item-01.txt");
    const oldItem02 = handle(first, "item-02.txt");
    writeFileSync(join(f.root, "Ready", "item-01.txt"), "modified-content");
    const afterModify = entries(await f.invoke(list, { folder: ready }));
    const newItem01 = handle(afterModify, "item-01.txt");
    expect(newItem01).not.toBe(oldItem01);
    expect(handle(afterModify, "item-02.txt")).toBe(oldItem02);
    expect(await f.invoke(metadata, { entry: oldItem01 })).toMatchObject({
      kind: "refused",
      code: "StaleEntry",
    });

    // Replacing the parent folder preserves stale parent validation even if a child inode moves over.
    renameSync(join(f.root, "Ready"), join(f.outside, "stale-ready"));
    mkdirSync(join(f.root, "Ready"));
    renameSync(join(f.outside, "stale-ready", "item-02.txt"), join(f.root, "Ready", "item-02.txt"));

    const refreshedRoot = entries(await f.invoke(list));
    const newReady = handle(refreshedRoot, "Ready");
    expect(newReady).not.toBe(ready);
    expect(await f.invoke(list, { folder: ready })).toMatchObject({
      kind: "refused",
      code: "StaleEntry",
    });

    const newReadyPage = entries(await f.invoke(list, { folder: newReady }));
    const newItem02 = handle(newReadyPage, "item-02.txt");
    expect(newItem02).not.toBe(oldItem02);
    expect(await f.invoke(metadata, { entry: oldItem02 })).toMatchObject({
      kind: "refused",
      code: "StaleEntry",
    });
    expect(await f.invoke(metadata, { entry: newItem02 })).toMatchObject({
      kind: "metadata",
      entry: { name: "item-02.txt", type: "file" },
    });
  });

  test("bounded eviction handles >1024 files while keeping destination folders", async () => {
    using f = fixture();
    for (let i = 1; i <= 1100; i++) {
      writeFileSync(join(f.root, "Archive", `bulk-${String(i).padStart(4, "0")}.txt`), "payload");
    }
    const rootPage = await f.invoke(list);
    const archive = handle(rootPage, "Archive");
    const ready = handle(rootPage, "Ready");

    const seen = new Set<string>();
    let firstFileHandle = "";
    let lastFileHandle = "";
    let cursor: string | undefined;
    for (;;) {
      const page = entries(
        await f.invoke(list, cursor ? { folder: archive, cursor } : { folder: archive }),
      );
      for (const item of page.entries) {
        seen.add(item.name);
        if (item.name === "bulk-0001.txt") firstFileHandle = item.handle;
        if (item.name === "bulk-1100.txt") lastFileHandle = item.handle;
      }
      if (!page.truncated) break;
      cursor = page.cursor;
    }

    expect(seen.size).toBe(1100);
    // Oldest file handle was evicted to keep handle memory bounded.
    expect(await f.invoke(metadata, { entry: firstFileHandle })).toMatchObject({
      kind: "refused",
      code: "StaleEntry",
    });
    // Destination folder handle survived file-handle eviction and completes a verified move.
    expect(await f.invoke(move, { source: lastFileHandle, folder: ready })).toMatchObject({
      kind: "action",
      completed: true,
      effect: "verified",
      proof: { kind: "file_moved", folder: ready, name: "bulk-1100.txt", sourceAbsent: true },
    });
  });

  test("a previously discovered folder which was replaced is never advertised as a usable reference", async () => {
    using f = fixture();
    const before = entries(await f.invoke(list));
    const old = handle(before, "Ready");
    renameSync(join(f.root, "Ready"), join(f.root, "FormerReady"));
    mkdirSync(join(f.root, "Ready"));
    const fresh = entries(await f.invoke(find, { name: "alpha.txt" }));
    expect(fresh.knownFolders?.some((item) => item.handle === old) ?? false).toBe(false);
    expect(fresh.knownFolders?.some((item) => item.name === "Archive")).toBe(true);
    expect(await f.invoke(move, { source: handle(fresh, "alpha.txt"), folder: old })).toMatchObject(
      { kind: "refused", code: "StaleEntry" },
    );
    expect(existsSync(join(f.root, "alpha.txt"))).toBe(true);
  });

  test("knownFolders keeps sibling folders on filtered finds and later pages; knownSource handles inverse order", async () => {
    using f = fixture();
    for (let i = 1; i <= 70; i++) {
      writeFileSync(join(f.root, `page-${String(i).padStart(3, "0")}.txt`), "");
    }
    writeFileSync(join(f.root, "Archive", "brief.txt"), "exact-source");

    const rootPage = entries(await f.invoke(list));
    const archive = handle(rootPage, "Archive");
    const ready = handle(rootPage, "Ready");
    // Root folders already in entries are not duplicated in knownFolders.
    expect(rootPage.knownFolders).toBeUndefined();

    // Same-root filtered find keeps previously discovered sibling folders in knownFolders.
    const filtered = entries(await f.invoke(find, { name: "alpha" }));
    expect(filtered.knownFolders).toEqual(
      expect.arrayContaining([
        { handle: archive, name: "Archive", type: "folder", parent: rootPage.root.handle },
        { handle: ready, name: "Ready", type: "folder", parent: rootPage.root.handle },
      ]),
    );

    // Later pages of the same folder also retain prior folder handles from page 1.
    const page2 = entries(await f.invoke(list, { cursor: rootPage.cursor }));
    expect(page2.knownFolders).toEqual(
      expect.arrayContaining([
        { handle: archive, name: "Archive", type: "folder", parent: rootPage.root.handle },
        { handle: ready, name: "Ready", type: "folder", parent: rootPage.root.handle },
      ]),
    );
    const page2KnownReady = page2.knownFolders!.find((item) => item.name === "Ready")!.handle;
    const page2File = page2.entries.find((item) => item.type === "file")!;
    expect(
      await f.invoke(move, { source: page2File.handle, folder: page2KnownReady }),
    ).toMatchObject({
      kind: "action",
      completed: true,
      effect: "verified",
    });

    // Inverse order: substring find with 1 match must NOT implicitly set knownSource.
    const subFind = entries(await f.invoke(find, { folder: archive, name: "bri" }));
    expect(subFind.entries.map((e) => e.name)).toEqual(["brief.txt"]);
    const afterSubFind = entries(await f.invoke(find, { name: "Ready" }));
    expect(afterSubFind.knownSource).toBeUndefined();

    // Unambiguous exact-filename find sets freshly revalidated knownSource on subsequent directory search.
    const exactFind = entries(await f.invoke(find, { folder: archive, name: "BRIEF.TXT" }));
    const briefHandle = handle(exactFind, "brief.txt");
    const destSearch = entries(await f.invoke(find, { name: "Ready" }));
    expect(destSearch.knownSource).toEqual({
      handle: briefHandle,
      name: "brief.txt",
      type: "file",
      parent: archive,
    });

    // If the file changes before the next directory search, stale knownSource is dropped.
    writeFileSync(join(f.root, "Archive", "brief.txt"), "mutated-source");
    const afterMutate = entries(await f.invoke(find, { name: "Ready" }));
    expect(afterMutate.knownSource).toBeUndefined();

    // Successful file metadata check also sets freshly revalidated knownSource.
    const refreshedArchive = entries(await f.invoke(list, { folder: archive }));
    const freshBrief = handle(refreshedArchive, "brief.txt");
    expect(await f.invoke(metadata, { entry: freshBrief })).toMatchObject({ kind: "metadata" });
    const afterMeta = entries(await f.invoke(find, { name: "Ready" }));
    expect(afterMeta.knownSource).toEqual({
      handle: freshBrief,
      name: "brief.txt",
      type: "file",
      parent: archive,
    });
    expect(
      await f.invoke(move, { source: afterMeta.knownSource!.handle, folder: ready }),
    ).toMatchObject({
      kind: "action",
      completed: true,
      effect: "verified",
    });
    // Completed move clears knownSource.
    expect(entries(await f.invoke(list)).knownSource).toBeUndefined();
  });

  test("definite failed rename with verified unchanged readback does not poison run; uncertain readback stays terminal", async () => {
    using f = fixture();
    const { dlopen } = require("bun:ffi") as typeof import("bun:ffi");
    const libc = dlopen("/usr/lib/libSystem.B.dylib", {
      chflags: { args: ["ptr", "u32"], returns: "i32" },
    });
    const setFlags = (path: string, value: number) =>
      libc.symbols.chflags(Buffer.from(path + "\0"), value);

    const readOnlyDir = join(f.root, "ReadOnly");
    mkdirSync(readOnlyDir);
    const lockedPath = join(f.root, "locked.txt");
    writeFileSync(lockedPath, "locked-body");

    try {
      // Lock before listing so the handle reflects the immutable file's ctime and reaches rename().
      expect(setFlags(lockedPath, 0x2)).toBe(0);
      const initial = entries(await f.invoke(list));
      const alpha = handle(initial, "alpha.txt");
      const alphaCopy = handle(initial, "alpha-copy.txt");
      const locked = handle(initial, "locked.txt");
      const ready = handle(initial, "Ready");
      const roHandle = handle(initial, "ReadOnly");

      // 1. Permission denied on read-only destination (EACCES): verified unchanged -> FileUnavailable, not uncertain.
      chmodSync(readOnlyDir, 0o500);
      expect(await f.invoke(move, { source: alpha, folder: roHandle })).toMatchObject({
        kind: "refused",
        code: "FileUnavailable",
      });
      // Run is NOT poisoned; moving alpha.txt to writable Ready still succeeds.
      expect(await f.invoke(move, { source: alpha, folder: ready })).toMatchObject({
        kind: "action",
        completed: true,
        effect: "verified",
      });

      // 2. Locked source file (UF_IMMUTABLE -> EPERM): verified unchanged -> FileUnavailable, not uncertain.
      expect(
        await f.invoke(rename, { source: locked, new_name: "renamed-locked.txt" }),
      ).toMatchObject({
        kind: "refused",
        code: "FileUnavailable",
      });
      expect(existsSync(lockedPath)).toBe(true);
      expect(existsSync(join(f.root, "renamed-locked.txt"))).toBe(false);

      // Run is STILL not poisoned; another legitimate move succeeds.
      expect(await f.invoke(move, { source: alphaCopy, folder: ready })).toMatchObject({
        kind: "action",
        completed: true,
        effect: "verified",
      });

      // 3. Nonzero errno where readback CANNOT confirm unchanged state (destination appeared) -> stays terminal.
      const racedGrant = f.grant();
      racedGrant.input.onInputCheck = (allowed) => {
        if (allowed) writeFileSync(join(f.root, "raced-dest.txt"), "appeared");
      };
      expect(
        await f.invoke(rename, { source: locked, new_name: "raced-dest.txt" }, racedGrant),
      ).toMatchObject({
        kind: "action",
        completed: false,
        effect: "unknown",
      });
      const readyList = entries(await f.invoke(list, { folder: ready }));
      expect(
        await f.invoke(rename, {
          source: handle(readyList, "alpha.txt"),
          new_name: "blocked-after-uncertain.txt",
        }),
      ).toMatchObject({
        kind: "refused",
        code: "UncertainChange",
      });
    } finally {
      chmodSync(readOnlyDir, 0o700);
      setFlags(lockedPath, 0);
      libc.close();
    }
  });

  test("reused toolCallId in a later batch allows a different source while blocking same ID and source", async () => {
    using f = fixture();
    const initial = entries(await f.invoke(list));
    const sourceA = handle(initial, "alpha.txt");
    const sourceB = handle(initial, "alpha-copy.txt");
    const ready = handle(initial, "Ready");
    const archive = handle(initial, "Archive");

    const sharedGrant = (): Grant => ({
      signal: f.stop.signal,
      isCurrent: () => true,
      toolCallId: "reused-call-1",
      input: { ready: async () => true, dispatchable: () => true, speechEpoch: () => 0 },
    });

    expect(await f.invoke(move, { source: sourceA, folder: ready }, sharedGrant())).toMatchObject({
      kind: "action",
      completed: true,
      effect: "verified",
    });
    // Same toolCallId + same source remains blocked as DuplicateAction.
    expect(await f.invoke(move, { source: sourceA, folder: archive }, sharedGrant())).toMatchObject(
      {
        kind: "refused",
        code: "DuplicateAction",
      },
    );
    // Same toolCallId + different source in a later batch succeeds.
    expect(await f.invoke(move, { source: sourceB, folder: archive }, sharedGrant())).toMatchObject(
      {
        kind: "action",
        completed: true,
        effect: "verified",
      },
    );
  });

  test("omitted non-hidden unsafe or unrepresentable entries never imply complete results", async () => {
    using f = fixture();
    const { dlopen } = require("bun:ffi") as typeof import("bun:ffi");
    const libc = dlopen("/usr/lib/libSystem.B.dylib", {
      chflags: { args: ["ptr", "u32"], returns: "i32" },
      setxattr: { args: ["ptr", "ptr", "ptr", "u64", "u32", "i32"], returns: "i32" },
    });

    const hiddenByFlag = join(f.root, "bsd-hidden.txt");
    writeFileSync(hiddenByFlag, "hidden");
    writeFileSync(join(f.root, ".dot-hidden"), "hidden");

    try {
      expect(libc.symbols.chflags(Buffer.from(hiddenByFlag + "\0"), 0x8000)).toBe(0);

      // Clean folder with only hidden entries reports complete: true and no omitted count.
      const clean = entries(await f.invoke(list));
      expect(clean.complete).toBe(true);
      expect(clean.omitted).toBeUndefined();
      expect(clean.entries.map((e) => e.name).toSorted()).toEqual([
        "Archive",
        "Ready",
        "alpha-copy.txt",
        "alpha.txt",
      ]);

      // Add 5 non-hidden unsafe/unrepresentable entries: hardlink, colon, 94-CJK (>255 bytes), symlink, alias.
      writeFileSync(join(f.outside, "hardlink-backing.txt"), "backing");
      linkSync(join(f.outside, "hardlink-backing.txt"), join(f.root, "linked-item.txt"));
      const colonName = "budget:2026.txt";
      writeFileSync(join(f.root, colonName), "colon");
      const longCjk = "漢".repeat(94);
      writeFileSync(join(f.root, longCjk), "cjk");
      symlinkSync(f.outside, join(f.root, "sym-link"));
      const aliasPath = join(f.root, "FinderAlias");
      writeFileSync(aliasPath, "");
      const aliasInfo = Buffer.alloc(32);
      aliasInfo.writeUInt16BE(0x8000, 8);
      expect(
        libc.symbols.setxattr(
          Buffer.from(aliasPath + "\0"),
          Buffer.from("com.apple.FinderInfo\0"),
          aliasInfo,
          32,
          0,
          0,
        ),
      ).toBe(0);

      const partial = entries(await f.invoke(list));
      expect(partial.truncated).toBe(false);
      expect(partial.omitted).toBe(5);
      expect(partial.complete).toBe(false);
      expect(partial.entries.map((e) => e.name).toSorted()).toEqual([
        "Archive",
        "Ready",
        "alpha-copy.txt",
        "alpha.txt",
      ]);
      // Privacy: omitted names and raw paths never leak.
      const serialized = JSON.stringify(partial);
      for (const secret of [
        f.root,
        colonName,
        longCjk,
        "linked-item.txt",
        "sym-link",
        "FinderAlias",
      ])
        expect(serialized).not.toContain(secret);

      // Filtered find matching omitted entries reports omitted count and complete: false.
      const findColon = entries(await f.invoke(find, { name: "budget" }));
      expect(findColon.entries).toEqual([]);
      expect(findColon.omitted).toBe(1);
      expect(findColon.complete).toBe(false);

      const findCjk = entries(await f.invoke(find, { name: "漢" }));
      expect(findCjk.entries).toEqual([]);
      expect(findCjk.omitted).toBe(1);
      expect(findCjk.complete).toBe(false);

      const findHardlink = entries(await f.invoke(find, { name: "linked-item" }));
      expect(findHardlink.entries).toEqual([]);
      expect(findHardlink.omitted).toBe(1);
      expect(findHardlink.complete).toBe(false);

      // Filtered find matching only normal entries stays complete: true.
      const findNormal = entries(await f.invoke(find, { name: "alpha" }));
      expect(findNormal.omitted).toBeUndefined();
      expect(findNormal.complete).toBe(true);

      // Pagination carries cumulative omissions through cursor and never reports complete: true.
      for (let i = 1; i <= 80; i++) {
        writeFileSync(join(f.root, `z-item-${String(i).padStart(3, "0")}.txt`), "");
      }
      const allNames: string[] = [];
      let lastPage: ReturnType<typeof entries> | undefined;
      let cursor: string | undefined;
      for (;;) {
        const page = entries(await f.invoke(list, cursor ? { cursor } : {}));
        allNames.push(...page.entries.map((e) => e.name));
        lastPage = page;
        if (!page.truncated) break;
        cursor = page.cursor;
      }
      expect(new Set(allNames).size).toBe(84);
      expect(allNames).toHaveLength(84);
      expect(lastPage!.omitted).toBe(5);
      expect(lastPage!.complete).toBe(false);
    } finally {
      libc.symbols.chflags(Buffer.from(hiddenByFlag + "\0"), 0);
      libc.close();
    }
  });

  test("one exact hit on the last page does not select a source from a broader search", async () => {
    using f = fixture();
    const folder = handle(await f.invoke(list), "Ready");
    const name = "draft.txt";
    const dir = join(f.root, "Ready");
    writeFileSync(join(dir, name), "exact");
    for (let i = 0; i < 64; i++) writeFileSync(join(dir, `copy-${i}-${name}`), "other");

    const first = entries(await f.invoke(find, { folder, name }));
    expect(first.truncated).toBe(true);
    const last = entries(await f.invoke(find, { folder, name, cursor: first.cursor }));
    expect(last.entries.map((entry) => entry.name)).toEqual([name]);
    expect(last.truncated).toBe(false);
    const destination = entries(await f.invoke(find, { name: "Archive" }));
    expect(destination.knownSource).toBeUndefined();
  });

  test("page 1 omission stays carried onto a clean final page and never claims complete", async () => {
    using f = fixture();
    const ready = handle(await f.invoke(list), "Ready");
    symlinkSync(f.outside, join(f.root, "Ready", "a-only-on-page-1"));
    for (let i = 1; i <= 80; i++) {
      writeFileSync(join(f.root, "Ready", `item-${String(i).padStart(3, "0")}.txt`), "");
    }

    const page1 = entries(await f.invoke(list, { folder: ready }));
    expect(page1.entries).toHaveLength(64);
    expect(page1.truncated).toBe(true);
    expect(page1.omitted).toBe(1);
    expect(page1.complete).toBe(false);
    expect(page1.cursor).toBeTruthy();

    // Page 2 has zero new omissions on disk, yet carries page 1's omission and stays incomplete.
    const page2 = entries(await f.invoke(list, { folder: ready, cursor: page1.cursor }));
    expect(page2.entries).toHaveLength(16);
    expect(page2.truncated).toBe(false);
    expect(page2.cursor).toBeUndefined();
    expect(page2.omitted).toBe(1);
    expect(page2.complete).toBe(false);

    // Retrying page 2 with the same cursor is idempotent and does not double-count omissions.
    const retry = entries(await f.invoke(list, { folder: ready, cursor: page1.cursor }));
    expect(retry.omitted).toBe(1);
    expect(retry.complete).toBe(false);
  });

  test("900 folder pages cap knownFolders, keep focused destination, and recover via find", async () => {
    using f = fixture();
    for (let i = 1; i <= 900; i++) {
      mkdirSync(join(f.root, `dir-${String(i).padStart(3, "0")}`));
    }

    // Explicitly search and focus Ready before paging through all 900 subfolders.
    const readyFind = entries(await f.invoke(find, { name: "Ready" }));
    const readyHandle = handle(readyFind, "Ready");

    const seen = new Set<string>();
    let lastPage: ReturnType<typeof entries> | undefined;
    let cursor: string | undefined;
    for (;;) {
      const page = entries(await f.invoke(list, cursor ? { cursor } : {}));
      expect(page.knownFolders?.length ?? 0).toBeLessThanOrEqual(64);
      for (const item of page.entries) seen.add(item.name);
      lastPage = page;
      if (!page.truncated) break;
      cursor = page.cursor;
    }

    expect(seen.size).toBe(904);
    expect(lastPage!.truncated).toBe(false);
    expect(lastPage!.complete).toBe(true);
    expect(lastPage!.knownFolders).toHaveLength(64);
    expect(lastPage!.knownFoldersOmitted).toBeGreaterThan(800);
    // Earlier focused destination Ready survived all 15 pages inside capped knownFolders.
    expect(lastPage!.knownFolders!.some((item) => item.handle === readyHandle)).toBe(true);
    // An omitted earlier folder can be recovered directly via exact scoped lookup.
    const recovered = entries(await f.invoke(find, { name: "dir-001" }));
    expect(recovered.entries.map((e) => e.name)).toEqual(["dir-001"]);

    // Later ambiguous file search clears prior knownSource so it is never offered as a choice.
    const exactAlpha = entries(await f.invoke(find, { name: "alpha.txt" }));
    expect(exactAlpha.entries.map((e) => e.name)).toEqual(["alpha.txt"]);
    const ambiguous = entries(await f.invoke(find, { name: "alpha" }));
    expect(ambiguous.entries).toHaveLength(2);
    expect(ambiguous.knownSource).toBeUndefined();
    const afterAmbiguous = entries(await f.invoke(find, { name: "Ready" }));
    expect(afterAmbiguous.knownSource).toBeUndefined();
  });

  test("opt-in reuse returns the earlier names without handles across root, child, and handle aliases while skipping discovery", async () => {
    using f = fixture();
    // Empty subfolder (like Drawings before Save) and populated sibling/nested folders.
    mkdirSync(join(f.root, "Drawings"));
    mkdirSync(join(f.root, "Ready", "Nested"));
    writeFileSync(join(f.root, "Ready", "Nested", "leaf.txt"), "leaf");
    for (let i = 1; i <= 8; i++) mkdirSync(join(f.root, `Sibling-${i}`));

    // Before any listing, reuse misses with zero filesystem work.
    expect(f.service.reuseListing!({}, f.grant())).toBeUndefined();
    expect(f.service.reuseListing!({ child: "Drawings" }, f.grant())).toBeUndefined();
    expect(f.work).toEqual({ inspects: 0, entryInspects: 0, directoryScans: 0, renames: 0 });

    // Ordinary root listing does zero extra reads compared to baseline discover().
    const rootPage = entries(await f.invoke(list, { folder: "root" }));
    const drawingsHandle = handle(rootPage, "Drawings");
    const readyHandle = handle(rootPage, "Ready");
    // Baseline discover() for root: start refresh (1) + post-names refresh (1) + post-inspect refresh (1) = 3 inspects, 1 scan.
    expect(f.work.directoryScans).toBe(1);
    expect(f.work.inspects).toBe(3);
    expect(f.work.entryInspects).toBe(rootPage.entries.length);

    // Root reuse works via {}, { folder: "root" }, and { folder: root.handle }.
    for (const args of [{}, { folder: "root" }, { folder: rootPage.root.handle }]) {
      const before = { ...f.work };
      const reused = f.service.reuseListing!(args, f.grant());
      expect(reused).toEqual({
        kind: "prior_listing",
        historical: true,
        folderName: "Work",
        isRoot: true,
        entries: rootPage.entries.map(({ name, type }) => ({ name, type })),
      });
      // Names and types only, exactly as listed. No handles, metadata or paths.
      const serialized = JSON.stringify(reused);
      for (const secret of [rootPage.root.handle, drawingsHandle, readyHandle, f.base])
        expect(serialized).not.toContain(secret);
      // Actually skipped directory scan and knownFolders revalidation.
      expect(f.work.directoryScans - before.directoryScans).toBe(0);
      expect(f.work.inspects - before.inspects).toBe(1);
      expect(f.work.entryInspects - before.entryInspects).toBe(rootPage.entries.length);
    }

    // Empty subfolder Drawings skips directory scan AND does 0 entryInspects and 0 knownFolders refreshes.
    const beforeDrawings = { ...f.work };
    const drawingsPage = entries(await f.invoke(list, { child: "Drawings" }));
    expect(drawingsPage.entries).toEqual([]);
    expect(f.work.directoryScans - beforeDrawings.directoryScans).toBe(1);
    expect(f.work.inspects - beforeDrawings.inspects).toBeGreaterThan(2);

    for (const args of [
      { child: "Drawings" },
      { folder: "root", child: "Drawings" },
      { folder: drawingsPage.folder },
      { folder: drawingsHandle },
    ]) {
      const before = { ...f.work };
      const reused = f.service.reuseListing!(args, f.grant());
      expect(reused).toEqual({
        kind: "prior_listing",
        historical: true,
        folderName: "Drawings",
        isRoot: false,
        entries: [],
      });
      expect(f.work.directoryScans - before.directoryScans).toBe(0);
      expect(f.work.entryInspects - before.entryInspects).toBe(0);
      expect(f.work.inspects - before.inspects).toBe(2);
    }

    // Depth-2 subfolder works via its returned folder handle with 0 scans and 3 ancestor inspects.
    const readyPage = entries(await f.invoke(list, { child: "Ready" }));
    const nestedHandle = handle(readyPage, "Nested");
    entries(await f.invoke(list, { folder: nestedHandle }));
    const beforeNested = { ...f.work };
    expect(f.service.reuseListing!({ folder: nestedHandle }, f.grant())).toEqual({
      kind: "prior_listing",
      historical: true,
      folderName: "Nested",
      isRoot: false,
      entries: [{ name: "leaf.txt", type: "file" }],
    });
    expect(f.work.directoryScans - beforeNested.directoryScans).toBe(0);
    expect(f.work.inspects - beforeNested.inspects).toBe(3);
    expect(f.work.entryInspects - beforeNested.entryInspects).toBe(1);
  });

  test("reuse fails closed on find, pagination, omitted or hidden non-dot entries, ambiguity, invalid args, foreign handles, and root-name child", async () => {
    using f = fixture();
    using foreign = fixture();
    const { dlopen } = require("bun:ffi") as typeof import("bun:ffi");
    const libc = dlopen("/usr/lib/libSystem.B.dylib", {
      chflags: { args: ["ptr", "u32"], returns: "i32" },
    });
    const hiddenNonDot = join(f.root, "Archive", "secret-flag.txt");
    try {
      const foreignRoot = entries(await foreign.invoke(list));
      const foreignReady = handle(foreignRoot, "Ready");

      // desktop_find_entries never populates reusable listing cache.
      expect(entries(await f.invoke(find, { name: "alpha" })).entries).toHaveLength(2);
      expect(f.service.reuseListing!({}, f.grant())).toBeUndefined();

      // Populate root and Ready, then check strict selector matching.
      const rootPage = entries(await f.invoke(list));
      const readyHandle = handle(rootPage, "Ready");
      entries(await f.invoke(list, { folder: readyHandle }));

      for (const args of [
        { child: "ready" },
        { child: "Work" },
        { folder: "root", child: "Work" },
        { child: "Absent" },
        { child: "../Elsewhere" },
        { child: "Ready", folder: readyHandle },
        { folder: foreignReady },
        { folder: crypto.randomUUID() },
        { folder: "invalid" },
        { cursor: crypto.randomUUID() },
      ]) {
        expect(f.service.reuseListing!(args, f.grant())).toBeUndefined();
      }
      // Reuse never answers for the root's own name. A fresh listing does.
      expect(entries(await f.invoke(list, { child: "Work" })).folder).toBe(rootPage.root.handle);

      // Genuine subfolder with same literal name as root stays distinct from root.
      mkdirSync(join(f.root, "Work"));
      writeFileSync(join(f.root, "Work", "inside.txt"), "inside");
      const sameNamed = entries(await f.invoke(list, { child: "Work" }));
      const freshRoot = entries(await f.invoke(list, { folder: "root" }));
      expect(f.service.reuseListing!({ child: "Work" }, f.grant())).toEqual({
        kind: "prior_listing",
        historical: true,
        folderName: "Work",
        isRoot: false,
        entries: [{ name: "inside.txt", type: "file" }],
      });
      expect(f.service.reuseListing!({ folder: "root" }, f.grant())).toEqual({
        kind: "prior_listing",
        historical: true,
        folderName: "Work",
        isRoot: true,
        entries: freshRoot.entries.map(({ name, type }) => ({ name, type })),
      });
      expect(f.service.reuseListing!({ folder: sameNamed.folder }, f.grant())).toEqual({
        kind: "prior_listing",
        historical: true,
        folderName: "Work",
        isRoot: false,
        entries: [{ name: "inside.txt", type: "file" }],
      });

      // Folder containing a non-dot UF_HIDDEN entry is skipped for reuse because unhiding it
      // via chflags(0) would not update directory mtime.
      writeFileSync(hiddenNonDot, "hidden");
      expect(libc.symbols.chflags(Buffer.from(hiddenNonDot + "\0"), 0x8000)).toBe(0);
      const archiveWithHidden = entries(await f.invoke(list, { child: "Archive" }));
      expect(archiveWithHidden.complete).toBe(true);
      expect(archiveWithHidden.entries).toEqual([]);
      expect(f.service.reuseListing!({ child: "Archive" }, f.grant())).toBeUndefined();
      expect(libc.symbols.chflags(Buffer.from(hiddenNonDot + "\0"), 0)).toBe(0);
      rmSync(hiddenNonDot);

      // Dotfiles (.DS_Store) cannot become visible without a rename (which changes dir mtime),
      // so a clean folder with .DS_Store still safely reuses and invalidates if renamed.
      writeFileSync(join(f.root, "Archive", ".DS_Store"), "meta");
      const archiveWithDot = entries(await f.invoke(list, { child: "Archive" }));
      expect(archiveWithDot.entries).toEqual([]);
      expect(f.service.reuseListing!({ child: "Archive" }, f.grant())).toEqual({
        kind: "prior_listing",
        historical: true,
        folderName: "Archive",
        isRoot: false,
        entries: [],
      });
      renameSync(join(f.root, "Archive", ".DS_Store"), join(f.root, "Archive", "visible.txt"));
      expect(f.service.reuseListing!({ child: "Archive" }, f.grant())).toBeUndefined();
      rmSync(join(f.root, "Archive", "visible.txt"));

      // Paginated folder (>64 entries) is never cached, and cursor requests never reuse.
      for (let i = 1; i <= 68; i++) {
        writeFileSync(join(f.root, "Ready", `page-${String(i).padStart(2, "0")}.txt`), "");
      }
      const page1 = entries(await f.invoke(list, { folder: readyHandle }));
      expect(page1.truncated).toBe(true);
      expect(f.service.reuseListing!({ folder: readyHandle }, f.grant())).toBeUndefined();
      expect(f.service.reuseListing!({ child: "Ready" }, f.grant())).toBeUndefined();
      expect(f.service.reuseListing!({ cursor: page1.cursor }, f.grant())).toBeUndefined();
      const page2 = entries(await f.invoke(list, { cursor: page1.cursor }));
      expect(page2.truncated).toBe(false);
      expect(f.service.reuseListing!({ folder: readyHandle }, f.grant())).toBeUndefined();

      // Folder with omitted entries (symlink) has complete: false -> never cached.
      symlinkSync(f.outside, join(f.root, "Archive", "sym"));
      const archivePage = entries(await f.invoke(list, { child: "Archive" }));
      expect(archivePage.complete).toBe(false);
      expect(archivePage.omitted).toBe(1);
      expect(f.service.reuseListing!({ child: "Archive" }, f.grant())).toBeUndefined();
    } finally {
      if (existsSync(hiddenNonDot)) {
        libc.symbols.chflags(Buffer.from(hiddenNonDot + "\0"), 0);
      }
      libc.close();
    }
  });

  test("reuse invalidates on metadata/visibility/hardlink/alias changes with unchanged dir mtime, same-name replacement, external changes, and mutations while preserving unchanged siblings", async () => {
    using f = fixture();
    const { dlopen } = require("bun:ffi") as typeof import("bun:ffi");
    const libc = dlopen("/usr/lib/libSystem.B.dylib", {
      chflags: { args: ["ptr", "u32"], returns: "i32" },
      setxattr: { args: ["ptr", "ptr", "ptr", "u64", "u32", "i32"], returns: "i32" },
    });
    const setAliasFlag = (path: string, flag: number) => {
      const info = Buffer.alloc(32);
      info.writeUInt16BE(flag, 8);
      return libc.symbols.setxattr(
        Buffer.from(path + "\0"),
        Buffer.from("com.apple.FinderInfo\0"),
        info,
        32,
        0,
        0,
      );
    };
    const readyFile = join(f.root, "Ready", "note.txt");
    const archiveFolder = join(f.root, "Archive");
    try {
      writeFileSync(readyFile, "v1");
      const rootPage = entries(await f.invoke(list));
      const readyHandle = handle(rootPage, "Ready");
      const archiveHandle = handle(rootPage, "Archive");
      const alphaHandle = handle(rootPage, "alpha.txt");
      entries(await f.invoke(list, { child: "Ready" }));
      entries(await f.invoke(list, { child: "Archive" }));

      // 1. In-place content/metadata edit (directory mtime stays put!) invalidates Ready
      // while leaving unchanged sibling Archive reusable with 0 directory scans.
      const readyMtimeBefore = statSync(join(f.root, "Ready"), { bigint: true }).mtimeNs;
      writeFileSync(readyFile, "v2-modified-in-place");
      expect(statSync(join(f.root, "Ready"), { bigint: true }).mtimeNs).toBe(readyMtimeBefore);
      expect(f.service.reuseListing!({ child: "Ready" }, f.grant())).toBeUndefined();
      const beforeSibling = { ...f.work };
      expect(f.service.reuseListing!({ child: "Archive" }, f.grant())).toEqual({
        kind: "prior_listing",
        historical: true,
        folderName: "Archive",
        isRoot: false,
        entries: [],
      });
      expect(f.work.directoryScans - beforeSibling.directoryScans).toBe(0);

      // 2. Hiding an existing entry via UF_HIDDEN (dir mtime stays put!) invalidates Ready.
      entries(await f.invoke(list, { child: "Ready" }));
      expect(f.service.reuseListing!({ child: "Ready" }, f.grant())).toBeDefined();
      expect(libc.symbols.chflags(Buffer.from(readyFile + "\0"), 0x8000)).toBe(0);
      expect(f.service.reuseListing!({ child: "Ready" }, f.grant())).toBeUndefined();
      expect(libc.symbols.chflags(Buffer.from(readyFile + "\0"), 0)).toBe(0);

      // 3. Turning an existing entry into a Finder alias (kIsAlias) or Finder-invisible (kIsInvisible)
      // while dir mtime stays put invalidates Ready.
      entries(await f.invoke(list, { child: "Ready" }));
      expect(f.service.reuseListing!({ child: "Ready" }, f.grant())).toBeDefined();
      expect(setAliasFlag(readyFile, 0x8000)).toBe(0);
      expect(f.service.reuseListing!({ child: "Ready" }, f.grant())).toBeUndefined();
      expect(setAliasFlag(readyFile, 0)).toBe(0);

      entries(await f.invoke(list, { child: "Ready" }));
      expect(f.service.reuseListing!({ child: "Ready" }, f.grant())).toBeDefined();
      expect(setAliasFlag(readyFile, 0x4000)).toBe(0);
      expect(f.service.reuseListing!({ child: "Ready" }, f.grant())).toBeUndefined();
      // While kIsInvisible is set on a non-dot entry, fresh listing does not re-cache Ready.
      expect(entries(await f.invoke(list, { child: "Ready" })).entries).toEqual([]);
      expect(f.service.reuseListing!({ child: "Ready" }, f.grant())).toBeUndefined();
      expect(setAliasFlag(readyFile, 0)).toBe(0);

      // 4. Hardlinking an existing file (nlink becomes 2, dir mtime stays put!) invalidates Ready.
      entries(await f.invoke(list, { child: "Ready" }));
      expect(f.service.reuseListing!({ child: "Ready" }, f.grant())).toBeDefined();
      linkSync(readyFile, join(f.outside, "hardlink-extra.txt"));
      expect(f.service.reuseListing!({ child: "Ready" }, f.grant())).toBeUndefined();
      rmSync(join(f.outside, "hardlink-extra.txt"));

      // 5. Replacing a file with a new file of the SAME visible name and identical content,
      // or replacing a file with a folder of the same visible name, invalidates Ready.
      entries(await f.invoke(list, { child: "Ready" }));
      expect(f.service.reuseListing!({ child: "Ready" }, f.grant())).toBeDefined();
      rmSync(readyFile);
      writeFileSync(readyFile, "v2-modified-in-place");
      expect(f.service.reuseListing!({ child: "Ready" }, f.grant())).toBeUndefined();

      entries(await f.invoke(list, { child: "Ready" }));
      expect(f.service.reuseListing!({ child: "Ready" }, f.grant())).toBeDefined();
      rmSync(readyFile);
      mkdirSync(readyFile);
      expect(f.service.reuseListing!({ child: "Ready" }, f.grant())).toBeUndefined();
      rmSync(readyFile, { recursive: true });
      writeFileSync(readyFile, "v2-modified-in-place");

      // 5b. In-place desktop_rename_file invalidates Ready while leaving unchanged sibling Archive reusable.
      const readyForRename = entries(await f.invoke(list, { child: "Ready" }));
      const noteHandle = handle(readyForRename, "note.txt");
      entries(await f.invoke(list, { child: "Archive" }));
      expect(f.service.reuseListing!({ child: "Ready" }, f.grant())).toBeDefined();
      expect(
        await f.invoke(rename, { source: noteHandle, new_name: "renamed-note.txt" }),
      ).toMatchObject({ effect: "verified" });
      expect(f.service.reuseListing!({ child: "Ready" }, f.grant())).toBeUndefined();
      expect(f.service.reuseListing!({ child: "Archive" }, f.grant())).toBeDefined();
      // Restore note.txt name for cleanup symmetry.
      renameSync(join(f.root, "Ready", "renamed-note.txt"), readyFile);

      // 6. Replacing a child folder with a new folder of the SAME visible name invalidates BOTH
      // the child and root listings while keeping unchanged sibling Archive reusable.
      entries(await f.invoke(list));
      entries(await f.invoke(list, { child: "Ready" }));
      entries(await f.invoke(list, { child: "Archive" }));
      renameSync(join(f.root, "Ready"), join(f.outside, "replaced-ready"));
      mkdirSync(join(f.root, "Ready"));
      expect(f.service.reuseListing!({ child: "Ready" }, f.grant())).toBeUndefined();
      expect(f.service.reuseListing!({ folder: readyHandle }, f.grant())).toBeUndefined();
      expect(f.service.reuseListing!({}, f.grant())).toBeUndefined();
      expect(f.service.reuseListing!({ child: "Archive" }, f.grant())).toBeDefined();

      // 7. Verified move invalidates source.parent (root) and destination (new Ready), not unchanged Archive,
      // and writes still require fresh identity.
      const updatedRoot = entries(await f.invoke(list));
      const newReadyHandle = handle(updatedRoot, "Ready");
      entries(await f.invoke(list, { child: "Ready" }));
      expect(await f.invoke(move, { source: alphaHandle, folder: newReadyHandle })).toMatchObject({
        effect: "verified",
      });
      expect(f.service.reuseListing!({}, f.grant())).toBeUndefined();
      expect(f.service.reuseListing!({ child: "Ready" }, f.grant())).toBeUndefined();
      expect(f.service.reuseListing!({ child: "Archive" }, f.grant())).toBeDefined();

      // 8. Hiding Archive itself via UF_HIDDEN or replacing Ready with a symlink invalidates reuse.
      expect(libc.symbols.chflags(Buffer.from(archiveFolder + "\0"), 0x8000)).toBe(0);
      expect(f.service.reuseListing!({ child: "Archive" }, f.grant())).toBeUndefined();
      expect(f.service.reuseListing!({ folder: archiveHandle }, f.grant())).toBeUndefined();
      expect(libc.symbols.chflags(Buffer.from(archiveFolder + "\0"), 0)).toBe(0);

      entries(await f.invoke(list, { child: "Ready" }));
      renameSync(join(f.root, "Ready"), join(f.outside, "sym-target"));
      symlinkSync(f.outside, join(f.root, "Ready"));
      expect(f.service.reuseListing!({ child: "Ready" }, f.grant())).toBeUndefined();
      rmSync(join(f.root, "Ready"));
      renameSync(join(f.outside, "sym-target"), join(f.root, "Ready"));

      // 9. Replacing pinned root invalidates ALL cached listings (root and children).
      entries(await f.invoke(list));
      entries(await f.invoke(list, { child: "Archive" }));
      expect(f.service.reuseListing!({}, f.grant())).toBeDefined();
      expect(f.service.reuseListing!({ child: "Archive" }, f.grant())).toBeDefined();
      renameSync(f.root, join(f.outside, "moved-root"));
      mkdirSync(f.root);
      expect(f.service.reuseListing!({ child: "Archive" }, f.grant())).toBeUndefined();
      expect(f.service.reuseListing!({}, f.grant())).toBeUndefined();
    } finally {
      if (existsSync(readyFile)) libc.symbols.chflags(Buffer.from(readyFile + "\0"), 0);
      if (existsSync(archiveFolder)) libc.symbols.chflags(Buffer.from(archiveFolder + "\0"), 0);
      libc.close();
    }
  });

  test("invalidation stays distinct from archival history, and Stop, holds, in-flight writes, corrections, and dispose fail closed", async () => {
    const outcome: FileOutcome = {};
    using f = fixture(outcome);
    const rootPage = entries(await f.invoke(list));
    const readyHandle = handle(rootPage, "Ready");
    const alphaHandle = handle(rootPage, "alpha.txt");
    entries(await f.invoke(list, { child: "Ready" }));
    expect(f.service.reuseListing!({}, f.grant())).toBeDefined();
    expect(f.service.reuseListing!({ child: "Ready" }, f.grant())).toBeDefined();

    // Explicit invalidation (e.g. post-save) clears cached listings without breaking live handles.
    f.service.invalidateListings!();
    expect(f.service.reuseListing!({}, f.grant())).toBeUndefined();
    expect(f.service.reuseListing!({ child: "Ready" }, f.grant())).toBeUndefined();
    expect(f.service.sourceKey(alphaHandle)).toBeDefined();
    expect(await f.invoke(metadata, { entry: alphaHandle })).toMatchObject({
      kind: "metadata",
      entry: { name: "alpha.txt", type: "file" },
    });

    // Re-populate cache to test Stop, speech hold, speechEpoch, and in-flight writes.
    entries(await f.invoke(list));
    expect(f.service.reuseListing!({}, f.grant())).toBeDefined();

    // Speech hold (dispatchable: false) fails closed without consuming ready().
    let readyCalled = 0;
    const heldGrant = f.grant();
    heldGrant.input.dispatchable = () => false;
    heldGrant.input.ready = async () => {
      readyCalled++;
      return true;
    };
    expect(f.service.reuseListing!({}, heldGrant)).toBeUndefined();
    expect(readyCalled).toBe(0);

    // Non-current or throwing grant fails closed.
    const staleGrant = f.grant();
    staleGrant.isCurrent = () => false;
    expect(f.service.reuseListing!({}, staleGrant)).toBeUndefined();
    const throwingGrant = f.grant();
    throwingGrant.input.speechEpoch = () => {
      throw new Error("disconnected");
    };
    expect(f.service.reuseListing!({}, throwingGrant)).toBeUndefined();

    // In-flight write blocks reuse immediately while queued behind readiness.
    const writeGate = Promise.withResolvers<boolean>();
    const writeGrant = f.grant();
    writeGrant.input.ready = () => writeGate.promise;
    const pendingMove = f.invoke(move, { source: alphaHandle, folder: readyHandle }, writeGrant);
    expect(f.service.reuseListing!({}, f.grant())).toBeUndefined();
    writeGate.resolve(true);
    expect(await pendingMove).toMatchObject({ effect: "verified" });

    // Correction scope never reuses listings.
    const correcting = createDesktopFiles(f.root, f.expected, { correcting: outcome.verified })!;
    try {
      entries(await correcting.invoke(list, {}, f.grant()));
      entries(await correcting.invoke(list, { child: "Ready" }, f.grant()));
      expect(correcting.reuseListing!({}, f.grant())).toBeUndefined();
      expect(correcting.reuseListing!({ child: "Ready" }, f.grant())).toBeUndefined();
    } finally {
      correcting.dispose();
    }

    // New Finder pin (fresh service on same directory) starts with an empty reuse cache
    // and never accepts handles from the earlier service.
    const freshPin = createDesktopFiles(f.root, f.expected)!;
    try {
      expect(freshPin.reuseListing!({}, f.grant())).toBeUndefined();
      expect(freshPin.reuseListing!({ folder: readyHandle }, f.grant())).toBeUndefined();
    } finally {
      freshPin.dispose();
    }

    // Uncertain change (outcome.unconfirmed) blocks reuse immediately.
    entries(await f.invoke(list));
    expect(f.service.reuseListing!({}, f.grant())).toBeDefined();
    outcome.unconfirmed = true;
    expect(f.service.reuseListing!({}, f.grant())).toBeUndefined();
    outcome.unconfirmed = false;
    expect(f.service.reuseListing!({}, f.grant())).toBeDefined();

    // Stop (aborted signal) fails closed, and dispose clears cache.
    entries(await f.invoke(list));
    expect(f.service.reuseListing!({}, f.grant())).toBeDefined();
    f.stop.abort();
    expect(f.service.reuseListing!({}, f.grant())).toBeUndefined();
    const freshStop = new AbortController();
    const liveGrant: Grant = {
      signal: freshStop.signal,
      isCurrent: () => true,
      toolCallId: "after-dispose",
      input: { ready: async () => true, dispatchable: () => true, speechEpoch: () => 0 },
    };
    expect(f.service.reuseListing!({}, liveGrant)).toBeDefined();
    f.service.dispose();
    expect(f.service.reuseListing!({}, liveGrant)).toBeUndefined();
  });
});

test("every refused argument says what is expected", () => {
  const known = crypto.randomUUID();
  for (const [name, args] of [
    [list, { child: "a/b" }],
    [list, { folder: "Desktop" }],
    [list, { child: "Plans", folder: known }],
    [list, { cursor: "next" }],
    [list, { cursor: known, finish_with: ["a.txt"] }],
    [list, { finish_with: ["a.txt", "a.txt"] }],
    [find, { name: "a/b" }],
    [metadata, { entry: "a.txt" }],
    [move, { source: known, folder: "Plans" }],
    [rename, { source: known, new_name: "a/b.txt" }],
  ] as const) {
    const tool = desktopFileTools.find((item) => item.name === name)!;
    const messages = tool.inputSchema.safeParse(args).error?.issues.map(({ message }) => message);
    expect(messages).toHaveLength(1);
    expect(messages![0]).not.toMatch(/^Invalid/u);
  }
});
