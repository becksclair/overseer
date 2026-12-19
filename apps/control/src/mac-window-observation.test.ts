import { afterEach, beforeEach, expect, test } from "bun:test";
import { once } from "node:events";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { stableDesktopWindowId } from "@overseer/protocol";
import { linuxWindowObservation, macWindowObservation } from "./mac-window-observation.ts";

let home: string;
let helper: string;
let client: string;
const target = { pid: 123, windowId: 456, bundleId: "org.example.Probe" };
const row = {
  pid: target.pid,
  id: target.windowId,
  bundleId: target.bundleId,
  ownerName: "Example",
  title: "Private title",
};

function executable(path: string, program: string) {
  writeFileSync(path, "#!/bin/sh\nset -eu\n" + program + "\n", { mode: 0o700 });
}

function show(windows: unknown[]) {
  executable(
    helper,
    `[ "$1" = list-windows ] && [ "$2" = --exclude-pid ] && [ "$3" = "${process.ppid}" ] || exit 1
[ "$4" = --denied-bundles ] && [ "$5" = "org.example.Denied" ] || exit 1
[ "$6" = --denied-titles ] && [ "$7" = "Blocked page" ] || exit 1
[ "$8" = --denied-domains ] && [ "$9" = "blocked.test" ] || exit 1
printf '%s' '${JSON.stringify(windows)}'`,
  );
}
const policy = {
  OVERSEER_SNAPSHOT_DENIED_BUNDLES: "org.example.Denied",
  OVERSEER_SNAPSHOT_DENIED_TITLES: "Blocked page",
  OVERSEER_SNAPSHOT_DENIED_DOMAINS: "blocked.test",
};
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "overseer-look-"));
  helper = join(home, "overseer-snapshot");
  mkdirSync(join(home, ".local/bin"), { recursive: true });
  client = join(home, ".local/bin/sky-cua-client");
  executable(
    client,
    `[ "$#" = 1 ] || exit 1
if [ "$1" = doctor ]; then
  echo '{"readiness":{"can_capture_screen":true}}'
  exit 0
fi
[ "$1" = health ] || exit 1
echo '{"ok":true,"service_socket":"'$HOME'/.cache/sky-cua/service.sock"}'`,
  );
  show([row]);
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

test("the native helper rechecks eligibility after capture and before delivery", async () => {
  let current = true;
  const png = new Uint8Array([4, 5]);
  const capture = macWindowObservation(policy, home, helper, async (socket, selected, signal) => {
    expect(socket).toBe(join(home, ".cache/sky-cua/service.sock"));
    expect(selected).toEqual(target);
    expect(signal.aborted).toBe(false);
    return png;
  })!;
  const result = await capture(target, new AbortController().signal, () => current);
  expect(result.png).toBe(png);
  expect(await result.verify()).toBe(true);
  show([{ ...row, title: "Another page" }]);
  expect(await result.verify()).toBe(false);
  show([row]);
  executable(client, `echo '{"readiness":{"can_capture_screen":false}}'`);
  expect(await result.verify()).toBe(false);
  executable(client, `echo '{"readiness":{"can_capture_screen":true}}'`);
  current = false;
  expect(await result.verify()).toBe(false);
});

test.each([
  "client",
  "socket",
  "pid",
  "id",
  "bundleId",
  "owner",
  "changed",
  "closed",
  "cancelled",
] as const)("the native helper refuses a changed or unverified window (%s)", async (kind) => {
  if (kind === "client") executable(client, "echo private-diagnostic >&2; exit 1");
  if (kind === "socket") executable(client, `echo '{"ok":true,"service_socket":"/elsewhere"}'`);
  if (kind === "pid" || kind === "id") show([{ ...row, [kind]: 1 }]);
  if (kind === "bundleId") show([{ ...row, bundleId: "org.example.Other" }]);
  const stop = new AbortController();
  const png = new Uint8Array([1, 2, 3]);
  let calls = 0;
  const capture = macWindowObservation(policy, home, helper, async () => {
    calls++;
    if (kind === "changed") show([{ ...row, title: "unexpected change" }]);
    if (kind === "closed") show([]);
    if (kind === "cancelled") stop.abort();
    return png;
  })!;
  const result = await capture(
    target,
    stop.signal,
    () => kind !== "owner" && !stop.signal.aborted,
  ).catch((error: unknown) => error);
  expect(result).toBeInstanceOf(Error);
  expect((result as Error).message).toBe("Window observation unavailable");
  expect(calls).toBe(["changed", "closed", "cancelled"].includes(kind) ? 1 : 0);
  if (calls) expect([...png]).toEqual([0, 0, 0]);
});

const linuxNativeId = "kwin:6d4f0e1a-3b2c-4d5e-8f90-123456789abc";
const linuxTarget = {
  pid: 321,
  windowId: stableDesktopWindowId(linuxNativeId)!,
  bundleId: "org.example.Probe",
};
const baseLinuxRow = () => ({
  window_id: linuxNativeId,
  pid: linuxTarget.pid,
  app_id: "org.example.Probe.desktop",
  wm_class: "Probe",
  title: "Private title",
  hidden: false,
});
let linuxRuntime: string;
let linuxSocket: string;
let linuxRows: Record<string, unknown>[];

function setupLinux(
  options: {
    env?: NodeJS.ProcessEnv;
    rows?: Record<string, unknown>[];
    health?: { ok: boolean; service_socket: string; capabilities?: string[] };
  } = {},
) {
  linuxRuntime = join(home, "xdg-runtime");
  mkdirSync(linuxRuntime, { mode: 0o700 });
  chmodSync(linuxRuntime, 0o700);
  linuxSocket = join(linuxRuntime, "sky-cua", "service.sock");
  linuxRows = options.rows ?? [baseLinuxRow()];
  const health = options.health ?? { ok: true, service_socket: linuxSocket };
  writeFileSync(join(home, "health.json"), JSON.stringify(health));
  const setDoctor = (canCapture: boolean) =>
    writeFileSync(
      join(home, "doctor.json"),
      JSON.stringify({ readiness: { can_capture_screen: canCapture } }),
    );
  setDoctor(true);
  executable(
    client,
    `[ "$#" = 1 ] || exit 1
case "$1" in
  health) cat "$HOME/health.json" ;;
  doctor) cat "$HOME/doctor.json" ;;
  *) exit 1 ;;
esac`,
  );
  return {
    env: { XDG_RUNTIME_DIR: linuxRuntime, ...options.env } as NodeJS.ProcessEnv,
    socket: linuxSocket,
    setDoctor,
  };
}

test("linux observation passes the native window id to capture and rechecks title and grants", async () => {
  const fixture = setupLinux();
  let captureCalls = 0;
  const png = new Uint8Array([4, 5, 6]);
  const listWindows = async (socketPath: string, signal: AbortSignal, isCurrent: () => boolean) => {
    expect(socketPath).toBe(fixture.socket);
    expect(signal.aborted).toBe(false);
    expect(isCurrent()).toBe(true);
    return { type: "list_windows", windows: linuxRows };
  };
  const capture = linuxWindowObservation(
    fixture.env,
    home,
    async (socketPath, selected, signal, isCurrent) => {
      captureCalls++;
      expect(socketPath).toBe(fixture.socket);
      expect(selected).toEqual({ ...linuxTarget, nativeWindowId: linuxNativeId });
      expect(signal.aborted).toBe(false);
      expect(isCurrent?.()).toBe(true);
      return png;
    },
    listWindows,
  )!;
  const result = await capture(linuxTarget, new AbortController().signal, () => true);
  expect(result.png).toBe(png);
  expect(captureCalls).toBe(1);
  expect(await result.verify()).toBe(true);

  linuxRows = [{ ...baseLinuxRow(), title: "Another title" }];
  expect(await result.verify()).toBe(false);

  linuxRows = [baseLinuxRow()];
  fixture.setDoctor(false);
  expect(await result.verify()).toBe(false);

  fixture.setDoctor(true);
  expect(await result.verify()).toBe(true);
  expect(captureCalls).toBe(1);
});

test.each(["title", "permission"] as const)(
  "linux observation zeroes the capture when post-capture verification fails (%s)",
  async (kind) => {
    const fixture = setupLinux();
    const png = new Uint8Array([1, 2, 3]);
    let calls = 0;
    const capture = linuxWindowObservation(
      fixture.env,
      home,
      async () => {
        calls++;
        if (kind === "title") linuxRows = [{ ...baseLinuxRow(), title: "Changed" }];
        if (kind === "permission") fixture.setDoctor(false);
        return png;
      },
      async () => ({ type: "list_windows", windows: linuxRows }),
    )!;
    const error = await capture(linuxTarget, new AbortController().signal, () => true).catch(
      (reason: unknown) => reason,
    );
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toBe("Window observation unavailable");
    expect(calls).toBe(1);
    expect([...png]).toEqual([0, 0, 0]);
  },
);

const refusalCases: [string, { bundleId?: string; env?: NodeJS.ProcessEnv }][] = [
  ["1Password", { bundleId: "com.1password.1password" }],
  ["1Password Wayland", { bundleId: "com.onepassword.OnePassword" }],
  ["1Password Snap", { bundleId: "1password_1password" }],
  ["1Password GNOME Snap", { bundleId: "snap.1password.1password" }],
  ["Bitwarden GNOME Snap", { bundleId: "snap.bitwarden.bitwarden" }],
  ["Bitwarden AppImageLauncher", { bundleId: "appimagekit_Bitwarden" }],
  ["Bitwarden (normalized)", { bundleId: "com.bitwarden" }],
  ["Bitwarden", { bundleId: "com.bitwarden.desktop" }],
  ["KeePassXC", { bundleId: "org.keepassxc.keepassxc" }],
  ["KWallet", { bundleId: "org.kde.kwalletmanager" }],
  ["KWallet 5", { bundleId: "org.kde.kwalletmanager5" }],
  ["KWallet daemon", { bundleId: "kwalletd5" }],
  ["Polkit KDE agent", { bundleId: "polkit-kde-authentication-agent-1" }],
  ["GCR prompter", { bundleId: "gcr-prompter" }],
  ["Pinentry", { bundleId: "pinentry-gnome3" }],
  ["Pinentry Wayland Qt", { bundleId: "org.gnupg.pinentry-qt" }],
  ["GNOME Shell", { bundleId: "org.gnome.Shell" }],
  ["Seahorse", { bundleId: "org.gnome.seahorse.application" }],
  ["Signal", { bundleId: "org.whispersystems.signal-desktop" }],
  ["a denied title", { env: { OVERSEER_SNAPSHOT_DENIED_TITLES: "private" } }],
  [
    "a browser when domains are denied",
    { bundleId: "brave-browser", env: { OVERSEER_SNAPSHOT_DENIED_DOMAINS: "example.test" } },
  ],
  [
    "Ubuntu Snap Firefox when domains are denied",
    { bundleId: "firefox_firefox", env: { OVERSEER_SNAPSHOT_DENIED_DOMAINS: "example.test" } },
  ],
  [
    "Google Chrome Stable when domains are denied",
    { bundleId: "google-chrome-stable", env: { OVERSEER_SNAPSHOT_DENIED_DOMAINS: "example.test" } },
  ],
  [
    "Microsoft Edge Stable when domains are denied",
    {
      bundleId: "microsoft-edge-stable",
      env: { OVERSEER_SNAPSHOT_DENIED_DOMAINS: "example.test" },
    },
  ],
  [
    "Chromium Flatpak when domains are denied",
    {
      bundleId: "org.chromium.chromium",
      env: { OVERSEER_SNAPSHOT_DENIED_DOMAINS: "example.test" },
    },
  ],
  [
    "Firefox Developer Edition when domains are denied",
    {
      bundleId: "firefox-developer-edition",
      env: { OVERSEER_SNAPSHOT_DENIED_DOMAINS: "example.test" },
    },
  ],
  [
    "Zen Browser when domains are denied",
    { bundleId: "zen-browser", env: { OVERSEER_SNAPSHOT_DENIED_DOMAINS: "example.test" } },
  ],
];

test.each(refusalCases)("linux observation refuses %s", async (_name, options) => {
  const bundleId = options.bundleId ?? linuxTarget.bundleId;
  const selected = { ...linuxTarget, bundleId };
  const fixture = setupLinux({
    env: options.env,
    rows: [
      {
        ...baseLinuxRow(),
        ...(options.bundleId && { app_id: `${options.bundleId}.desktop` }),
      },
    ],
  });
  let captures = 0;
  let listings = 0;
  const capture = linuxWindowObservation(
    fixture.env,
    home,
    async () => {
      captures++;
      return new Uint8Array([9]);
    },
    async () => {
      listings++;
      return { type: "list_windows", windows: linuxRows };
    },
  )!;
  const error = await capture(selected, new AbortController().signal, () => true).catch(
    (reason: unknown) => reason,
  );
  expect(error).toBeInstanceOf(Error);
  expect((error as Error).message).toBe("Window observation unavailable");
  expect(captures).toBe(0);
  expect(listings).toBe(1);
});

test("linux observation refuses a health answer for another socket", async () => {
  const fixture = setupLinux();
  executable(client, `echo '{"ok":true,"service_socket":"/elsewhere/sky-cua/service.sock"}'`);
  let calls = 0;
  const capture = linuxWindowObservation(
    fixture.env,
    home,
    async () => {
      calls++;
      return new Uint8Array([1]);
    },
    async () => {
      calls++;
      return { type: "list_windows", windows: linuxRows };
    },
  )!;
  const error = await capture(linuxTarget, new AbortController().signal, () => true).catch(
    (reason: unknown) => reason,
  );
  expect(error).toBeInstanceOf(Error);
  expect((error as Error).message).toBe("Window observation unavailable");
  expect(calls).toBe(0);
});

test.each([
  ["generic electron app_id with Bitwarden wm_class", "electron", "Bitwarden", "Bitwarden"],
  [
    "wrapper app_id with 1Password wm_class",
    "com.custom.wrapper",
    "1Password",
    "com.custom.wrapper",
  ],
] as const)(
  "linux observation refuses password manager disguised behind %s",
  async (_label, appId, wmClass, targetBundleId) => {
    const fixture = setupLinux({
      rows: [{ ...baseLinuxRow(), app_id: appId, wm_class: wmClass }],
    });
    let captures = 0;
    const capture = linuxWindowObservation(
      fixture.env,
      home,
      async () => {
        captures++;
        return new Uint8Array([9]);
      },
      async () => ({ type: "list_windows", windows: linuxRows }),
    )!;
    const error = await capture(
      { ...linuxTarget, bundleId: targetBundleId },
      new AbortController().signal,
      () => true,
    ).catch((reason: unknown) => reason);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toBe("Window observation unavailable");
    expect(captures).toBe(0);
  },
);

async function startLinuxObservationSocket(
  socketPath: string,
  state: {
    rows: () => Record<string, unknown>[];
    windowState: (request: Record<string, unknown>) => Record<string, unknown>;
  },
) {
  const socketDir = join(socketPath, "..");
  mkdirSync(socketDir, { recursive: true, mode: 0o700 });
  chmodSync(socketDir, 0o700);
  const requests: Record<string, unknown>[] = [];
  const server = createServer({ allowHalfOpen: true }, (socket) => {
    socket.on("error", () => undefined);
    createInterface({ input: socket }).on("line", (line) => {
      const request = JSON.parse(line) as Record<string, unknown>;
      requests.push(request);
      const response =
        request.type === "list_windows"
          ? { type: "list_windows", windows: state.rows() }
          : request.type === "get_app_state_for_window"
            ? state.windowState(request)
            : { type: "error", code: "InvalidRequest" };
      socket.write(`${JSON.stringify(response)}\n`);
    });
  });
  await once(server.listen(socketPath), "listening");
  chmodSync(socketPath, 0o600);
  return {
    requests,
    stop: () => void server.close(),
  };
}

const browserTarget = {
  pid: 321,
  windowId: stableDesktopWindowId(linuxNativeId)!,
  bundleId: "brave-browser",
};

const browserRow = (overrides: Record<string, unknown> = {}) => ({
  window_id: linuxNativeId,
  pid: browserTarget.pid,
  app_id: "brave-browser.desktop",
  wm_class: "Brave-browser",
  title: "Docs",
  hidden: false,
  ...overrides,
});

const browserFocusedApp = (overrides: Record<string, unknown> = {}) => ({
  app_id: "brave-browser",
  name: "Brave",
  window_handle: linuxNativeId,
  pid: browserTarget.pid,
  ...overrides,
});

const browserCapabilities = ["appshot_capture.v1", "linux.window_state.v1", "linux.browser_url.v1"];

test("linux observation verifies non-denied browser URLs and local schemes over Unix socket", async () => {
  for (const allowedUrl of [
    "https://docs.example.com/guide",
    "http://notbank.example/page",
    "file:///tmp/notes.html",
    "file://localhost/tmp/notes.html",
    "about:blank",
    "chrome://settings",
    "edge://settings",
  ]) {
    let currentUrl: string | null | undefined = allowedUrl;
    const fixture = setupLinux({
      env: { OVERSEER_SNAPSHOT_DENIED_DOMAINS: "bank.example,secret.test" },
      rows: [browserRow()],
      health: {
        ok: true,
        service_socket: join(home, "xdg-runtime", "sky-cua", "service.sock"),
        capabilities: browserCapabilities,
      },
    });
    const fake = await startLinuxObservationSocket(fixture.socket, {
      rows: () => linuxRows,
      windowState: () => ({
        type: "get_app_state_for_window",
        snapshot: { focused_app: browserFocusedApp(), browser_url: currentUrl },
      }),
    });
    try {
      const png = new Uint8Array([7, 8, 9]);
      let captures = 0;
      const capture = linuxWindowObservation(fixture.env, home, async (socketPath, selected) => {
        captures++;
        expect(socketPath).toBe(fixture.socket);
        expect(selected).toEqual({ ...browserTarget, nativeWindowId: linuxNativeId });
        return png;
      })!;
      const result = await capture(browserTarget, new AbortController().signal, () => true);
      expect(result.png).toBe(png);
      expect(captures).toBe(1);

      const stateRequests = fake.requests.filter((req) => req.type === "get_app_state_for_window");
      expect(stateRequests).toHaveLength(2);
      expect(stateRequests[0]).toEqual({
        type: "get_app_state_for_window",
        target: { window_id: linuxNativeId, pid: browserTarget.pid },
        capture_screen: "never",
      });

      expect(await result.verify()).toBe(true);
      currentUrl = "https://other.example.com/navigated";
      expect(await result.verify()).toBe(false);
      currentUrl = "https://app.bank.example/accounts";
      expect(await result.verify()).toBe(false);
    } finally {
      fake.stop();
      rmSync(join(home, "xdg-runtime"), { recursive: true, force: true });
    }
  }
});

test.each([
  ["exact denied domain", "https://bank.example/login"],
  ["denied subdomain", "https://app.bank.example/accounts"],
  ["uppercase denied subdomain with trailing dot", "https://APP.BANK.EXAMPLE./vault"],
  ["missing browser_url", undefined],
  ["null browser_url", null],
  ["empty browser_url", "   "],
  ["malformed browser_url", "not a url"],
  ["scheme-less host", "docs.example.com"],
  ["javascript scheme", "javascript:alert(1)"],
  ["data scheme", "data:text/html,secret"],
  ["view-source scheme", "view-source:https://docs.example.com"],
  ["ftp scheme", "ftp://docs.example.com/file"],
  ["remote UNC file URL", "file://bank.example/share/doc.pdf"],
  ["four-slash UNC file URL", "file:////bank.example/share/doc.pdf"],
  ["backslash UNC file URL", "file:///\\bank.example\\share\\doc.pdf"],
  ["localhost double-slash UNC file URL", "file://localhost//bank.example/share/doc.pdf"],
  ["empty file URL", "file://"],
  ["malformed http host with empty label", "https://bank..example/"],
  ["malformed http host with punctuation", "https://bank.example!foo/"],
  ["empty chrome URL", "chrome://"],
  ["chrome history URL", "chrome://history"],
  ["empty about URL", "about:"],
  ["Firefox reader mode URL", "about:reader?url=https://bank.example/login"],
  ["about srcdoc URL", "about:srcdoc"],
] as const)(
  "linux observation rejects browser window with %s fail-closed",
  async (_label, browserUrl) => {
    const fixture = setupLinux({
      env: { OVERSEER_SNAPSHOT_DENIED_DOMAINS: "bank.example" },
      rows: [browserRow()],
      health: {
        ok: true,
        service_socket: join(home, "xdg-runtime", "sky-cua", "service.sock"),
        capabilities: browserCapabilities,
      },
    });
    const fake = await startLinuxObservationSocket(fixture.socket, {
      rows: () => linuxRows,
      windowState: () => ({
        type: "get_app_state_for_window",
        snapshot:
          browserUrl === undefined
            ? { focused_app: browserFocusedApp() }
            : { focused_app: browserFocusedApp(), browser_url: browserUrl },
      }),
    });
    try {
      let captures = 0;
      const capture = linuxWindowObservation(fixture.env, home, async () => {
        captures++;
        return new Uint8Array([1, 2, 3]);
      })!;
      const error = await capture(browserTarget, new AbortController().signal, () => true).catch(
        (reason: unknown) => reason,
      );
      expect(error).toBeInstanceOf(Error);
      expect((error as Error).message).toBe("Window observation unavailable");
      expect(captures).toBe(0);
      expect(fake.requests.filter((req) => req.type === "get_app_state_for_window")).toHaveLength(
        1,
      );
    } finally {
      fake.stop();
    }
  },
);

test.each([
  ["navigates to denied domain", "https://app.bank.example/secret"],
  ["navigates to another allowed domain", "https://other.example.com/page"],
  ["loses browser_url", undefined],
] as const)(
  "linux observation rejects post-capture URL TOCTOU (%s) and zeroes PNG",
  async (_label, postUrl) => {
    let currentUrl: string | undefined = "https://docs.example.com/start";
    const fixture = setupLinux({
      env: { OVERSEER_SNAPSHOT_DENIED_DOMAINS: "bank.example" },
      rows: [browserRow()],
      health: {
        ok: true,
        service_socket: join(home, "xdg-runtime", "sky-cua", "service.sock"),
        capabilities: browserCapabilities,
      },
    });
    const fake = await startLinuxObservationSocket(fixture.socket, {
      rows: () => linuxRows,
      windowState: () => ({
        type: "get_app_state_for_window",
        snapshot:
          currentUrl === undefined
            ? { focused_app: browserFocusedApp() }
            : { focused_app: browserFocusedApp(), browser_url: currentUrl },
      }),
    });
    try {
      const png = new Uint8Array([9, 8, 7]);
      let captures = 0;
      const capture = linuxWindowObservation(fixture.env, home, async () => {
        captures++;
        currentUrl = postUrl;
        return png;
      })!;
      const error = await capture(browserTarget, new AbortController().signal, () => true).catch(
        (reason: unknown) => reason,
      );
      expect(error).toBeInstanceOf(Error);
      expect((error as Error).message).toBe("Window observation unavailable");
      expect(captures).toBe(1);
      expect([...png]).toEqual([0, 0, 0]);
    } finally {
      fake.stop();
    }
  },
);

test.each([
  ["no Linux browser capabilities", ["appshot_capture.v1"]],
  ["only linux.window_state.v1", ["appshot_capture.v1", "linux.window_state.v1"]],
  ["only linux.browser_url.v1", ["appshot_capture.v1", "linux.browser_url.v1"]],
] as const)(
  "linux observation stays fail-closed on legacy daemons with %s",
  async (_label, capabilities) => {
    const fixture = setupLinux({
      env: { OVERSEER_SNAPSHOT_DENIED_DOMAINS: "bank.example" },
      rows: [browserRow()],
      health: {
        ok: true,
        service_socket: join(home, "xdg-runtime", "sky-cua", "service.sock"),
        capabilities: [...capabilities],
      },
    });
    const fake = await startLinuxObservationSocket(fixture.socket, {
      rows: () => linuxRows,
      windowState: () => ({
        type: "get_app_state_for_window",
        snapshot: { focused_app: browserFocusedApp(), browser_url: "https://docs.example.com" },
      }),
    });
    try {
      let captures = 0;
      const capture = linuxWindowObservation(fixture.env, home, async () => {
        captures++;
        return new Uint8Array([1, 2, 3]);
      })!;
      const error = await capture(browserTarget, new AbortController().signal, () => true).catch(
        (reason: unknown) => reason,
      );
      expect(error).toBeInstanceOf(Error);
      expect((error as Error).message).toBe("Window observation unavailable");
      expect(captures).toBe(0);
      expect(fake.requests.filter((req) => req.type === "get_app_state_for_window")).toHaveLength(
        0,
      );
    } finally {
      fake.stop();
    }
  },
);

test.each([
  ["unicode IDN entry blocking unicode URL", "bücher.example", "https://bücher.example/login"],
  [
    "unicode IDN entry blocking punycode URL",
    "bücher.example",
    "https://xn--bcher-kva.example/login",
  ],
  ["unicode IDN entry blocking subdomain", "bücher.example", "https://sub.bücher.example/"],
  ["punycode entry blocking unicode URL", "xn--bcher-kva.example", "https://bücher.example/login"],
  ["unbracketed IPv6 blocking bracketed URL", "::1", "http://[::1]/secret"],
  ["unbracketed IPv6 blocking expanded URL", "::1", "http://[0:0:0:0:0:0:0:1]/secret"],
  ["bracketed IPv6 blocking bracketed URL", "[::1]", "http://[::1]/secret"],
  ["bracketed IPv6 blocking expanded URL", "[::1]", "http://[0:0:0:0:0:0:0:1]/secret"],
  ["expanded IPv6 blocking compressed URL", "0:0:0:0:0:0:0:1", "http://[::1]/secret"],
  ["expanded IPv6 blocking expanded URL", "0:0:0:0:0:0:0:1", "http://[0:0:0:0:0:0:0:1]/secret"],
  [
    "IPv4 deny entry blocking IPv4-mapped IPv6 dotted URL",
    "127.0.0.1",
    "http://[::ffff:127.0.0.1]/secret",
  ],
  [
    "IPv4 deny entry blocking IPv4-mapped IPv6 hex URL",
    "192.168.0.1",
    "http://[::ffff:c0a8:1]/secret",
  ],
  [
    "IPv4 deny entry blocking IPv4-compatible IPv6 dotted URL",
    "127.0.0.1",
    "http://[::127.0.0.1]/secret",
  ],
  [
    "IPv4 deny entry blocking IPv4-compatible IPv6 expanded URL",
    "127.0.0.1",
    "http://[0:0:0:0:0:0:7f00:1]/secret",
  ],
  ["IPv4-mapped IPv6 deny entry blocking IPv4 URL", "::ffff:127.0.0.1", "http://127.0.0.1/secret"],
  ["malformed denied domain fails closed", "not a host!!", "https://docs.example.com/guide"],
  [
    "malformed entry mixed with valid domain fails closed",
    "bank.example, not a host!!",
    "https://docs.example.com/guide",
  ],
  ["dots-only denied domain fails closed", "...", "https://docs.example.com/guide"],
  ["wildcard denied domain fails closed", "*.bank.example", "https://sub.bank.example/"],
  ["empty DNS label fails closed", "bank..example", "https://docs.example.com/guide"],
  ["punctuation in host fails closed", "bank.example!!", "https://docs.example.com/guide"],
  ["trailing slash in denied domain fails closed", "bank.example/", "https://docs.example.com/"],
  ["path in denied domain fails closed", "bank.example/path", "https://docs.example.com/"],
  ["query in denied domain fails closed", "bank.example?", "https://docs.example.com/"],
  ["fragment in denied domain fails closed", "bank.example#", "https://docs.example.com/"],
  ["userinfo in denied domain fails closed", "user@bank.example", "https://docs.example.com/"],
] as const)(
  "linux observation canonicalizes denied domains and fails closed (%s)",
  async (_label, deniedDomains, browserUrl) => {
    const fixture = setupLinux({
      env: { OVERSEER_SNAPSHOT_DENIED_DOMAINS: deniedDomains },
      rows: [browserRow()],
      health: {
        ok: true,
        service_socket: join(home, "xdg-runtime", "sky-cua", "service.sock"),
        capabilities: browserCapabilities,
      },
    });
    const fake = await startLinuxObservationSocket(fixture.socket, {
      rows: () => linuxRows,
      windowState: () => ({
        type: "get_app_state_for_window",
        snapshot: { focused_app: browserFocusedApp(), browser_url: browserUrl },
      }),
    });
    try {
      let captures = 0;
      const capture = linuxWindowObservation(fixture.env, home, async () => {
        captures++;
        return new Uint8Array([1, 2, 3]);
      })!;
      const error = await capture(browserTarget, new AbortController().signal, () => true).catch(
        (reason: unknown) => reason,
      );
      expect(error).toBeInstanceOf(Error);
      expect((error as Error).message).toBe("Window observation unavailable");
      expect(captures).toBe(0);
    } finally {
      fake.stop();
    }
  },
);

test.each([
  ["missing focused_app", undefined],
  ["mismatched window_handle", browserFocusedApp({ window_handle: "kwin:other-window" })],
  ["missing window_handle", { app_id: "brave-browser", name: "Brave", pid: browserTarget.pid }],
  ["mismatched pid", browserFocusedApp({ pid: browserTarget.pid + 1 })],
  ["missing pid", { app_id: "brave-browser", name: "Brave", window_handle: linuxNativeId }],
] as const)(
  "linux observation fails closed when get_app_state_for_window has %s",
  async (_label, focusedApp) => {
    const fixture = setupLinux({
      env: { OVERSEER_SNAPSHOT_DENIED_DOMAINS: "bank.example" },
      rows: [browserRow()],
      health: {
        ok: true,
        service_socket: join(home, "xdg-runtime", "sky-cua", "service.sock"),
        capabilities: browserCapabilities,
      },
    });
    const fake = await startLinuxObservationSocket(fixture.socket, {
      rows: () => linuxRows,
      windowState: () => ({
        type: "get_app_state_for_window",
        snapshot:
          focusedApp === undefined
            ? { browser_url: "https://docs.example.com/guide" }
            : { focused_app: focusedApp, browser_url: "https://docs.example.com/guide" },
      }),
    });
    try {
      let captures = 0;
      const capture = linuxWindowObservation(fixture.env, home, async () => {
        captures++;
        return new Uint8Array([1, 2, 3]);
      })!;
      const error = await capture(browserTarget, new AbortController().signal, () => true).catch(
        (reason: unknown) => reason,
      );
      expect(error).toBeInstanceOf(Error);
      expect((error as Error).message).toBe("Window observation unavailable");
      expect(captures).toBe(0);
      expect(fake.requests.filter((req) => req.type === "get_app_state_for_window")).toHaveLength(
        1,
      );
    } finally {
      fake.stop();
    }
  },
);
