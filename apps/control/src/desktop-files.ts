import { createHash, randomUUID } from "node:crypto";
import { extname } from "node:path";
import { setImmediate, setTimeout } from "node:timers/promises";
import type { Live } from "./sky-desktop-native.ts";
import { openDesktopRoot, type DesktopRoot, type FileIdentity } from "./desktop-files-native.ts";
import {
  desktopFileTools,
  isDesktopFileRead,
  parseDesktopFileCall,
  visibleName,
  type DesktopFileCall,
} from "./desktop-files-tools.ts";

export { desktopFileTools, isDesktopFileRead };

type Entry = {
  handle: string;
  name: string;
  type: "file" | "folder";
  earlierDestination?: true;
  earlierChange?: true;
};
type Target = { entry: Entry; identity: FileIdentity; relative: string; parent?: Target };
type Cursor = {
  folder: Target;
  query: string | undefined;
  afterName: string;
  priorOmitted: number;
};
type Action = Extract<DesktopFileCall, { args: { source: string } }>;
export type DesktopFileGrant = Required<Live> & {
  toolCallId: string;
  selection?(observation: string): { windowId: number; name: string } | undefined;
};
type Grant = DesktopFileGrant;

export type HistoricalDesktopListing = {
  readonly kind: "prior_listing";
  readonly historical: true;
  /** Visible name of the listed folder. Never a path or handle. */
  readonly folderName: string;
  /** True only when the listing is for the pinned original Finder root. */
  readonly isRoot: boolean;
  /** Every visible entry, each confirmed unchanged before reuse. Never a handle. */
  readonly entries: readonly { readonly name: string; readonly type: "file" | "folder" }[];
};

/** Private response from the signed Finder helper. No paths, IDs or hashes go on the wire. */
export type RevealedFile = {
  path: string;
  dev: string;
  ino: string;
  name: string;
  fileDev: string;
  fileIno: string;
  quarantinedAt: number;
  originHash: string;
};
export type DownloadAccess = {
  origins: Map<string, number>;
  read(windowId: number, signal: AbortSignal): Promise<RevealedFile | undefined>;
};
type KnownFolders = {
  knownFolders?: (Entry & { parent: string })[];
  knownFoldersOmitted?: number;
};
type KnownSource = Entry & ({ parent: string } | { download: true });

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
  FileUnavailable: "The computer could not complete this file request.",
  DownloadUnavailable:
    "I could not match this selection to a new export. Use Show in Finder on one file saved by Safari during this request and observe that window. Do not download again just to verify delivery.",
  FileLimit: "This request reached the limit for folder discovery.",
  UncertainChange: "A previous change could not be verified. Do not retry it.",
};
type Code = keyof typeof desktopFileRefusals;
export type DesktopFilesResult =
  | (KnownFolders & {
      kind: "entries";
      root: Entry;
      folder: string;
      /** Name of the folder just checked. This label is not a handle or a path. */
      folderName: string;
      entries: Entry[];
      knownSource?: KnownSource;
      truncated: boolean;
      cursor?: string;
      omitted?: number;
      complete: boolean;
      /** Requested final names that aren't files with contents in this folder, on any page. */
      notReady?: string[];
    })
  | (KnownFolders & {
      kind: "metadata";
      root?: Entry;
      entry: Entry & { sizeBytes?: number; modifiedAt: string };
      /** The folder it is in, which tells two files of one name apart. A label, not a path. */
      folderName?: string;
    })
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
        /** A claimed download came from a folder that is never named. */
        sourceOutsideRoot?: true;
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
  recordBrowserInput?(originHash: string, atMs: number): void;
  /**
   * Opt-in task-local reuse for a previously completed, unpaginated, visible
   * desktop_list_folder result (root, exact direct child, or live folder handle).
   * Always returns a historical prior_listing without handles or fresh metadata,
   * or undefined on any unavailability, invalidation, or uncertainty.
   */
  reuseListing?(args: unknown, grant: DesktopFileGrant): HistoricalDesktopListing | undefined;
  /**
   * Explicitly invalidate reusable listings (e.g. post-save or binding-known mutation)
   * without disturbing live handles, cursors, attempts, or verified receipts.
   */
  invalidateListings?(): void;
  invoke(name: string, args: unknown, grant: DesktopFileGrant): Promise<DesktopFilesResult>;
  dispose(): void;
};

function refused(code: Code, reason = desktopFileRefusals[code]) {
  return { kind: "refused" as const, code, reason };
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
function sameFolderSnapshot(a: FileIdentity, b: FileIdentity) {
  return (
    sameObject(a, b) &&
    a.type === "folder" &&
    a.name === b.name &&
    a.modified === b.modified &&
    a.changed === b.changed &&
    a.size === b.size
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

// Host-only evidence for a correction after a completed operation. These
// fingerprints cannot locate or open anything. Never retain a path or handle.
type FileReceipt = {
  operation: "move" | "rename";
  root: string;
  folder: string;
  file: string;
};
export type FileOutcome = {
  /** Remains set until a dispatched kernel call has a conclusive readback. */
  unconfirmed?: boolean;
  verified?: FileReceipt[];
  correcting?: readonly FileReceipt[];
};

function fingerprint(entry: FileIdentity) {
  const { type, dev, ino, birth, name, changed, modified, size } = entry;
  const hash = createHash("sha256").update(`${type}:${dev}:${ino}:${birth}:${name}`);
  // Sibling changes update the directory's timestamps, but a modified
  // document is no longer the same checked version.
  if (type === "file") hash.update(`\0${changed}:${modified}:${size}`);
  return hash.digest("hex");
}

/** A file time on this Mac's own clock, to the second, so nobody has to convert an epoch. */
function localTime(nanoseconds: bigint) {
  const date = new Date(Number(nanoseconds / 1_000_000n));
  const offset = -date.getTimezoneOffset();
  const clock = new Date(date.getTime() + offset * 60_000).toISOString().slice(0, 19);
  const zone = new Date(Math.abs(offset) * 60_000).toISOString().slice(11, 16);
  return `${clock}${offset < 0 ? "-" : "+"}${zone}`;
}

/** One host-selected, physical Finder directory per live run on the computer. */
export function createDesktopFiles(
  root: string,
  expected?: { dev: string; ino: string; birth?: string },
  outcome: FileOutcome = {},
  downloads?: DownloadAccess,
  openRoot: (path: string) => DesktopRoot | undefined = openDesktopRoot,
): DesktopFiles | undefined {
  let directory: DesktopRoot | undefined;
  try {
    directory = openRoot(root);
    const pinned = directory?.pinned();
    if (
      directory &&
      pinned?.type === "folder" &&
      (!outcome.correcting ||
        (outcome.correcting.length > 0 &&
          outcome.correcting.every((r) => r.root === fingerprint(pinned)))) &&
      (!expected ||
        (String(pinned.dev) === expected.dev &&
          String(pinned.ino) === expected.ino &&
          (expected.birth === undefined || String(pinned.birth) === expected.birth)))
    )
      return service(
        directory,
        pinned,
        outcome,
        outcome.correcting ? undefined : downloads,
        openRoot,
      );
  } catch {
    // Unsupported host, inaccessible folder or missing native primitive. No path diagnostics.
  }
  directory?.close();
}

type CachedListing = {
  readonly folderIdentity: FileIdentity;
  readonly entries: readonly { readonly relative: string; readonly identity: FileIdentity }[];
  readonly listing: HistoricalDesktopListing;
};

function service(
  directory: DesktopRoot,
  pinned: FileIdentity,
  outcome: FileOutcome,
  downloads: DownloadAccess | undefined,
  openRoot: (path: string) => DesktopRoot | undefined,
): DesktopFiles {
  const ended = new AbortController();
  const handles = new Map<string, Target>();
  const byIdentity = new Map<string, Target>();
  const focusedFolders = new Set<string>();
  const cursors = new Map<string, Cursor>();
  const attempts = new Set<string>();
  const cachedListings = new Map<Target, CachedListing>();
  const cachedChildren = new Map<string, Target>();
  let lastCheckedFile: Target | undefined;
  // Never register this parent in handles. Only a source file can leave this anchor.
  let outside: { parent: Target; directory: DesktopRoot } | undefined;
  let writesInFlight = 0;
  let written = Promise.resolve();
  let idle = written;

  function setCachedListing(folder: Target, entry: CachedListing) {
    cachedListings.set(folder, entry);
    if (folder.parent === root) cachedChildren.set(folder.identity.name, folder);
  }

  function deleteCachedListing(folder: Target | undefined) {
    if (!folder) return;
    cachedListings.delete(folder);
    if (folder.parent === root && cachedChildren.get(folder.identity.name) === folder) {
      cachedChildren.delete(folder.identity.name);
    }
  }

  function clearCachedListings() {
    cachedListings.clear();
    cachedChildren.clear();
  }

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
    deleteCachedListing(target);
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
      deleteCachedListing(parent);
    }
    const entry: Entry = { handle: randomUUID(), name: identity.name, type: identity.type };
    if (outcome.correcting) {
      const digest = fingerprint(identity);
      if (identity.type === "folder") {
        if (outcome.correcting.some((r) => r.folder === digest)) entry.earlierDestination = true;
      } else if (parent) {
        const folder = fingerprint(parent.identity);
        if (outcome.correcting.some((r) => r.folder === folder && r.file === digest))
          entry.earlierChange = true;
      }
    }
    Object.freeze(entry);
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
  function anchor(target: Target) {
    return outside && (target === outside.parent || target.parent === outside.parent)
      ? outside.directory
      : directory;
  }

  function refresh(target: Target): FileIdentity | undefined {
    if (target.parent && !refresh(target.parent)) return;
    const now = anchor(target).inspect(target.relative);
    if (now && now !== "absent" && matches(now, target.identity)) return now;
  }

  function protectedHandles() {
    const keep = new Set<string>([root.entry.handle]);
    for (const saved of cursors.values()) protectChain(saved.folder, keep);
    for (const focused of focusedFolders) {
      const target = handles.get(focused);
      if (target) protectChain(target, keep);
      else focusedFolders.delete(focused);
    }
    if (lastCheckedFile && handles.get(lastCheckedFile.entry.handle) === lastCheckedFile) {
      protectChain(lastCheckedFile, keep);
    }
    return keep;
  }

  async function discover(
    folder: Target,
    query: string | undefined,
    afterName: string | undefined,
    priorOmitted: number,
    dispatchable: () => boolean,
    live: () => boolean,
    finish?: readonly string[],
  ): Promise<DesktopFilesResult> {
    const startIdentity = folder.identity.type === "folder" ? refresh(folder) : undefined;
    if (!startIdentity) {
      deleteCachedListing(folder);
      return refused("StaleEntry");
    }
    const found: FileIdentity[] = [];
    let floor = afterName;
    let totalScanned = 0;
    let inspected = 0;
    let pageOmitted = 0;
    let sawHiddenNonDot = false;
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
          if (!refresh(folder)) {
            deleteCachedListing(folder);
            return refused("StaleEntry");
          }
        }
        if (name.startsWith(".") || (query && !fold(name).includes(query))) continue;
        if (floor !== undefined && name <= floor) continue;
        if (insertWindow(window, name, WINDOW_SIZE)) hasBeyondWindow = true;
      }
      if (!dispatchable()) return live() ? refused("SpeechChanged") : cancelled();
      if (!refresh(folder)) {
        deleteCachedListing(folder);
        return refused("StaleEntry");
      }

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
          if (!refresh(folder)) {
            deleteCachedListing(folder);
            return refused("StaleEntry");
          }
        }
        const item = directory.inspectEntry(child(folder, name));
        if (item === "absent" || item === "hidden") {
          if (item === "hidden") sawHiddenNonDot = true;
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
    // A requested file can be on a later page. The refresh below confirms the folder for this too.
    const notReady = finish?.filter((name) => {
      const item = directory.inspectEntry(child(folder, name));
      return !(
        typeof item === "object" &&
        item.type === "file" &&
        item.dev === pinned.dev &&
        item.name === name &&
        // A browser can create the name before it has written anything.
        item.size > 0n
      );
    });
    const endIdentity = refresh(folder);
    if (!endIdentity) {
      deleteCachedListing(folder);
      return refused("StaleEntry");
    }
    const keep = protectedHandles();
    protectChain(folder, keep);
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

    const previous = await knownFolders(folder, issuedTargets, dispatchable, live);
    if ("kind" in previous) return previous;
    if (!dispatchable()) return live() ? refused("SpeechChanged") : cancelled();

    let knownSource: KnownSource | undefined;
    if (lastCheckedFile) {
      const candidate = lastCheckedFile;
      if (
        candidate.parent &&
        handles.get(candidate.entry.handle) === candidate &&
        refresh(candidate)
      ) {
        if (!issuedTargets.includes(candidate)) {
          knownSource =
            candidate.parent === outside?.parent
              ? { ...candidate.entry, download: true }
              : { ...candidate.entry, parent: candidate.parent.entry.handle };
        }
      } else {
        lastCheckedFile = undefined;
      }
    }

    if (query === undefined && afterName === undefined && priorOmitted === 0) {
      if (
        complete &&
        !sawHiddenNonDot &&
        !outcome.correcting &&
        sameFolderSnapshot(startIdentity, endIdentity)
      ) {
        const listing: HistoricalDesktopListing = Object.freeze({
          kind: "prior_listing",
          historical: true,
          folderName: folder.entry.name,
          isRoot: folder === root,
          entries: Object.freeze(
            issuedTargets.map(({ identity: { name, type } }) => Object.freeze({ name, type })),
          ),
        });
        const snapshotEntries = Object.freeze(
          issuedTargets.map((target) =>
            Object.freeze({ relative: target.relative, identity: target.identity }),
          ),
        );
        setCachedListing(folder, {
          folderIdentity: endIdentity,
          entries: snapshotEntries,
          listing,
        });
      } else {
        deleteCachedListing(folder);
      }
    } else {
      const existing = cachedListings.get(folder);
      if (existing && !sameFolderSnapshot(existing.folderIdentity, endIdentity)) {
        deleteCachedListing(folder);
      }
    }

    return {
      kind: "entries",
      ...previous,
      ...(knownSource && { knownSource }),
      root: root.entry,
      folder: folder.entry.handle,
      folderName: folder.entry.name,
      entries,
      truncated,
      ...(nextCursor && { cursor: nextCursor }),
      ...(totalOmitted > 0 && { omitted: totalOmitted }),
      complete,
      ...(notReady && { notReady }),
    };
  }

  async function knownFolders(
    folder: Target,
    issuedTargets: Target[],
    dispatchable: () => boolean,
    live: () => boolean,
  ): Promise<KnownFolders | ReturnType<typeof cancelled> | ReturnType<typeof refused>> {
    // Reissue up to one page of freshly revalidated prior folder references, ordered by utility:
    // direct ancestors, explicitly used/searched folders (MRU), then remaining live folders (MRU).
    const currentHandles = new Set(issuedTargets.map((t) => t.entry.handle));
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

    return {
      ...(known.length > 0 && { knownFolders: known }),
      ...(knownFoldersOmitted > 0 && { knownFoldersOmitted }),
    };
  }

  function downloadParent(proof: RevealedFile) {
    if (!outside) {
      const source = openRoot(proof.path);
      if (!source) return;
      try {
        const identity = source.pinned();
        if (
          !identity ||
          identity.type !== "folder" ||
          identity.dev !== pinned.dev ||
          sameObject(identity, pinned) ||
          String(identity.dev) !== proof.dev ||
          String(identity.ino) !== proof.ino
        )
          return;
        const entry: Entry = { type: "folder", name: identity.name, handle: randomUUID() };
        outside = { parent: { entry, relative: "", identity }, directory: source };
      } finally {
        if (!outside) source.close();
      }
    }
    const identity = refresh(outside.parent);
    if (identity && String(identity.dev) === proof.dev && String(identity.ino) === proof.ino)
      return outside;
  }

  async function claim(
    observation: string,
    grant: Grant,
    dispatchable: () => boolean,
    live: () => boolean,
  ): Promise<DesktopFilesResult> {
    const unavailable = () => refused("DownloadUnavailable");
    const selected = grant.selection?.(observation);
    if (!downloads || !selected || !downloads.origins.size || !refresh(root)) return unavailable();
    const unchanged = () => {
      const current = grant.selection?.(observation);
      return current?.windowId === selected.windowId && current.name === selected.name;
    };
    const { windowId, name } = selected;
    const proof = await downloads.read(windowId, grant.signal);
    if (!dispatchable()) return live() ? refused("SpeechChanged") : cancelled();
    if (
      !proof ||
      !unchanged() ||
      !visibleName(proof.name) ||
      proof.name.normalize("NFC") !== name.normalize("NFC") ||
      !/\.(?:png|jpe?g|webp|gif|pdf|excalidraw|json|txt|csv|md|docx|xlsx|pptx|odt|ods|odp)$/iu.test(
        name,
      )
    )
      return unavailable();
    const start = downloads.origins.get(proof.originHash);
    if (
      start === undefined ||
      proof.quarantinedAt < Math.floor(start / 1000) ||
      proof.quarantinedAt > Math.floor(Date.now() / 1000)
    )
      return unavailable();
    const from = downloadParent(proof);
    const file = from?.directory.inspect(proof.name);
    if (
      !from ||
      !file ||
      file === "absent" ||
      file.type !== "file" ||
      file.size === 0n ||
      file.name.normalize("NFC") !== proof.name.normalize("NFC") ||
      String(file.dev) !== proof.fileDev ||
      String(file.ino) !== proof.fileIno ||
      file.birth < BigInt(start) * 1_000_000n ||
      file.birth / 1_000_000n > BigInt(Date.now())
    )
      return unavailable();

    // A file can appear before Safari finishes writing. Require a second
    // independent selection and unchanged inode, size and timestamps.
    await setTimeout(100, undefined, { signal: grant.signal });
    if (!dispatchable()) return live() ? refused("SpeechChanged") : cancelled();
    if (!unchanged()) return unavailable();
    const folders = await knownFolders(root, [], dispatchable, live);
    if ("kind" in folders) return folders;
    if (!dispatchable()) return live() ? refused("SpeechChanged") : cancelled();
    const again = await downloads.read(windowId, grant.signal);
    if (!dispatchable()) return live() ? refused("SpeechChanged") : cancelled();
    if (
      !again ||
      !unchanged() ||
      !refresh(root) ||
      again.path !== proof.path ||
      again.name !== proof.name ||
      again.dev !== proof.dev ||
      again.ino !== proof.ino ||
      again.fileDev !== proof.fileDev ||
      again.fileIno !== proof.fileIno ||
      again.quarantinedAt !== proof.quarantinedAt ||
      again.originHash !== proof.originHash ||
      !refresh(from.parent)
    )
      return unavailable();
    const after = from.directory.inspect(file.name);
    if (!after || after === "absent" || !matches(file, after)) return unavailable();
    const keep = new Set([root.entry.handle]);
    for (const folder of folders.knownFolders ?? []) {
      const target = handles.get(folder.handle);
      if (target) protectChain(target, keep);
    }
    if (!lookup(file, from.parent) && !evict(1, keep)) return refused("FileLimit");
    const target = issue(file, from.parent);
    lastCheckedFile = target;
    return {
      kind: "metadata",
      entry: {
        ...target.entry,
        modifiedAt: localTime(file.modified),
        sizeBytes: Number(file.size),
      },
      root: root.entry,
      ...folders,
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
    // The usual pre-rename refresh below checks this immutable identity
    // again. A new copy in the original folder is not eligible.
    if (outcome.correcting && !source.entry.earlierChange) return refused("StaleEntry");
    const target = call.args.folder === undefined ? source.parent : handles.get(call.args.folder);
    if (!target || target.identity.type !== "folder") return refused("StaleEntry");
    const name = call.name === "desktop_rename_file" ? call.args.new_name : source.identity.name;
    if (
      source.parent === outside?.parent &&
      (!call.args.folder ||
        extname(name).toLowerCase() !== extname(source.identity.name).toLowerCase())
    )
      return refused("InvalidArguments");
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
    deleteCachedListing(source.parent);
    deleteCachedListing(target);
    let completed = false;
    try {
      outcome.unconfirmed = true;
      const error = directory.rename(source.relative, destination, anchor(source));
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
        clearCachedListings();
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
          anchor(source).inspect(source.relative) === "absent" &&
          refresh(source.parent) &&
          refresh(target) &&
          live()
        ) {
          touchChain(target);
          focusFolder(target);
          outcome.unconfirmed = false;
          (outcome.verified ??= []).push({
            operation: call.name === "desktop_move_file" ? "move" : "rename",
            root: fingerprint(pinned),
            folder: fingerprint(target.identity),
            file: fingerprint(after),
          });
          return {
            kind: "action",
            action: call.name,
            completed: true,
            effect: "verified",
            proof: {
              kind: call.name === "desktop_move_file" ? "file_moved" : "file_renamed",
              folder: target.entry.handle,
              folderName: target.entry.name,
              ...(source.parent === outside?.parent
                ? { sourceOutsideRoot: true as const }
                : call.args.folder !== undefined && { sourceFolderName: source.parent.entry.name }),
              name: after.name,
              sourceAbsent: true,
            },
          };
        }
      }
    } catch {
      // Once dispatched, an exception cannot establish that nothing changed.
    }
    clearCachedListings();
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
      if (call.name === "desktop_claim_revealed_file")
        return await claim(call.args.observation, grant, dispatchable, live);
      if (call.name === "desktop_entry_metadata") {
        const target = handles.get(call.args.entry);
        const info = target && refresh(target);
        if (!target || !info) {
          if (target?.identity.type === "folder") deleteCachedListing(target);
          return refused("StaleEntry");
        }
        touchChain(target);
        if (target.identity.type === "file") lastCheckedFile = target;
        else focusFolder(target);
        return {
          kind: "metadata",
          entry: {
            ...target.entry,
            modifiedAt: localTime(info.modified),
            ...(info.type === "file" && { sizeBytes: Number(info.size) }),
          },
          // Nothing outside the chosen folder is named.
          ...(target.parent &&
            target.parent !== outside?.parent && { folderName: target.parent.entry.name }),
        };
      }
      const query = "name" in call.args ? fold(call.args.name) : undefined;
      if (call.name === "desktop_list_folder" && call.args.child !== undefined) {
        // Resolve just this component through the pinned directory, with
        // the same visibility, device and exact-name checks as a listing.
        if (!refresh(root)) {
          clearCachedListings();
          return refused("StaleEntry");
        }
        const item = directory.inspectEntry(call.args.child);
        if (
          typeof item !== "object" ||
          item.type !== "folder" ||
          item.dev !== pinned.dev ||
          item.name !== call.args.child
        ) {
          deleteCachedListing(cachedChildren.get(call.args.child));
          // Callers often name the original folder itself. With no visible
          // subfolder of that name, they can only mean the root. A hidden
          // one looks the same as none, so its existence never leaks.
          if (
            (item === "absent" || item === "hidden") &&
            call.args.child === pinned.name &&
            refresh(root)
          )
            return await discover(
              root,
              undefined,
              undefined,
              0,
              dispatchable,
              live,
              call.args.finish_with,
            );
          return refused("StaleEntry");
        }
        if (!lookup(item, root) && !evict(1, protectedHandles())) return refused("FileLimit");
        return await discover(
          issue(item, root),
          undefined,
          undefined,
          0,
          dispatchable,
          live,
          call.args.finish_with,
        );
      }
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
        call.name === "desktop_list_folder" ? call.args.finish_with : undefined,
      );
    } catch {
      return live() ? refused("FileUnavailable") : cancelled();
    }
  }

  function reuseListing(args: unknown, grant: Grant): HistoricalDesktopListing | undefined {
    if (ended.signal.aborted || outcome.unconfirmed || outcome.correcting || writesInFlight > 0) {
      return;
    }
    if (!grant?.toolCallId || !grant.signal || !grant.input) return;
    let epoch: number;
    try {
      if (grant.signal.aborted || grant.isCurrent() !== true) return;
      if (grant.input.dispatchable() !== true) return;
      epoch = grant.input.speechEpoch();
      if (!Number.isSafeInteger(epoch)) return;
    } catch {
      return;
    }

    const call = parseDesktopFileCall("desktop_list_folder", args);
    if (call?.name !== "desktop_list_folder" || call.args.cursor !== undefined) return;
    // A final check must reach the disk. Earlier evidence cannot end the task.
    if (call.args.finish_with) return;

    let folder: Target | undefined;
    if (call.args.child !== undefined) {
      const candidate = cachedChildren.get(call.args.child);
      if (candidate && candidate.parent === root && candidate.identity.name === call.args.child) {
        folder = candidate;
      }
    } else if (call.args.folder === undefined || call.args.folder === "root") {
      folder = root;
    } else {
      folder = handles.get(call.args.folder);
    }
    if (!folder || folder.identity.type !== "folder") return;
    const cached = cachedListings.get(folder);
    if (!cached) return;

    const chain: Target[] = [];
    for (let current: Target | undefined = folder; current; current = current.parent) {
      if (handles.get(current.entry.handle) !== current || current.identity.type !== "folder") {
        deleteCachedListing(folder);
        return;
      }
      chain.push(current);
    }
    if (chain[chain.length - 1] !== root) {
      deleteCachedListing(folder);
      return;
    }

    try {
      const rootNow = directory.inspect("");
      if (!rootNow || rootNow === "absent" || !matches(rootNow, root.identity)) {
        clearCachedListings();
        return;
      }
      const cachedRoot = cachedListings.get(root);
      if (cachedRoot && !sameFolderSnapshot(rootNow, cachedRoot.folderIdentity)) {
        deleteCachedListing(root);
      }
      if (folder === root) {
        if (!sameFolderSnapshot(rootNow, cached.folderIdentity)) {
          deleteCachedListing(root);
          return;
        }
      } else {
        for (let i = chain.length - 2; i >= 1; i--) {
          const ancestor = chain[i]!;
          const ancestorNow = directory.inspect(ancestor.relative);
          if (
            !ancestorNow ||
            ancestorNow === "absent" ||
            !matches(ancestorNow, ancestor.identity)
          ) {
            deleteCachedListing(folder);
            deleteCachedListing(ancestor);
            return;
          }
          const cachedAncestor = cachedListings.get(ancestor);
          if (cachedAncestor && !sameFolderSnapshot(ancestorNow, cachedAncestor.folderIdentity)) {
            deleteCachedListing(ancestor);
          }
        }
        const folderNow = directory.inspect(folder.relative);
        if (
          !folderNow ||
          folderNow === "absent" ||
          !sameFolderSnapshot(folderNow, cached.folderIdentity)
        ) {
          deleteCachedListing(folder);
          return;
        }
      }

      // Check each previously visible entry so visibility, support, identity, and file
      // metadata changes invalidate reuse even when the parent directory mtime stays put.
      for (const entry of cached.entries) {
        const entryNow = directory.inspectEntry(entry.relative);
        if (
          typeof entryNow !== "object" ||
          entryNow.dev !== pinned.dev ||
          !matches(entryNow, entry.identity)
        ) {
          deleteCachedListing(folder);
          return;
        }
      }
    } catch {
      deleteCachedListing(folder);
      return;
    }

    try {
      if (
        ended.signal.aborted ||
        grant.signal.aborted ||
        grant.isCurrent() !== true ||
        grant.input.dispatchable() !== true ||
        grant.input.speechEpoch() !== epoch
      ) {
        return;
      }
    } catch {
      return;
    }
    return cached.listing;
  }

  return {
    tools: downloads
      ? desktopFileTools
      : desktopFileTools.filter((t) => t.name !== "desktop_claim_revealed_file"),
    recordBrowserInput(originHash, atMs) {
      if (
        downloads &&
        !ended.signal.aborted &&
        Number.isSafeInteger(atMs) &&
        atMs > 0 &&
        /^[0-9a-f]{64}$/u.test(originHash) &&
        !downloads.origins.has(originHash)
      ) {
        downloads.origins.set(originHash, atMs);
        clearCachedListings();
      }
    },
    sourceKey(handle) {
      // Match the native readback's sameObject test across a metadata refresh.
      // A replacement in the same path must not settle the earlier refusal.
      const id = handles.get(handle)?.identity;
      return id?.type === "file" ? `${id.dev}:${id.ino}:${id.birth}` : undefined;
    },
    reuseListing,
    invalidateListings: clearCachedListings,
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
      if (!read) writesInFlight++;
      const result = (read ? written : idle).then(() => perform(call, invocation, epoch));
      const done = result.then(
        () => {
          if (!read) writesInFlight--;
        },
        () => {
          if (!read) writesInFlight--;
        },
      );
      if (read) idle = Promise.all([idle, done]).then(() => {});
      else written = idle = done;
      return result;
    },
    dispose() {
      if (ended.signal.aborted) return;
      ended.abort();
      lastCheckedFile = undefined;
      focusedFolders.clear();
      clearCachedListings();
      handles.clear();
      byIdentity.clear();
      cursors.clear();
      attempts.clear();
      outside?.directory.close();
      outside = undefined;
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
