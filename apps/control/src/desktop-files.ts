import { randomUUID } from "node:crypto";
import { setImmediate } from "node:timers/promises";
import type { Live } from "./sky-desktop-native.ts";
import { openDesktopRoot, type DesktopRoot, type FileIdentity } from "./desktop-files-native.ts";
import {
  desktopFileTools,
  isDesktopFileRead,
  parseDesktopFileCall,
  type DesktopFileCall,
} from "./desktop-files-tools.ts";

export { desktopFileTools, isDesktopFileRead };

type Entry = { handle: string; name: string; type: "file" | "folder" };
type Target = { entry: Entry; identity: FileIdentity; relative: string; parent?: Target };
type Cursor = {
  folder: Target;
  query: string | undefined;
  afterName: string;
  priorOmitted: number;
};
type Action = Extract<DesktopFileCall, { args: { source: string } }>;
type Grant = Required<Live> & { toolCallId: string };

const PAGE_SIZE = 64;
const WINDOW_SIZE = 128;
const MAX_HANDLES = 1024;
const MAX_CURSORS = 32;
const MAX_INSPECTED_PER_CALL = 2048;

export const desktopFileRefusals = {
  InvalidArguments: "These arguments do not fit the file tool.",
  StaleEntry: "The folder or entry changed or is unavailable. Check the current listing.",
  DestinationExists: "An entry already exists there. Nothing was replaced.",
  DuplicateAction: "This action was already attempted. Check the current listing.",
  SpeechChanged: "Speech interrupted this step. Reconsider the request before continuing.",
  FileUnavailable: "The Mac could not complete this file request.",
  FileLimit: "This request reached the limit for folder discovery.",
  UncertainChange: "A previous change could not be verified. Do not retry it.",
};
type Code = keyof typeof desktopFileRefusals;
export type DesktopFilesResult =
  | {
      kind: "entries";
      root: Entry;
      folder: string;
      /** Name of the folder just checked. This label is not a handle or a path. */
      folderName: string;
      entries: Entry[];
      knownFolders?: (Entry & { parent: string })[];
      knownFoldersOmitted?: number;
      knownSource?: Entry & { parent: string };
      truncated: boolean;
      cursor?: string;
      omitted?: number;
      complete: boolean;
    }
  | { kind: "metadata"; entry: Entry & { sizeBytes?: number; modifiedMs: number } }
  | {
      kind: "action";
      action: Action["name"];
      completed: true;
      effect: "verified";
      proof: {
        kind: "file_moved" | "file_renamed";
        folder: string;
        folderName?: string;
        sourceFolderName?: string;
        name: string;
        sourceAbsent: true;
      };
    }
  | { kind: "action"; action: Action["name"]; completed: boolean; effect: "unknown"; proof?: never }
  | { kind: "refused"; code: Code; reason: string }
  | { kind: "cancelled"; dispatched: boolean };

export type DesktopFiles = {
  readonly tools: typeof desktopFileTools;
  /** Host-only bookkeeping. Never accepted as a handle or sent to the model. */
  sourceKey(handle: string): string | undefined;
  invoke(name: string, args: unknown, grant: Grant): Promise<DesktopFilesResult>;
  dispose(): void;
};

function refused(code: Code) {
  return { kind: "refused" as const, code, reason: desktopFileRefusals[code] };
}
function cancelled(dispatched = false) {
  return { kind: "cancelled" as const, dispatched };
}

function sameObject(a: FileIdentity, b: FileIdentity) {
  return a.dev === b.dev && a.ino === b.ino && a.birth === b.birth && a.type === b.type;
}
function matches(a: FileIdentity, b: FileIdentity) {
  return (
    sameObject(a, b) &&
    a.name === b.name &&
    (a.type === "folder" ||
      (a.changed === b.changed && a.modified === b.modified && a.size === b.size))
  );
}
const child = (folder: Target, name: string) =>
  folder.relative ? folder.relative + "/" + name : name;
const fold = (text: string) => text.normalize("NFC").toLowerCase();

function identityKey(identity: FileIdentity, parent?: Target) {
  return `${parent?.entry.handle ?? ""}\0${identity.type}\0${identity.dev}:${identity.ino}:${identity.birth}\0${identity.name}`;
}

function insertWindow(window: string[], name: string, limit: number): boolean {
  const tail = window[window.length - 1];
  if (window.length >= limit && tail !== undefined && name >= tail) return name > tail;
  let lo = 0;
  let hi = window.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (window[mid]! < name) lo = mid + 1;
    else hi = mid;
  }
  if (window[lo] === name) return false;
  window.splice(lo, 0, name);
  if (window.length > limit) {
    window.pop();
    return true;
  }
  return false;
}

/** Remains set across a correction if the kernel call has no conclusive readback. */
export type FileOutcome = { unconfirmed?: boolean };

/** One host-selected, physical Finder directory per live Computer Use run. */
export function createDesktopFiles(
  root: string,
  expected?: { dev: string; ino: string; birth?: string },
  outcome: FileOutcome = {},
): DesktopFiles | undefined {
  let directory: DesktopRoot | undefined;
  try {
    directory = openDesktopRoot(root);
    const pinned = directory?.pinned();
    if (
      directory &&
      pinned?.type === "folder" &&
      (!expected ||
        (String(pinned.dev) === expected.dev &&
          String(pinned.ino) === expected.ino &&
          (expected.birth === undefined || String(pinned.birth) === expected.birth)))
    )
      return service(directory, pinned, outcome);
  } catch {
    // Unsupported host, inaccessible folder or missing native primitive. No path diagnostics.
  }
  directory?.close();
}

function service(directory: DesktopRoot, pinned: FileIdentity, outcome: FileOutcome): DesktopFiles {
  const ended = new AbortController();
  const handles = new Map<string, Target>();
  const byIdentity = new Map<string, Target>();
  const focusedFolders = new Set<string>();
  const cursors = new Map<string, Cursor>();
  const attempts = new Set<string>();
  let lastCheckedFile: Target | undefined;
  let written = Promise.resolve();
  let idle = written;

  function touch(target: Target) {
    if (handles.get(target.entry.handle) !== target) return;
    handles.delete(target.entry.handle);
    handles.set(target.entry.handle, target);
  }

  function touchChain(target: Target) {
    for (let current: Target | undefined = target; current; current = current.parent)
      touch(current);
  }

  function focusFolder(target: Target) {
    if (!target.parent || target.identity.type !== "folder") return;
    if (handles.get(target.entry.handle) !== target) return;
    focusedFolders.delete(target.entry.handle);
    focusedFolders.add(target.entry.handle);
    while (focusedFolders.size > PAGE_SIZE) {
      const oldest = focusedFolders.values().next().value;
      if (oldest === undefined) break;
      focusedFolders.delete(oldest);
    }
  }

  function drop(target: Target) {
    handles.delete(target.entry.handle);
    focusedFolders.delete(target.entry.handle);
    const key = identityKey(target.identity, target.parent);
    if (byIdentity.get(key) === target) byIdentity.delete(key);
    if (lastCheckedFile === target) lastCheckedFile = undefined;
  }

  function lookup(identity: FileIdentity, parent?: Target): Target | undefined {
    const existing = byIdentity.get(identityKey(identity, parent));
    if (
      existing &&
      handles.get(existing.entry.handle) === existing &&
      existing.parent === parent &&
      matches(identity, existing.identity)
    )
      return existing;
  }

  function issue(identity: FileIdentity, parent?: Target): Target {
    const reused = lookup(identity, parent);
    if (reused) {
      touch(reused);
      return reused;
    }
    const key = identityKey(identity, parent);
    const superseded = byIdentity.get(key);
    // Retire a modified file's old handle while leaving its immutable Target intact.
    if (superseded && superseded.parent === parent && superseded.identity.type === "file") {
      drop(superseded);
    }
    const entry = Object.freeze({ handle: randomUUID(), name: identity.name, type: identity.type });
    const target: Target = {
      entry,
      identity,
      parent,
      relative: parent ? child(parent, identity.name) : "",
    };
    handles.set(entry.handle, target);
    byIdentity.set(key, target);
    return target;
  }
  const root = issue(pinned);

  function protectChain(target: Target, keep: Set<string>) {
    for (let current: Target | undefined = target; current; current = current.parent)
      keep.add(current.entry.handle);
  }

  function evict(needed: number, keep: Set<string>): boolean {
    if (handles.size + needed <= MAX_HANDLES) return true;
    for (const seen of handles.values()) {
      if (handles.size + needed <= MAX_HANDLES) return true;
      if (seen.identity.type === "file" && !keep.has(seen.entry.handle)) drop(seen);
    }
    if (handles.size + needed <= MAX_HANDLES) return true;
    const parents = new Set<string>();
    for (const seen of handles.values()) {
      if (seen.parent) parents.add(seen.parent.entry.handle);
    }
    for (const seen of handles.values()) {
      if (handles.size + needed <= MAX_HANDLES) return true;
      if (!keep.has(seen.entry.handle) && !parents.has(seen.entry.handle)) drop(seen);
    }
    if (handles.size + needed <= MAX_HANDLES) return true;
    for (const seen of handles.values()) {
      if (handles.size + needed <= MAX_HANDLES) return true;
      if (!keep.has(seen.entry.handle)) drop(seen);
    }
    return handles.size + needed <= MAX_HANDLES;
  }

  function issueCursor(
    folder: Target,
    query: string | undefined,
    afterName: string,
    priorOmitted: number,
  ): string {
    for (const [token, existing] of cursors) {
      if (
        existing.folder === folder &&
        existing.query === query &&
        existing.afterName === afterName &&
        existing.priorOmitted === priorOmitted
      ) {
        cursors.delete(token);
        cursors.set(token, existing);
        return token;
      }
    }
    const token = randomUUID();
    cursors.set(token, { folder, query, afterName, priorOmitted });
    while (cursors.size > MAX_CURSORS) {
      const oldest = cursors.keys().next().value;
      if (oldest === undefined) break;
      cursors.delete(oldest);
    }
    return token;
  }

  // Reopen every parent, including the host anchor. String-prefix and realpath checks
  // would accept a replacement directory or follow a link at the time of use.
  function refresh(target: Target): FileIdentity | undefined {
    if (target.parent && !refresh(target.parent)) return;
    const now = directory.inspect(target.relative);
    if (now && now !== "absent" && matches(now, target.identity)) return now;
  }

  async function discover(
    folder: Target,
    query: string | undefined,
    afterName: string | undefined,
    priorOmitted: number,
    dispatchable: () => boolean,
    live: () => boolean,
  ): Promise<DesktopFilesResult> {
    if (folder.identity.type !== "folder" || !refresh(folder)) return refused("StaleEntry");
    const found: FileIdentity[] = [];
    let floor = afterName;
    let totalScanned = 0;
    let inspected = 0;
    let pageOmitted = 0;
    let lastVisitedName: string | undefined;
    let truncated = false;

    for (;;) {
      const window: string[] = [];
      let hasBeyondWindow = false;
      for (const name of directory.names(folder.relative, folder.identity)) {
        // The sort window stays fixed in memory. Keep scanning the directory
        // until EOF, yielding to cancellation and rechecking the anchor.
        if (++totalScanned % 64 === 0) {
          await setImmediate();
          if (!dispatchable()) return live() ? refused("SpeechChanged") : cancelled();
          if (!refresh(folder)) return refused("StaleEntry");
        }
        if (name.startsWith(".") || (query && !fold(name).includes(query))) continue;
        if (floor !== undefined && name <= floor) continue;
        if (insertWindow(window, name, WINDOW_SIZE)) hasBeyondWindow = true;
      }
      if (!dispatchable()) return live() ? refused("SpeechChanged") : cancelled();
      if (!refresh(folder)) return refused("StaleEntry");

      let hitInspectBudget = false;
      for (const name of window) {
        if (inspected >= MAX_INSPECTED_PER_CALL) {
          truncated = true;
          hitInspectBudget = true;
          break;
        }
        if (++inspected % 16 === 0) {
          await setImmediate();
          if (!dispatchable()) return live() ? refused("SpeechChanged") : cancelled();
          if (!refresh(folder)) return refused("StaleEntry");
        }
        const item = directory.inspectEntry(child(folder, name));
        if (item === "absent" || item === "hidden") {
          lastVisitedName = name;
          continue;
        }
        if (item === "omitted" || item.dev !== pinned.dev || item.name !== name) {
          pageOmitted++;
          lastVisitedName = name;
          continue;
        }
        if (found.length < PAGE_SIZE) {
          found.push(item);
          lastVisitedName = name;
        } else {
          truncated = true;
          break;
        }
      }
      const lastWindow = window[window.length - 1];
      if (hitInspectBudget || truncated || !hasBeyondWindow || lastWindow === undefined) break;
      if (inspected >= MAX_INSPECTED_PER_CALL) {
        truncated = true;
        break;
      }
      floor = lastWindow;
    }

    if (!dispatchable()) return live() ? refused("SpeechChanged") : cancelled();
    if (!refresh(folder)) return refused("StaleEntry");
    const keep = new Set<string>([root.entry.handle]);
    protectChain(folder, keep);
    for (const saved of cursors.values()) protectChain(saved.folder, keep);
    for (const focused of focusedFolders) {
      const target = handles.get(focused);
      if (target) protectChain(target, keep);
      else focusedFolders.delete(focused);
    }
    if (lastCheckedFile && handles.get(lastCheckedFile.entry.handle) === lastCheckedFile) {
      protectChain(lastCheckedFile, keep);
    }
    let needed = 0;
    for (const item of found) {
      const existing = lookup(item, folder);
      if (existing) keep.add(existing.entry.handle);
      else needed++;
    }
    if (!evict(needed, keep)) return refused("FileLimit");
    touchChain(folder);
    focusFolder(folder);
    const issuedTargets = found.map((item) => issue(item, folder));
    const entries = issuedTargets.map((target) => target.entry);
    const totalOmitted = priorOmitted + pageOmitted;
    const complete = !truncated && totalOmitted === 0;
    const nextCursor =
      truncated && lastVisitedName !== undefined
        ? issueCursor(folder, query, lastVisitedName, totalOmitted)
        : undefined;

    // Track an unambiguous exact-filename file match for inverse-order flows (file first,
    // then directory search). Never infer a source from substring, ambiguous, or partial lookups.
    const fileTargets = issuedTargets.filter((target) => target.identity.type === "file");
    const singleFile = issuedTargets.length === 1 ? fileTargets[0] : undefined;
    if (query !== undefined) {
      // Even a final page with one exact match can follow other matches on earlier pages.
      if (
        afterName === undefined &&
        complete &&
        singleFile &&
        fold(singleFile.identity.name) === query
      ) {
        lastCheckedFile = singleFile;
      } else if (fileTargets.length > 0 || totalOmitted > 0) {
        lastCheckedFile = undefined;
      }
      const singleFolder =
        issuedTargets.length === 1 && issuedTargets[0]?.identity.type === "folder"
          ? issuedTargets[0]
          : undefined;
      if (singleFolder) {
        focusFolder(singleFolder);
      } else {
        for (const target of issuedTargets) {
          if (target.identity.type === "folder" && fold(target.identity.name) === query)
            focusFolder(target);
        }
      }
    }

    // Reissue up to one page of freshly revalidated prior folder references, ordered by utility:
    // direct ancestors, explicitly used/searched folders (MRU), then remaining live folders (MRU).
    const currentHandles = new Set(entries.map((entry) => entry.handle));
    const currentRelatives = new Set(issuedTargets.map((target) => target.relative));
    const latestByRelative = new Map<string, Target>();
    for (const target of handles.values()) {
      if (target.parent && target.identity.type === "folder") {
        latestByRelative.set(target.relative, target);
      }
    }

    const candidates: Target[] = [];
    const seenHandles = new Set<string>();
    const consider = (target: Target | undefined) => {
      if (
        !target ||
        !target.parent ||
        target.identity.type !== "folder" ||
        handles.get(target.entry.handle) !== target ||
        handles.get(target.parent.entry.handle) !== target.parent ||
        latestByRelative.get(target.relative) !== target ||
        currentHandles.has(target.entry.handle) ||
        currentRelatives.has(target.relative) ||
        seenHandles.has(target.entry.handle)
      )
        return;
      seenHandles.add(target.entry.handle);
      candidates.push(target);
    };

    for (let current: Target | undefined = folder; current; current = current.parent)
      consider(current);
    for (
      let current: Target | undefined = lastCheckedFile?.parent;
      current;
      current = current.parent
    )
      consider(current);
    const focusedList = [...focusedFolders];
    for (let i = focusedList.length - 1; i >= 0; i--) {
      consider(handles.get(focusedList[i]!));
    }
    const allTargets = [...handles.values()];
    for (let i = allTargets.length - 1; i >= 0; i--) {
      consider(allTargets[i]);
    }

    const known: (Entry & { parent: string })[] = [];
    let knownChecked = 0;
    let knownFoldersOmitted = 0;
    for (let i = 0; i < candidates.length; i++) {
      if (known.length >= PAGE_SIZE) {
        knownFoldersOmitted = candidates.length - i;
        break;
      }
      if (++knownChecked % 16 === 0) {
        await setImmediate();
        if (!dispatchable()) return live() ? refused("SpeechChanged") : cancelled();
        if (!refresh(folder)) return refused("StaleEntry");
      }
      const candidate = candidates[i]!;
      if (candidate.parent && refresh(candidate)) {
        known.push({ ...candidate.entry, parent: candidate.parent.entry.handle });
      } else {
        focusedFolders.delete(candidate.entry.handle);
      }
    }

    let knownSource: (Entry & { parent: string }) | undefined;
    if (lastCheckedFile) {
      const candidate = lastCheckedFile;
      if (
        candidate.parent &&
        handles.get(candidate.entry.handle) === candidate &&
        refresh(candidate)
      ) {
        if (!currentHandles.has(candidate.entry.handle)) {
          knownSource = { ...candidate.entry, parent: candidate.parent.entry.handle };
        }
      } else {
        lastCheckedFile = undefined;
      }
    }

    return {
      kind: "entries",
      ...(known.length > 0 && { knownFolders: known }),
      ...(knownFoldersOmitted > 0 && { knownFoldersOmitted }),
      ...(knownSource && { knownSource }),
      root: root.entry,
      folder: folder.entry.handle,
      folderName: folder.entry.name,
      entries,
      truncated,
      ...(nextCursor && { cursor: nextCursor }),
      ...(totalOmitted > 0 && { omitted: totalOmitted }),
      complete,
    };
  }

  async function change(
    call: Action,
    grant: Grant,
    dispatchable: () => boolean,
    live: () => boolean,
  ): Promise<DesktopFilesResult> {
    if (outcome.unconfirmed) return refused("UncertainChange");
    const attemptKey = `${grant.toolCallId}\0${call.args.source}`;
    if (attempts.has(attemptKey)) return refused("DuplicateAction");
    const source = handles.get(call.args.source);
    if (!source?.parent || source.identity.type !== "file") return refused("StaleEntry");
    const target = call.args.folder === undefined ? source.parent : handles.get(call.args.folder);
    if (!target || target.identity.type !== "folder") return refused("StaleEntry");
    const name = call.name === "desktop_rename_file" ? call.args.new_name : source.identity.name;
    const destination = child(target, name);

    if (!dispatchable()) return live() ? refused("SpeechChanged") : cancelled();
    if (!refresh(target)) return refused("StaleEntry");
    if (directory.inspect(destination) !== "absent") return refused("DestinationExists");
    const before = refresh(source);
    if (!before) return refused("StaleEntry");

    // No yield or diagnostic callback between the final grant check and dispatch.
    const check = grant.input.onInputCheck;
    const allowed = dispatchable();
    if (check) queueMicrotask(() => check(allowed));
    if (!allowed) return live() ? refused("SpeechChanged") : cancelled();
    // A settled attempt remains spent for the lifetime of this task.
    attempts.add(attemptKey);
    let completed = false;
    try {
      outcome.unconfirmed = true;
      const error = directory.rename(source.relative, destination);
      if (error === 17 || error === 18) {
        // EEXIST or EXDEV. The kernel refused the change. Never copy as fallback.
        outcome.unconfirmed = false;
        return refused(error === 17 ? "DestinationExists" : "FileUnavailable");
      }
      if (error !== 0) {
        // A definite nonzero rename failure is non-terminal only when an independent readback
        // rechecking both hierarchies proves the source is unchanged and destination is absent.
        await setImmediate();
        const stillSource =
          live() && refresh(source.parent) && refresh(target) ? refresh(source) : undefined;
        if (
          stillSource &&
          matches(stillSource, before) &&
          directory.inspect(destination) === "absent" &&
          refresh(source.parent) &&
          refresh(target) &&
          live()
        ) {
          outcome.unconfirmed = false;
          return refused("FileUnavailable");
        }
        for (const seen of handles.values()) if (sameObject(seen.identity, before)) drop(seen);
        lastCheckedFile = undefined;
        return live()
          ? { kind: "action", action: call.name, completed: false, effect: "unknown" }
          : cancelled(true);
      }
      completed = true;
      // Retire all aliases of the source handle, including parallel discovery results.
      for (const seen of handles.values()) if (sameObject(seen.identity, before)) drop(seen);
      lastCheckedFile = undefined;

      await setImmediate();
      if (live() && refresh(source.parent) && refresh(target)) {
        const after = directory.inspect(destination);
        if (
          after &&
          after !== "absent" &&
          sameObject(after, before) &&
          after.name.normalize("NFC") === name.normalize("NFC") &&
          after.size === before.size &&
          after.modified === before.modified &&
          directory.inspect(source.relative) === "absent" &&
          refresh(source.parent) &&
          refresh(target) &&
          live()
        ) {
          touchChain(target);
          focusFolder(target);
          outcome.unconfirmed = false;
          return {
            kind: "action",
            action: call.name,
            completed: true,
            effect: "verified",
            proof: {
              kind: call.name === "desktop_move_file" ? "file_moved" : "file_renamed",
              folder: target.entry.handle,
              ...(call.args.folder !== undefined && {
                sourceFolderName: source.parent.entry.name,
                folderName: target.entry.name,
              }),
              name: after.name,
              sourceAbsent: true,
            },
          };
        }
      }
    } catch {
      // Once dispatched, an exception cannot establish that nothing changed.
    }
    lastCheckedFile = undefined;
    return live()
      ? { kind: "action", action: call.name, completed, effect: "unknown" }
      : cancelled(true);
  }

  async function perform(
    call: DesktopFileCall,
    grant: Grant,
    epoch: number,
  ): Promise<DesktopFilesResult> {
    const { signal, input } = grant;
    const live = () => {
      try {
        return grant.isCurrent() === true && !signal.aborted;
      } catch {
        return false;
      }
    };
    const dispatchable = () =>
      input.dispatchable() === true && input.speechEpoch() === epoch && live();
    try {
      if (!live() || (await ready(grant)) !== true || !live()) return cancelled();
      if (call.name === "desktop_move_file" || call.name === "desktop_rename_file")
        return await change(call, grant, dispatchable, live);
      if (!dispatchable()) return refused("SpeechChanged");
      if (call.name === "desktop_entry_metadata") {
        const target = handles.get(call.args.entry);
        const info = target && refresh(target);
        if (!target || !info) return refused("StaleEntry");
        touchChain(target);
        if (target.identity.type === "file") lastCheckedFile = target;
        else focusFolder(target);
        return {
          kind: "metadata",
          entry: {
            ...target.entry,
            modifiedMs: Number(info.modified / 1_000_000n),
            ...(info.type === "file" && { sizeBytes: Number(info.size) }),
          },
        };
      }
      const query = "name" in call.args ? fold(call.args.name) : undefined;
      const cursorToken = call.args.cursor;
      const savedCursor = cursorToken ? cursors.get(cursorToken) : undefined;
      if (cursorToken && !savedCursor) return refused("StaleEntry");
      const requested = call.args.folder;
      const folder =
        requested === "root"
          ? root
          : requested
            ? handles.get(requested)
            : (savedCursor?.folder ?? root);
      if (!folder) return refused("StaleEntry");
      if (cursorToken && savedCursor) {
        if (savedCursor.folder !== folder || savedCursor.query !== query)
          return refused("StaleEntry");
        cursors.delete(cursorToken);
        cursors.set(cursorToken, savedCursor);
      }
      return await discover(
        folder,
        query,
        savedCursor?.afterName,
        savedCursor?.priorOmitted ?? 0,
        dispatchable,
        live,
      );
    } catch {
      return live() ? refused("FileUnavailable") : cancelled();
    }
  }

  return {
    tools: desktopFileTools,
    sourceKey(handle) {
      // Match the native readback's sameObject test across a metadata refresh.
      // A replacement in the same path must not settle the earlier refusal.
      const id = handles.get(handle)?.identity;
      return id?.type === "file" ? `${id.dev}:${id.ino}:${id.birth}` : undefined;
    },
    invoke(name, args, grant) {
      const call = parseDesktopFileCall(name, args);
      if (!call || !grant.toolCallId) return Promise.resolve(refused("InvalidArguments"));
      let epoch: number;
      try {
        epoch = grant.input.speechEpoch();
        if (!Number.isSafeInteger(epoch)) return Promise.resolve(cancelled());
      } catch {
        return Promise.resolve(cancelled());
      }
      const invocation = { ...grant, signal: AbortSignal.any([grant.signal, ended.signal]) };
      const read = isDesktopFileRead(name);
      const result = (read ? written : idle).then(() => perform(call, invocation, epoch));
      const done = result.then(() => {});
      if (read) idle = Promise.all([idle, done]).then(() => {});
      else written = idle = done;
      return result;
    },
    dispose() {
      if (ended.signal.aborted) return;
      ended.abort();
      lastCheckedFile = undefined;
      focusedFolders.clear();
      handles.clear();
      byIdentity.clear();
      cursors.clear();
      attempts.clear();
      directory.close();
    },
  };
}

// A Stop must release the queue even when the host still holds for speech.
async function ready({ signal, input }: Grant) {
  const stopped = Promise.withResolvers<boolean>();
  const stop = () => stopped.resolve(false);
  signal.addEventListener("abort", stop, { once: true });
  try {
    return await Promise.race([input.ready(), stopped.promise]);
  } finally {
    signal.removeEventListener("abort", stop);
  }
}
