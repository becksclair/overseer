import { randomUUID } from "node:crypto";
import { setImmediate } from "node:timers/promises";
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

type Entry = { handle: string; name: string; type: "file" | "folder" };
type Target = { entry: Entry; identity: FileIdentity; relative: string; parent?: Target };
type Action = Extract<DesktopFileCall, { args: { source: string } }>;
type Grant = Required<Live> & { toolCallId: string };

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
  | { kind: "entries"; root: Entry; folder: string; entries: Entry[]; truncated: boolean }
  | { kind: "metadata"; entry: Entry & { sizeBytes?: number; modifiedMs: number } }
  | {
      kind: "action";
      action: Action["name"];
      completed: true;
      effect: "verified";
      proof: {
        kind: "file_moved" | "file_renamed";
        folder: string;
        name: string;
        sourceAbsent: true;
      };
    }
  | { kind: "action"; action: Action["name"]; completed: boolean; effect: "unknown"; proof?: never }
  | { kind: "refused"; code: Code; reason: string }
  | { kind: "cancelled"; dispatched: boolean };

export type DesktopFiles = {
  readonly tools: typeof desktopFileTools;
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

/** One host-selected, physical Finder directory per live Computer Use run. */
export function createDesktopFiles(
  root: string,
  expected?: { dev: string; ino: string },
): DesktopFiles | undefined {
  let directory: DesktopRoot | undefined;
  try {
    directory = openDesktopRoot(root);
    const pinned = directory?.pinned();
    if (
      directory &&
      pinned?.type === "folder" &&
      (!expected || (String(pinned.dev) === expected.dev && String(pinned.ino) === expected.ino))
    )
      return service(directory, pinned);
  } catch {
    // Unsupported host, inaccessible folder or missing native primitive. No path diagnostics.
  }
  directory?.close();
}

function service(directory: DesktopRoot, pinned: FileIdentity): DesktopFiles {
  const ended = new AbortController();
  const handles = new Map<string, Target>();
  const attempts = new Set<string>();
  let uncertain = false;
  let written = Promise.resolve();
  let idle = written;

  function issue(identity: FileIdentity, parent?: Target): Target {
    const entry = Object.freeze({ handle: randomUUID(), name: identity.name, type: identity.type });
    const target = {
      entry,
      identity,
      parent,
      relative: parent ? child(parent, identity.name) : "",
    };
    handles.set(entry.handle, target);
    return target;
  }
  const root = issue(pinned);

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
    live: () => boolean,
  ): Promise<DesktopFilesResult> {
    if (folder.identity.type !== "folder" || !refresh(folder)) return refused("StaleEntry");
    const found: FileIdentity[] = [];
    const wanted = query && fold(query);
    let scanned = 0;
    let truncated = false;
    for (const name of directory.names(folder.relative, folder.identity)) {
      if (++scanned > 256 || found.length >= 64) {
        truncated = true;
        break;
      }
      if (scanned % 16 === 0) {
        await setImmediate();
        if (!live()) return cancelled();
        if (!refresh(folder)) return refused("StaleEntry");
      }
      if (!visibleName(name) || (wanted && !fold(name).includes(wanted))) continue;
      const item = directory.inspect(child(folder, name));
      if (item && item !== "absent" && item.dev === pinned.dev && item.name === name)
        found.push(item);
    }
    if (!live()) return cancelled();
    if (!refresh(folder)) return refused("StaleEntry");
    if (handles.size + found.length > 1024) return refused("FileLimit");
    return {
      kind: "entries",
      root: root.entry,
      folder: folder.entry.handle,
      entries: found.map((item) => issue(item, folder).entry),
      truncated,
    };
  }

  async function change(
    call: Action,
    grant: Grant,
    dispatchable: () => boolean,
    live: () => boolean,
  ): Promise<DesktopFilesResult> {
    if (uncertain) return refused("UncertainChange");
    if (attempts.has(grant.toolCallId)) return refused("DuplicateAction");
    const source = handles.get(call.args.source);
    if (!source?.parent || source.identity.type !== "file") return refused("StaleEntry");
    const target =
      call.name === "desktop_move_file" ? handles.get(call.args.folder) : source.parent;
    if (!target || target.identity.type !== "folder") return refused("StaleEntry");
    const name = call.args.new_name ?? source.identity.name;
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
    attempts.add(grant.toolCallId);
    let completed = false;
    try {
      const error = directory.rename(source.relative, destination);
      if (error === 17) return refused("DestinationExists"); // EEXIST
      if (error === 18) return refused("FileUnavailable"); // EXDEV. No copy fallback.
      completed = error === 0;
      // Retire all aliases of the source handle, including parallel discovery results.
      for (const [id, seen] of handles) if (sameObject(seen.identity, before)) handles.delete(id);

      await setImmediate();
      if (completed && live() && refresh(source.parent) && refresh(target)) {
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
        )
          return {
            kind: "action",
            action: call.name,
            completed: true,
            effect: "verified",
            proof: {
              kind: call.name === "desktop_move_file" ? "file_moved" : "file_renamed",
              folder: target.entry.handle,
              name: after.name,
              sourceAbsent: true,
            },
          };
      }
    } catch {
      // Once dispatched, an exception cannot establish that nothing changed.
    }
    uncertain = true;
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
        return {
          kind: "metadata",
          entry: {
            ...target.entry,
            modifiedMs: Number(info.modified / 1_000_000n),
            ...(info.type === "file" && { sizeBytes: Number(info.size) }),
          },
        };
      }
      const folder = call.args.folder ? handles.get(call.args.folder) : root;
      if (!folder) return refused("StaleEntry");
      return await discover(folder, "name" in call.args ? call.args.name : undefined, dispatchable);
    } catch {
      return live() ? refused("FileUnavailable") : cancelled();
    }
  }

  return {
    tools: desktopFileTools,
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
      handles.clear();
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
