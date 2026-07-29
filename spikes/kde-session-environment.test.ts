import { describe, expect, test } from "bun:test";
import {
  resolveKdeSessionEnvironment,
  type KdePathFacts,
  type KdeSessionFacts,
  type KdeSessionProbe,
} from "./kde-session-environment";

const uid = 1000;
const username = "bex";
const runtime = "/run/user/1000";
const authority = `${runtime}/xauth_fixture`;

function activeSession(overrides: Partial<KdeSessionFacts> = {}): KdeSessionFacts {
  return {
    id: "3",
    uid,
    name: username,
    active: true,
    remote: false,
    type: "wayland",
    className: "user",
    state: "active",
    desktop: "KDE",
    display: "",
    ...overrides,
  };
}

function fixture(
  overrides: {
    sessions?: KdeSessionFacts[];
    entries?: string[];
    paths?: Record<string, KdePathFacts | undefined>;
    displays?: string[];
  } = {},
): KdeSessionProbe {
  const paths: Record<string, KdePathFacts | undefined> = {
    [runtime]: { kind: "directory", uid, size: 0 },
    [`${runtime}/wayland-0`]: { kind: "socket", uid, size: 0 },
    [authority]: { kind: "file", uid, size: 64 },
    ["/tmp/.X11-unix/X0"]: { kind: "socket", uid, size: 0 },
    ...overrides.paths,
  };
  return {
    sessions: async () => overrides.sessions ?? [activeSession()],
    entries: async () => overrides.entries ?? ["wayland-0", "wayland-0.lock", "xauth_fixture"],
    path: async (path) => paths[path],
    authorityDisplays: async () => overrides.displays ?? ["host/unix:0", "#ffff#:0"],
  };
}

describe("KDE session environment resolver", () => {
  test("validates a complete explicit environment without session discovery", async () => {
    let sessionQueries = 0;
    const probe = fixture();
    const wrapped: KdeSessionProbe = {
      ...probe,
      sessions: async () => {
        sessionQueries += 1;
        return [];
      },
    };
    const resolved = await resolveKdeSessionEnvironment({
      environment: {
        DISPLAY: ":0",
        WAYLAND_DISPLAY: "wayland-0",
        XDG_RUNTIME_DIR: runtime,
        XAUTHORITY: authority,
      },
      uid,
      username,
      probe: wrapped,
    });
    expect(resolved).toEqual({
      DISPLAY: ":0",
      WAYLAND_DISPLAY: "wayland-0",
      XDG_RUNTIME_DIR: runtime,
      XAUTHORITY: authority,
    });
    expect(sessionQueries).toBe(0);
  });

  test("rejects an explicit authority that does not authorize the selected display", async () => {
    await expect(
      resolveKdeSessionEnvironment({
        environment: {
          DISPLAY: ":0",
          WAYLAND_DISPLAY: "wayland-0",
          XDG_RUNTIME_DIR: runtime,
          XAUTHORITY: authority,
        },
        uid,
        username,
        probe: fixture({ displays: ["host/unix:1"] }),
      }),
    ).rejects.toMatchObject({ code: "authority-display-mismatch" });
  });

  test("discovers exactly one active local KDE Wayland session under SSH", async () => {
    await expect(
      resolveKdeSessionEnvironment({
        environment: { SSH_CONNECTION: "present" },
        uid,
        username,
        probe: fixture(),
      }),
    ).resolves.toEqual({
      DISPLAY: ":0",
      WAYLAND_DISPLAY: "wayland-0",
      XDG_RUNTIME_DIR: runtime,
      XAUTHORITY: authority,
    });
  });

  test("fails closed when no matching graphical session exists", async () => {
    await expect(
      resolveKdeSessionEnvironment({
        environment: { SSH_CLIENT: "present" },
        uid,
        username,
        probe: fixture({ sessions: [activeSession({ remote: true })] }),
      }),
    ).rejects.toMatchObject({ code: "no-active-kde-session" });
  });

  test("fails closed when more than one matching session exists", async () => {
    await expect(
      resolveKdeSessionEnvironment({
        environment: { SSH_CONNECTION: "present" },
        uid,
        username,
        probe: fixture({ sessions: [activeSession(), activeSession({ id: "4" })] }),
      }),
    ).rejects.toMatchObject({ code: "ambiguous-kde-session" });
  });

  test("fails closed on invalid or cross-user sockets and authority", async () => {
    for (const paths of [
      { [`${runtime}/wayland-0`]: { kind: "file", uid, size: 0 } as KdePathFacts },
      { [`${runtime}/wayland-0`]: { kind: "socket", uid: 2000, size: 0 } as KdePathFacts },
      { [authority]: { kind: "file", uid: 2000, size: 64 } as KdePathFacts },
      { ["/tmp/.X11-unix/X0"]: undefined },
    ]) {
      await expect(
        resolveKdeSessionEnvironment({
          environment: { SSH_CONNECTION: "present" },
          uid,
          username,
          probe: fixture({ paths }),
        }),
      ).rejects.toBeInstanceOf(Error);
    }
  });
});
