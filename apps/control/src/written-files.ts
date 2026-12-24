import { type FSWatcher, lstatSync, watch } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, relative } from "node:path";

/** A file on the Mac's disk that something wrote during this request. It does not say who did. */
export type WrittenFile = {
  name: string;
  /** From the home folder, such as "Desktop/Invoices", or from the disk it is on. */
  folder: string;
  /** Not for a document that is a folder inside, whose size says nothing. */
  bytes?: number;
  /** Inputs sent since it was last written. 0 means at or after the latest one. */
  inputsSince: number;
  /** A download the browser has not finished, or a file still being written. */
  unfinished?: true;
  /** For an unfinished file, how long ago anything last arrived in it. */
  quietSeconds?: number;
};
export type WrittenFiles = {
  /** Call it just before an input is sent. */
  input(): void;
  /** Newest first. `more` counts the ones left out. Undefined says the disk was not watched. */
  list(): { files: WrittenFile[]; more: number } | undefined;
  /** Waits for a file to be complete at or after the latest input, for as long as `ms`. */
  settle(ms: number, signal: AbortSignal): Promise<void>;
  dispose(): void;
};

/**
 * Where people keep documents: these folders, the home folder itself, and iCloud Drive with the
 * folder each app has there. The rest of Library and code folders change all the time without a
 * save.
 */
const documents =
  /^(?:(?:Desktop|Documents|Downloads|Movies|Music|Pictures|Public|Library\/Mobile Documents\/(?:com~apple~CloudDocs|[^/]+\/Documents))\/|[^/]+$)/u;
type Seen = {
  /** The number of inputs sent before its first event, and before its last. */
  first: number;
  last: number;
  /** When something inside it was last written, for a document that is a folder. */
  inside: number;
};
const LISTED = 12;
/** A file written this recently may not be complete. */
const QUIET_MS = 100;
/** File dates can run a little behind the clock that inputs are timed with. */
const CLOCK_MS = 10;
const partial = /\.(?:download|crdownload|part)$/iu;
/** Documents that are folders inside. The owner sees one file. */
const bundle =
  /\.(?:rtfd|pages|numbers|key|band|logicx|imovielibrary|fcpbundle|graffle|xcodeproj)$/iu;
/** Photos, Music and TV write to their own libraries all day. Nobody saves a file there. */
const library = /\.(?:photos|photobooth|music|tv)library$/iu;

/**
 * Notes which files are written in the owner's folders from now on. It is told by the file system,
 * so it lists no folder and opens no file. It reads names, sizes and dates only.
 *
 * It watches the home folder as a whole. macOS asks the owner before an app may open a folder such
 * as Desktop, or another disk, and the whole daemon would wait for the answer. Watching from above
 * needs no permission.
 */
export function watchWrittenFiles(home = homedir(), volumes = "/Volumes"): WrittenFiles {
  const watchers = new Set<FSWatcher>();
  /** By path, with the newest events last. */
  const seen = new Map<string, Seen>();
  const inputs: number[] = [];
  // Some disks keep whole seconds only.
  const started = Math.floor(Date.now() / 1000) * 1000;
  let woken: (() => void) | undefined;

  function follow(root: string, wanted: (file: string) => boolean) {
    try {
      const watcher = watch(root, { recursive: true, persistent: false }, (_, file) => {
        if (!file || !wanted(file)) return;
        const parts = file.split("/");
        // What is inside a document or an unfinished download is of no interest.
        const whole = parts.findIndex((part) => partial.test(part) || bundle.test(part));
        const kept = whole < 0 ? parts : parts.slice(0, whole + 1);
        // Hidden files are an app's own, including the one a save is prepared in.
        if (kept.some((part) => part.startsWith(".") || library.test(part))) return;
        const path = join(root, ...kept);
        const before = seen.get(path);
        const inside = kept.length < parts.length ? writtenAt(join(root, file)) : 0;
        seen.delete(path);
        seen.set(path, {
          first: before?.first ?? inputs.length,
          last: inputs.length,
          inside: Math.max(before?.inside ?? 0, inside),
        });
        woken?.();
      });
      watchers.add(watcher);
      watcher.on("error", () => {
        watcher.close();
        watchers.delete(watcher);
      });
      return watcher;
    } catch {
      // There is no such folder.
    }
  }

  const main = follow(home, (file) => documents.test(file));
  follow(volumes, () => true);
  // Without the home folder, a short list would look like a save that failed.
  const watching = () => !!main && watchers.has(main);

  /** The folder as Finder names it. */
  function place(path: string) {
    if (!path.startsWith(`${home}/`)) return relative(volumes, dirname(path));
    return (
      relative(home, dirname(path))
        .replace(/^Library\/Mobile Documents\/com~apple~CloudDocs/u, "iCloud Drive")
        .replace(
          /^Library\/Mobile Documents\/(?:[^/]*~)?([^/~]+)\/Documents/u,
          "iCloud Drive/$1",
        ) || "home folder"
    );
  }

  function inputsSince(written: number, { first, last }: Seen) {
    const sent = inputs.filter((input) => input > written + CLOCK_MS).length;
    // An event can come late, or only for a new tag or permission, so a precise date decides. Two
    // things it cannot tell: a disk with whole seconds has no order within one, and a file that
    // was complete before a save moved it into place is as new as its first event here.
    return Math.min(sent, inputs.length - (written % 1000 ? first : last));
  }

  function read(path: string, events: Seen): WrittenFile | undefined {
    try {
      const item = lstatSync(path);
      const open = partial.test(path);
      const written = Math.max(item.mtimeMs, item.birthtimeMs, events.inside);
      // Opening a file also reports a change to it. Only new contents or a new file count.
      if (written < started || (!item.isFile() && !open && !bundle.test(path))) return;
      const unfinished = open || Date.now() - Math.max(item.mtimeMs, events.inside) < QUIET_MS;
      return {
        name: basename(path),
        folder: place(path),
        ...(item.isFile() && { bytes: item.size }),
        inputsSince: inputsSince(written, events),
        ...(unfinished && {
          unfinished,
          quietSeconds: Math.max(0, Math.floor((Date.now() - written) / 1000)),
        }),
      };
    } catch {
      // Moved or removed since, as a save's own temporary file always is.
      return;
    }
  }

  /** How soon a file written at or after the latest input can be complete, if there is one. */
  function completeIn() {
    let soonest: number | undefined;
    for (const [path, events] of seen) {
      const file = read(path, events);
      if (file?.inputsSince !== 0 || partial.test(path)) continue;
      if (!file.unfinished) return 0;
      soonest = QUIET_MS;
    }
    return soonest;
  }

  return {
    input: () => void inputs.push(Date.now()),
    list() {
      if (!watching()) return;
      const files = [...seen].toReversed().flatMap(([path, events]) => read(path, events) ?? []);
      return { files: files.slice(0, LISTED), more: Math.max(0, files.length - LISTED) };
    },
    async settle(ms, signal) {
      const until = performance.now() + ms;
      while (!signal.aborted && watching()) {
        const ready = completeIn();
        const left = Math.min(until - performance.now(), ready ?? ms);
        if (left <= 0) return;
        const { promise, resolve } = Promise.withResolvers<void>();
        const timer = setTimeout(resolve, left);
        signal.addEventListener("abort", () => resolve(), { once: true });
        woken = resolve;
        await promise;
        clearTimeout(timer);
      }
    },
    dispose() {
      for (const watcher of watchers) watcher.close();
      watchers.clear();
      seen.clear();
      woken?.();
    },
  };
}

/** When a file was last written, or 0 if it is not there any more. */
function writtenAt(path: string) {
  return lstatSync(path, { throwIfNoEntry: false })?.mtimeMs ?? 0;
}
