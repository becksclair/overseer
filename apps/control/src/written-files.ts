import { type FSWatcher, lstatSync, watch } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, relative } from "node:path";

/** A file on the Mac's disk that something wrote during this request. It does not say who did. */
export type WrittenFile = {
  name: string;
  /** From the home folder, such as "Desktop/Invoices", or from the disk it is on. */
  folder: string;
  bytes: number;
  /** Inputs sent since it was last written. 0 means at or after the latest one. */
  inputsSince: number;
  /** A download the browser has not finished. */
  unfinished?: true;
};
export type WrittenFiles = {
  /** Call it just before an input is sent. */
  input(): void;
  /** Newest first. `more` counts the ones left out, and undefined says the disk was not watched. */
  list(): { files: WrittenFile[]; more: number } | undefined;
  /** Waits for a write at or after the latest input, for as long as `ms`. */
  settle(ms: number, signal: AbortSignal): Promise<void>;
  dispose(): void;
};

/** Where people keep documents. Library and code folders change all the time without a save. */
const FOLDERS = ["Desktop", "Documents", "Downloads", "Movies", "Music", "Pictures", "Public"];
const ICLOUD = "Library/Mobile Documents/com~apple~CloudDocs";
const LISTED = 12;
const partial = /\.(?:download|crdownload|part)$/iu;

/**
 * Notes which files are written in the owner's folders from now on. It is told by the file system,
 * so it lists no folder and opens no file. It reads names, sizes and dates only.
 *
 * It watches the home folder as a whole. macOS asks the owner before an app may open a folder such
 * as Desktop, or another disk, and the whole daemon would wait for the answer. Watching from above
 * needs no permission.
 */
export function watchWrittenFiles(home = homedir(), volumes = "/Volumes"): WrittenFiles {
  const watchers: FSWatcher[] = [];
  /** By path, the number of inputs sent before its last event. */
  const seen = new Map<string, number>();
  const inputs: number[] = [];
  // Some disks keep whole seconds only.
  const started = Math.floor(Date.now() / 1000) * 1000;
  let woken: (() => void) | undefined;

  function follow(root: string, wanted: (file: string) => boolean) {
    try {
      const watcher = watch(root, { recursive: true, persistent: false }, (_, file) => {
        if (!file || !wanted(file)) return;
        const parts = file.split("/");
        // The parts of an unfinished download are of no interest, only that it is unfinished.
        const open = parts.findIndex((part) => partial.test(part));
        const kept = open < 0 ? parts : parts.slice(0, open + 1);
        // Hidden files are an app's own, including the one a save is prepared in.
        if (kept.some((part) => part.startsWith("."))) return;
        const path = join(root, ...kept);
        seen.delete(path);
        seen.set(path, inputs.length);
        woken?.();
      });
      watcher.on("error", () => watcher.close());
      watchers.push(watcher);
    } catch {
      // There is no such folder.
    }
  }

  const folders = [...FOLDERS, ICLOUD].map((folder) => `${folder}/`);
  follow(home, (file) => folders.some((folder) => file.startsWith(folder)));
  follow(volumes, () => true);

  function read(path: string, at: number): WrittenFile | undefined {
    try {
      const item = lstatSync(path);
      const unfinished = partial.test(path);
      // Opening a file also reports a change to it. Only new contents or a new file count.
      const written = item.mtimeMs >= started || item.birthtimeMs >= started;
      if (!written || (!item.isFile() && !unfinished)) return;
      const cloud = join(home, ICLOUD);
      const [base, prefix] = path.startsWith(`${cloud}/`)
        ? [cloud, "iCloud Drive"]
        : [path.startsWith(`${home}/`) ? home : volumes, ""];
      return {
        name: basename(path),
        folder: join(prefix, relative(base, dirname(path))),
        bytes: unfinished && !item.isFile() ? 0 : item.size,
        // Events close together can arrive as one, so the file's own date counts as well.
        inputsSince: Math.min(
          inputs.length - at,
          inputs.filter((sent) => sent > item.mtimeMs).length,
        ),
        ...(unfinished && { unfinished }),
      };
    } catch {
      // Moved or removed since, as a save's own temporary file always is.
      return;
    }
  }

  function fresh() {
    return [...seen].some(([path, at]) => read(path, at)?.inputsSince === 0);
  }

  return {
    input: () => void inputs.push(Date.now()),
    list() {
      if (!watchers.length) return;
      const files = [...seen].toReversed().flatMap(([path, at]) => read(path, at) ?? []);
      return { files: files.slice(0, LISTED), more: Math.max(0, files.length - LISTED) };
    },
    async settle(ms, signal) {
      const until = performance.now() + ms;
      while (!signal.aborted && watchers.length && !fresh()) {
        const left = until - performance.now();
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
      for (const watcher of watchers.splice(0)) watcher.close();
      seen.clear();
      woken?.();
    },
  };
}
