import { afterEach, expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DesktopAccess } from "./desktop-access.ts";
import { openFinderFiles, type FinderScope } from "./finder-files.ts";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const mac = test.skipIf(process.platform !== "darwin");
function folder() {
  const path = mkdtempSync(join(realpathSync(tmpdir()), "file-bridge-"));
  roots.push(path);
  const { dev, ino } = statSync(path, { bigint: true });
  const identity = { path, dev: String(dev), ino: String(ino) };
  const script = join(path, ".finder-fixture");
  const owner = new AbortController();
  const run = {
    mode: "on" as const,
    signal: owner.signal,
    ready: async () => true,
    dispatchable: () => true,
  };
  function result(data: unknown) {
    writeFileSync(
      script,
      `#!/bin/sh
set -eu
test "$1" = finder-folder && test "$2" = --denied-bundles && test "$3" = com.example
test "$4" = --denied-titles && test "$5" = Confidential
test -z "\${PRIVATE_CONTEXT:-}" || exit 3
printf '%s' '${JSON.stringify(data)}'
`,
      { mode: 0o700 },
    );
  }
  const env = {
    PRIVATE_CONTEXT: "private",
    OVERSEER_SNAPSHOT_DENIED_BUNDLES: "com.example",
    OVERSEER_SNAPSHOT_DENIED_TITLES: "Confidential",
  };
  result(identity);
  return { owner, env, identity, script, run, result };
}

function grantFor(files: {
  current(): boolean;
  signal: AbortSignal;
  ready(): Promise<boolean>;
  dispatchable(): boolean;
  speechEpoch(): number;
}) {
  return {
    signal: files.signal,
    isCurrent: files.current,
    toolCallId: crypto.randomUUID(),
    input: files,
  };
}

const caller = {
  sessionId: "mac",
  ownerId: "operator",
  connectionEpoch: 44,
  threadGeneration: 1,
  contextEpoch: 2,
};

mac(
  "the Finder helper sees the observed window and deny rules, never a path from the model",
  async () => {
    const { env, identity, run, script, owner } = folder();
    const external = folder();
    const name = "Unnamed.excalidraw";
    const leaf = join(external.identity.path, name);
    const fileScope: FinderScope = {};
    const initial = await openFinderFiles(env, { ...run, fileScope }, script);
    expect(initial).toBeDefined();
    initial!.recordBrowserInput!("c".repeat(64), Date.now() - 1);
    writeFileSync(leaf, "synthetic");
    const before = statSync(leaf, { bigint: true });
    const proof = {
      ...external.identity,
      name,
      fileDev: String(before.dev),
      fileIno: String(before.ino),
      quarantinedAt: Number(before.birthtimeNs / 1_000_000_000n),
      originHash: "c".repeat(64),
    };
    function selected(answer: object) {
      writeFileSync(
        script,
        [
          "#!/bin/sh",
          "set -eu",
          'test "$#" = 7',
          'test "$1" = finder-selection && test "$2" = --window-id && test "$3" = 88',
          'test "$4" = --denied-bundles && test "$5" = com.example',
          'test "$6" = --denied-titles && test "$7" = Confidential',
          'test -z "${PRIVATE_CONTEXT:-}" || exit 3',
          "printf '%s' '" + JSON.stringify(answer) + "'",
        ].join("\n"),
      );
    }
    selected(proof);
    const claim = "desktop_claim_revealed_file";
    const args = { observation: "view" };
    const grant = (signal: AbortSignal) => ({
      ...grantFor({ ...run, signal, current: () => true, speechEpoch: () => 0 }),
      selection: () => ({ windowId: 88, name }),
    });
    const metadata = await initial!.invoke(claim, args, grant(run.signal));
    if (metadata.kind !== "metadata") throw Error("missing selected file");
    expect(metadata.entry.name).toBe(name);
    expect(JSON.stringify(metadata)).not.toContain(external.identity.path);
    for (const answer of [
      { ...proof, extra: true },
      { ...proof, originHash: undefined },
      { status: "unavailable" },
    ]) {
      selected(answer);
      expect(await initial!.invoke(claim, args, grant(run.signal))).toMatchObject({
        code: "DownloadUnavailable",
      });
    }
    selected(proof);
    owner.abort();
    const corrected = { ...run, signal: new AbortController().signal, fileScope };
    const replacement = await openFinderFiles(env, corrected, script);
    const next = grant(corrected.signal);
    try {
      const updated = await replacement!.invoke(claim, args, next);
      if (updated.kind !== "metadata") throw Error("missing selection after replacement");
      expect(updated.root?.name).toBe(identity.path.split("/").at(-1)!);
      expect(updated.entry.handle).not.toBe(metadata.entry.handle);
      expect(
        await replacement!.invoke("desktop_entry_metadata", { entry: metadata.entry.handle }, next),
      ).toMatchObject({ code: "StaleEntry" });
    } finally {
      replacement?.dispose();
    }

    const fresh = folder();
    const unrelated = await openFinderFiles(fresh.env, fresh.run, fresh.script);
    try {
      expect(await unrelated!.invoke(claim, args, grant(fresh.run.signal))).toMatchObject({
        code: "DownloadUnavailable",
      });
    } finally {
      unrelated?.dispose();
    }
  },
);

function task() {
  const access = new DesktopAccess({
    preview: {
      start() {},
      stop() {},
      latest() {
        return;
      },
    },
    available: () => true,
    invalidate() {},
    interrupt() {},
  });
  access.attach(
    caller,
    () => true,
    () => {},
  );
  access.set(caller, true);
  const start = (id: string) => access.begin(caller, id, "on")!;
  const replace = (id: string, dependent = true) => {
    access.speech(caller, "start");
    access.speech(caller, "replace", id);
    return access.begin(caller, "request-" + id, "on", dependent ? id : undefined)!;
  };
  return { access, start, replace };
}

mac(
  "a spoken correction after entering Inbox uses the original Finder root with fresh handles",
  async () => {
    const { env, identity, script, result } = folder();
    const { start, replace } = task();
    const { path } = identity;
    const inbox = join(path, "Inbox");
    const ready = join(path, "Ready");
    const archive = join(path, "Archive");
    for (const dir of [inbox, ready, archive]) mkdirSync(dir);
    writeFileSync(join(inbox, "sample.txt"), "synthetic");
    const initial = start("initial");
    const files = await openFinderFiles(env, initial, script);
    const old = await files!.invoke("desktop_list_folder", {}, grantFor(initial));
    if (old.kind !== "entries") throw new Error("Missing root");
    const inboxId = old.entries.find((e) => e.name === "Inbox")!.handle;
    const stat = statSync(inbox, { bigint: true });
    result({ path: inbox, dev: String(stat.dev), ino: String(stat.ino) });
    const current = replace("correction");
    const fresh = await openFinderFiles(env, current, script);
    expect(initial.signal.aborted).toBe(true);
    expect(await files!.invoke("desktop_list_folder", {}, grantFor(initial))).toMatchObject({
      kind: "cancelled",
    });
    const request = (op: string, args: unknown) => fresh!.invoke(op, args, grantFor(current));
    expect(await request("desktop_entry_metadata", { entry: inboxId })).toMatchObject({
      kind: "refused",
      code: "StaleEntry",
    });
    const root = await request("desktop_list_folder", { folder: "root" });
    if (root.kind !== "entries") throw new Error("Missing new listing");
    expect(root.entries.map((item) => item.name)).toEqual(["Archive", "Inbox", "Ready"]);
    expect(root.root.handle).not.toBe(old.root.handle);
    const handle = (title: string) => root.entries.find((item) => item.name === title)!.handle;
    const source = await request("desktop_find_entries", {
      folder: handle("Inbox"),
      name: "sample.txt",
    });
    if (source.kind !== "entries") throw new Error("Missing source");
    expect(
      await request("desktop_move_file", {
        folder: handle("Ready"),
        source: source.entries[0]!.handle,
      }),
    ).toMatchObject({
      kind: "action",
      effect: "verified",
      proof: { kind: "file_moved", sourceAbsent: true },
    });
    expect(readFileSync(join(ready, "sample.txt"), "utf8")).toBe("synthetic");
    expect(readdirSync(archive)).toEqual([]);
    expect(readdirSync(inbox)).toEqual([]);
    const independent = replace("drawing", false);
    const next = await openFinderFiles(env, independent, script);
    expect(await next!.invoke("desktop_list_folder", {}, grantFor(independent))).toMatchObject({
      kind: "entries",
      root: { name: "Inbox" },
      entries: [],
    });
    independent.finish();
  },
);

mac(
  "an answer held during speech keeps the original Finder folder, never its handles",
  async () => {
    const { env, script, identity } = folder();
    const other = folder();
    const { access, start } = task();
    writeFileSync(join(identity.path, "checked.txt"), "synthetic");
    const original = start("archive");
    const files = await openFinderFiles(env, original, script);
    const old = await files!.invoke("desktop_list_folder", {}, grantFor(original));
    if (old.kind !== "entries") throw new Error("Missing root");
    const handle = old.entries[0]!.handle;
    access.speech(caller, "start", "speech");
    original.finish({ pending: true });
    expect(original.signal.aborted).toBe(true);
    expect(await files!.invoke("desktop_list_folder", {}, grantFor(original))).toMatchObject({
      kind: "cancelled",
    });
    access.speech(caller, "replace", "speech");
    const next = access.begin(caller, "ready", "on", "speech")!;
    const reopened = await openFinderFiles(other.env, next, other.script);
    expect(await reopened!.invoke("desktop_list_folder", {}, grantFor(next))).toMatchObject({
      kind: "entries",
      entries: [{ name: "checked.txt" }],
    });
    expect(
      await reopened!.invoke("desktop_entry_metadata", { entry: handle }, grantFor(next)),
    ).toMatchObject({
      kind: "refused",
      code: "StaleEntry",
    });
    next.finish();
  },
);

mac(
  "a correction cannot switch to another Finder folder after the pinned root has gone away",
  async () => {
    const before = folder(),
      after = folder();
    const { start, replace } = task();
    const run = start("initial");
    const initial = await openFinderFiles(before.env, run, before.script);
    expect(initial).toBeDefined();
    const retired = before.identity.path + "-retired";
    renameSync(before.identity.path, retired);
    roots.push(retired);
    mkdirSync(before.identity.path);
    const next = replace("corrected");
    expect(await openFinderFiles(after.env, next, after.script)).toBeUndefined();
    const last = replace("corrected-again");
    expect(await openFinderFiles(after.env, last, after.script)).toBeUndefined();
    last.finish();
  },
);

mac(
  "a dependent request cannot gain native tools from navigation after an unavailable origin",
  async () => {
    const before = folder();
    const { access, start, replace } = task();
    const run = start("no-root");
    before.result({});
    expect(await openFinderFiles(before.env, run, before.script)).toBeUndefined();
    before.result(before.identity);
    const correction = replace("correction");
    expect(await openFinderFiles(before.env, correction, before.script)).toBeUndefined();
    access.speech(caller, "cancel");
    const next = start("standalone");
    expect(await openFinderFiles(before.env, next, before.script)).toBeDefined();
    next.finish();
  },
);

mac("correction during move readback cannot reopen a write with an unknown outcome", async () => {
  const { env, identity, script } = folder();
  const { start, replace } = task();
  const run = start("initial");
  const files = await openFinderFiles(env, run, script);
  writeFileSync(join(identity.path, "source.txt"), "synthetic");
  const listing = await files!.invoke("desktop_list_folder", {}, grantFor(run));
  if (listing.kind !== "entries") throw new Error("Missing file");
  const switched = Promise.withResolvers<typeof run>();
  const grant = grantFor(run);
  const action = await files!.invoke(
    "desktop_rename_file",
    { source: listing.entries[0]!.handle, new_name: "draft.txt" },
    {
      ...grant,
      input: {
        ...run,
        onInputCheck(ok) {
          if (ok) switched.resolve(replace("correction"));
        },
      },
    },
  );
  expect(action).toEqual({ kind: "cancelled", dispatched: true });
  expect(readFileSync(join(identity.path, "draft.txt"), "utf8")).toBe("synthetic");
  const next = await switched.promise;
  expect(next.fileScope?.unconfirmed).toBe(true);
  expect(await openFinderFiles(env, next, script)).toBeUndefined();
  next.finish();
});

mac(
  "intervening Stop, revoked grant or mismatched turn drops the anchor instead of using current Finder",
  async () => {
    const { env, script } = folder();
    for (const event of ["stop", "revoke", "turn", "unstarted"]) {
      const { start, access } = task();
      const first = start("first");
      if (event !== "unstarted") expect(await openFinderFiles(env, first, script)).toBeDefined();
      access.speech(caller, "start");
      access.speech(caller, "replace", "correction");
      if (event === "stop") access.speech(caller, "cancel");
      if (event === "revoke") {
        access.set(caller, false);
        access.set(caller, true);
      }
      const next = access.begin(caller, "next", "on", event === "turn" ? "another" : "correction")!;
      expect(await openFinderFiles(env, next, script)).toBeUndefined();
      next.finish();
    }
  },
);
mac("the Finder bridge accepts only the native identity and retires it at grant end", async () => {
  const { owner, script, env, run, identity } = folder();
  writeFileSync(join(identity.path, "source.txt"), "synthetic");
  const files = await openFinderFiles(env, run, script);
  expect(files).toBeDefined();
  const grant = {
    signal: new AbortController().signal,
    isCurrent: () => true,
    toolCallId: "lookup",
    input: { ready: async () => true, dispatchable: () => true, speechEpoch: () => 0 },
  };
  const response = await files!.invoke("desktop_list_folder", {}, grant);
  expect(response).toMatchObject({ kind: "entries", entries: [{ name: "source.txt" }] });
  expect(JSON.stringify(response)).not.toContain(identity.path);
  owner.abort();
  expect(await files!.invoke("desktop_list_folder", {}, grant)).toMatchObject({
    kind: "cancelled",
  });
});

mac(
  "an interruption while reading the Finder identity can resume only the same grant",
  async () => {
    const { owner, script, env, run } = folder();
    const hold = Promise.withResolvers<boolean>();
    let awake = true;
    const waiting = Promise.withResolvers<void>();
    const request = openFinderFiles(
      env,
      {
        ...run,
        dispatchable: () => awake,
        ready: () => {
          waiting.resolve();
          return hold.promise;
        },
      },
      script,
    );
    awake = false;
    expect(
      await Promise.race([request.then(() => "early"), waiting.promise.then(() => "held")]),
    ).toBe("held");
    awake = true;
    hold.resolve(true);
    const files = await request;
    expect(files).toBeDefined();
    owner.abort();
  },
);

mac("no file driver for an ungranted, stale, malformed or unavailable Finder anchor", async () => {
  const { owner, script, env, run, result, identity } = folder();
  expect(await openFinderFiles(env, { ...run, mode: "read" }, script)).toBeUndefined();
  expect(await openFinderFiles(env, { ...run, dispatchable: () => false }, script)).toBeUndefined();
  for (const payload of [
    { ...identity, ino: "0" },
    { ...identity, dev: "0" },
    { ...identity, extra: "value" },
    { path: identity.path },
    { status: "unavailable" },
  ]) {
    result(payload);
    expect(await openFinderFiles(env, run, script)).toBeUndefined();
  }
  result(identity);
  let live = true;
  const opening = openFinderFiles(env, { ...run, dispatchable: () => live }, script);
  live = false;
  expect(await opening).toBeUndefined();
  owner.abort();
  expect(await openFinderFiles(env, run, script)).toBeUndefined();
});
