import { lstat, readdir } from "node:fs/promises";
import { userInfo } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";

export type KdeSessionEnvironment = {
  DISPLAY: string;
  WAYLAND_DISPLAY: string;
  XDG_RUNTIME_DIR: string;
  XAUTHORITY: string;
};

export type KdeSessionFacts = {
  id: string;
  uid: number;
  name: string;
  active: boolean;
  remote: boolean;
  type: string;
  className: string;
  state: string;
  desktop: string;
  display: string;
};

export type KdePathFacts = {
  kind: "directory" | "file" | "socket" | "other";
  uid: number;
  size: number;
};

export interface KdeSessionProbe {
  sessions(): Promise<KdeSessionFacts[]>;
  entries(path: string): Promise<string[]>;
  path(path: string): Promise<KdePathFacts | undefined>;
  authorityDisplays(path: string): Promise<string[]>;
}

export class KdeSessionEnvironmentError extends Error {
  constructor(readonly code: string) {
    super(`KDE session environment unavailable: ${code}`);
  }
}

function fail(code: string): never {
  throw new KdeSessionEnvironmentError(code);
}

function completeExplicit(environment: NodeJS.ProcessEnv): KdeSessionEnvironment | undefined {
  const values = {
    DISPLAY: environment.DISPLAY,
    WAYLAND_DISPLAY: environment.WAYLAND_DISPLAY,
    XDG_RUNTIME_DIR: environment.XDG_RUNTIME_DIR,
    XAUTHORITY: environment.XAUTHORITY,
  };
  return Object.values(values).every((value) => typeof value === "string" && value.length > 0)
    ? (values as KdeSessionEnvironment)
    : undefined;
}

function displayNumber(display: string): string | undefined {
  return display.match(/:([0-9]+)(?:\.[0-9]+)?$/)?.[1];
}

async function validateEnvironment(
  environment: KdeSessionEnvironment,
  uid: number,
  probe: KdeSessionProbe,
): Promise<KdeSessionEnvironment> {
  if (!environment.XDG_RUNTIME_DIR.startsWith("/") || environment.XAUTHORITY[0] !== "/")
    fail("invalid-path");
  if (!/^wayland-[0-9]+$/.test(environment.WAYLAND_DISPLAY)) fail("invalid-wayland-name");
  const number = displayNumber(environment.DISPLAY);
  if (number === undefined) fail("invalid-display");
  const runtime = await probe.path(environment.XDG_RUNTIME_DIR);
  const wayland = await probe.path(join(environment.XDG_RUNTIME_DIR, environment.WAYLAND_DISPLAY));
  const authority = await probe.path(environment.XAUTHORITY);
  const x11 = await probe.path(`/tmp/.X11-unix/X${number}`);
  if (runtime?.kind !== "directory" || runtime.uid !== uid) fail("invalid-runtime");
  if (wayland?.kind !== "socket" || wayland.uid !== uid) fail("invalid-wayland-socket");
  if (authority?.kind !== "file" || authority.uid !== uid || authority.size < 1)
    fail("invalid-authority");
  if (x11?.kind !== "socket" || x11.uid !== uid) fail("invalid-x11-socket");
  const authorityDisplayNumbers = new Set(
    (await probe.authorityDisplays(environment.XAUTHORITY))
      .map(displayNumber)
      .filter((value): value is string => value !== undefined),
  );
  if (!authorityDisplayNumbers.has(number)) fail("authority-display-mismatch");
  return environment;
}

export async function resolveKdeSessionEnvironment(options: {
  environment: NodeJS.ProcessEnv;
  uid: number;
  username: string;
  probe: KdeSessionProbe;
}): Promise<KdeSessionEnvironment> {
  const explicit = completeExplicit(options.environment);
  if (explicit) return validateEnvironment(explicit, options.uid, options.probe);
  if (!options.environment.SSH_CONNECTION && !options.environment.SSH_CLIENT)
    fail("explicit-environment-required");

  const sessions = (await options.probe.sessions()).filter(
    (session) =>
      session.uid === options.uid &&
      session.name === options.username &&
      session.active &&
      !session.remote &&
      session.type === "wayland" &&
      session.className === "user" &&
      session.state === "active" &&
      session.desktop === "KDE",
  );
  if (sessions.length === 0) fail("no-active-kde-session");
  if (sessions.length !== 1) fail("ambiguous-kde-session");

  const runtime = `/run/user/${options.uid}`;
  const runtimeFacts = await options.probe.path(runtime);
  if (runtimeFacts?.kind !== "directory" || runtimeFacts.uid !== options.uid)
    fail("invalid-runtime");
  const entries = await options.probe.entries(runtime);
  const waylandSockets: string[] = [];
  const authorities: string[] = [];
  for (const entry of entries) {
    if (/^wayland-[0-9]+$/.test(entry)) {
      const facts = await options.probe.path(join(runtime, entry));
      if (facts?.kind === "socket" && facts.uid === options.uid) waylandSockets.push(entry);
    }
    if (/^xauth_[A-Za-z0-9_-]+$/.test(entry)) {
      const facts = await options.probe.path(join(runtime, entry));
      if (facts?.kind === "file" && facts.uid === options.uid && facts.size > 0)
        authorities.push(join(runtime, entry));
    }
  }
  if (waylandSockets.length !== 1) fail("ambiguous-wayland-socket");
  if (authorities.length !== 1) fail("ambiguous-authority");

  const displayNumbers = new Set(
    (await options.probe.authorityDisplays(authorities[0]!))
      .map(displayNumber)
      .filter((value): value is string => value !== undefined),
  );
  if (displayNumbers.size !== 1) fail("ambiguous-display");
  const display = `:${[...displayNumbers][0]}`;
  const sessionDisplay = sessions[0]!.display;
  if (sessionDisplay && displayNumber(sessionDisplay) !== displayNumber(display))
    fail("session-display-mismatch");

  return validateEnvironment(
    {
      DISPLAY: display,
      WAYLAND_DISPLAY: waylandSockets[0]!,
      XDG_RUNTIME_DIR: runtime,
      XAUTHORITY: authorities[0]!,
    },
    options.uid,
    options.probe,
  );
}

function parseProperties(text: string): Record<string, string> {
  return Object.fromEntries(
    text
      .split("\n")
      .filter(Boolean)
      .map((line) => {
        const separator = line.indexOf("=");
        return [line.slice(0, separator), line.slice(separator + 1)];
      }),
  );
}

function runCommand(executable: string, args: string[]): string {
  const result = spawnSync(executable, args, {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
  });
  if (result.status !== 0) fail("session-query-failed");
  return result.stdout;
}

export function createLocalKdeSessionProbe(): KdeSessionProbe {
  return {
    async sessions() {
      const ids = runCommand("loginctl", ["list-sessions", "--no-legend", "--no-pager"])
        .split("\n")
        .filter(Boolean)
        .map((line) => line.trim().split(/\s+/)[0]!);
      return ids.map((id) => {
        const properties = parseProperties(
          runCommand("loginctl", [
            "show-session",
            id,
            "-p",
            "Id",
            "-p",
            "Name",
            "-p",
            "User",
            "-p",
            "Active",
            "-p",
            "Remote",
            "-p",
            "Type",
            "-p",
            "Class",
            "-p",
            "State",
            "-p",
            "Display",
            "-p",
            "Desktop",
          ]),
        );
        return {
          id: properties.Id ?? id,
          uid: Number(properties.User),
          name: properties.Name ?? "",
          active: properties.Active === "yes",
          remote: properties.Remote === "yes",
          type: properties.Type ?? "",
          className: properties.Class ?? "",
          state: properties.State ?? "",
          desktop: properties.Desktop ?? "",
          display: properties.Display ?? "",
        };
      });
    },
    entries: (path) => readdir(path),
    async path(path) {
      const facts = await lstat(path).catch(() => undefined);
      if (!facts) return undefined;
      return {
        kind: facts.isDirectory()
          ? "directory"
          : facts.isSocket()
            ? "socket"
            : facts.isFile()
              ? "file"
              : "other",
        uid: facts.uid,
        size: facts.size,
      };
    },
    async authorityDisplays(path) {
      return runCommand("xauth", ["-f", path, "list"])
        .split("\n")
        .filter(Boolean)
        .map((line) => line.trim().split(/\s+/)[0]!);
    },
  };
}

export async function resolveCurrentKdeSessionEnvironment(
  environment: NodeJS.ProcessEnv,
): Promise<KdeSessionEnvironment> {
  const user = userInfo();
  if (typeof process.getuid !== "function") fail("unsupported-platform");
  return resolveKdeSessionEnvironment({
    environment,
    uid: process.getuid(),
    username: user.username,
    probe: createLocalKdeSessionProbe(),
  });
}
