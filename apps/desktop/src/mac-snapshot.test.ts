import { describe, expect, test } from "bun:test";
import {
  domainMatchesDenied,
  evaluateRegionEligibility,
  evaluateSnapshotEligibility,
  evaluateWindowListEligibility,
  listEligibleMacWindows,
  parseMacWindowListOutput,
  selectFocusSafeWindow,
} from "./mac-snapshot.ts";

describe("mac-snapshot policy and focus safety", () => {
  test("blocks password managers regardless of gesture override", () => {
    const verdict = evaluateSnapshotEligibility({
      bundleId: "com.1password.1password",
      ownerName: "1Password",
      title: "Vault",
      allowMessaging: true,
    });
    expect(verdict.allowed).toBe(false);
    if (!verdict.allowed) expect(verdict.reason).toBe("denied_app");
  });

  test("gates Messages and Signal strictly on explicit user gesture", () => {
    const voiceAttempt = evaluateSnapshotEligibility({
      bundleId: "com.apple.MobileSMS",
      ownerName: "Messages",
      title: "Messages",
      allowMessaging: false,
    });
    expect(voiceAttempt.allowed).toBe(false);
    if (!voiceAttempt.allowed) expect(voiceAttempt.reason).toBe("denied_messaging");

    const gestureAttempt = evaluateSnapshotEligibility({
      bundleId: "com.apple.MobileSMS",
      ownerName: "Messages",
      title: "Messages",
      allowMessaging: true,
    });
    expect(gestureAttempt.allowed).toBe(true);
  });

  test("fails closed on browser domain denylist when origin is unverified or switches mid-capture (TOCTOU)", () => {
    const policy = { deniedDomains: ["bank.example.com"] };

    // Same title, different domain — unverified origin (e.g. AX denied) must fail closed.
    const unverified = evaluateSnapshotEligibility({
      bundleId: "com.brave.Browser",
      ownerName: "Brave Browser",
      title: "Dashboard",
      allowMessaging: true,
      preCaptureOriginHost: null,
      policy,
    });
    expect(unverified.allowed).toBe(false);
    if (!unverified.allowed) expect(unverified.reason).toBe("unverified_browser_origin");

    // Denied domain blocked pre-capture.
    const denied = evaluateSnapshotEligibility({
      bundleId: "com.brave.Browser",
      ownerName: "Brave Browser",
      title: "Dashboard",
      allowMessaging: true,
      preCaptureOriginHost: "portal.bank.example.com",
      policy,
    });
    expect(denied.allowed).toBe(false);
    if (!denied.allowed) expect(denied.reason).toBe("denied_domain");

    // Allowed tab switched to denied tab between origin check and pixel capture (TOCTOU).
    const toctou = evaluateSnapshotEligibility({
      bundleId: "com.brave.Browser",
      ownerName: "Brave Browser",
      title: "Dashboard",
      allowMessaging: true,
      preCaptureOriginHost: "docs.example.org",
      postCaptureOriginHost: "bank.example.com",
      policy,
    });
    expect(toctou.allowed).toBe(false);
    if (!toctou.allowed) expect(toctou.reason).toBe("origin_changed_during_capture");

    // Stable allowed origin passes.
    const ok = evaluateSnapshotEligibility({
      bundleId: "com.brave.Browser",
      ownerName: "Brave Browser",
      title: "Dashboard",
      allowMessaging: true,
      preCaptureOriginHost: "docs.example.org",
      postCaptureOriginHost: "docs.example.org",
      policy,
    });
    expect(ok.allowed).toBe(true);
  });

  test("domain matcher handles exact host and subdomains without suffix false positives", () => {
    expect(domainMatchesDenied("bank.example.com", ["bank.example.com"])).toBe(true);
    expect(domainMatchesDenied("app.bank.example.com", ["bank.example.com"])).toBe(true);
    expect(domainMatchesDenied("notbank.example.com", ["bank.example.com"])).toBe(false);
  });

  test("selects topmost non-Overseer window even when Overseer drawer is frontmost", () => {
    const zOrder = [
      { id: 1, pid: 999, name: "Overseer" },
      { id: 2, pid: 500, name: "Ghostty" },
      { id: 3, pid: 600, name: "Brave" },
    ];
    expect(selectFocusSafeWindow(zOrder, 999)?.id).toBe(2);
    expect(selectFocusSafeWindow(zOrder, 999, 600)?.id).toBe(3);
    expect(selectFocusSafeWindow([{ id: 1, pid: 999 }], 999)).toBeUndefined();
  });

  test("region capture checks EVERY overlapping window against denylists and browser TOCTOU (Phase 3)", () => {
    const region = { x: 100, y: 100, width: 400, height: 300 };
    const policy = { deniedDomains: ["bank.example.com"] };

    // Non-overlapping 1Password window does NOT block an unrelated clean region.
    const clean = evaluateRegionEligibility(
      region,
      [
        {
          pid: 100,
          bundleId: "com.1password.1password",
          ownerName: "1Password",
          title: "Vault",
          bounds: { x: 900, y: 900, width: 300, height: 300 },
        },
        {
          pid: 200,
          bundleId: "dev.zed.Zed",
          ownerName: "Zed",
          title: "runtime.ts",
          bounds: { x: 0, y: 0, width: 800, height: 600 },
        },
      ],
      { excludePid: 999, allowMessaging: true, policy },
    );
    expect(clean.allowed).toBe(true);

    // Overlapping 1Password window blocks the region fail-closed even underneath another app.
    const overlapVault = evaluateRegionEligibility(
      region,
      [
        {
          pid: 200,
          bundleId: "dev.zed.Zed",
          ownerName: "Zed",
          title: "runtime.ts",
          bounds: { x: 0, y: 0, width: 800, height: 600 },
        },
        {
          pid: 100,
          bundleId: "com.1password.1password",
          ownerName: "1Password",
          title: "Vault",
          bounds: { x: 450, y: 350, width: 300, height: 300 },
        },
      ],
      { excludePid: 999, allowMessaging: true, policy },
    );
    expect(overlapVault.allowed).toBe(false);
    if (!overlapVault.allowed) expect(overlapVault.reason).toBe("denied_app");

    // Overlapping browser switching to a denied domain during capture fails closed (TOCTOU).
    const overlapBrowserToctou = evaluateRegionEligibility(
      region,
      [
        {
          pid: 300,
          bundleId: "com.brave.Browser",
          ownerName: "Brave Browser",
          title: "Docs",
          bounds: { x: 50, y: 50, width: 600, height: 500 },
          preCaptureOriginHost: "docs.example.org",
          postCaptureOriginHost: "bank.example.com",
        },
      ],
      { excludePid: 999, allowMessaging: true, policy },
    );
    expect(overlapBrowserToctou.allowed).toBe(false);
    if (!overlapBrowserToctou.allowed)
      expect(overlapBrowserToctou.reason).toBe("origin_changed_during_capture");
  });
});

describe("mac-snapshot metadata-only window listing (list-windows)", () => {
  test("excludes our entire own app by PID, bundle ID, and sub-bundles", () => {
    const byPid = evaluateWindowListEligibility(
      {
        pid: 999,
        id: 101,
        bundleId: "dev.zed.Zed",
        ownerName: "Zed",
        title: "index.ts",
      },
      { excludePid: 999 },
    );
    expect(byPid).toMatchObject({ allowed: false, reason: "own_app" });

    for (const bundleId of [
      "com.heliasar.overseer",
      "com.heliasar.overseer.helper",
      "com.heliasar.overseer.helper.Renderer",
    ]) {
      const verdict = evaluateWindowListEligibility({
        pid: 123,
        id: 456,
        bundleId,
        ownerName: "Overseer",
        title: "Overseer",
      });
      expect(verdict).toMatchObject({ allowed: false, reason: "own_app" });
    }
  });

  test("fails closed on missing or malformed window identity", () => {
    const invalidInputs = [
      { pid: 0, id: 10, bundleId: "com.apple.TextEdit", ownerName: "TextEdit", title: "Notes" },
      { pid: 10, id: 0, bundleId: "com.apple.TextEdit", ownerName: "TextEdit", title: "Notes" },
      { pid: 10, id: 20, bundleId: undefined, ownerName: "TextEdit", title: "Notes" },
      { pid: 10, id: 20, bundleId: "", ownerName: "TextEdit", title: "Notes" },
      { pid: 10, id: 20, bundleId: "bad/bundle", ownerName: "TextEdit", title: "Notes" },
      { pid: 10, id: 20, bundleId: "com.apple.TextEdit", ownerName: "   ", title: "Notes" },
    ];
    for (const input of invalidInputs) {
      expect(evaluateWindowListEligibility(input)).toMatchObject({
        allowed: false,
        reason: "missing_identity",
      });
    }
  });

  test("blocks sensitive bundles, messaging apps, system chrome, configured CG titles, and browser windows when domain denylist is active (no AX reads)", async () => {
    const policy = {
      deniedBundles: ["com.acme.Vault"],
      deniedTitles: ["payroll", "private"],
      deniedDomains: ["bank.example.com"],
    };

    for (const [bundleId, ownerName, expectedReason] of [
      ["com.1password.1password", "1Password", "denied_app"],
      ["com.1password.1password.helper", "1Password", "denied_app"],
      ["com.acme.Vault", "Vault", "denied_app"],
      ["com.apple.MobileSMS", "Messages", "denied_messaging"],
      ["org.whispersystems.signal-desktop", "Signal", "denied_messaging"],
      ["com.apple.dock", "Dock", "system_chrome"],
    ] as const) {
      expect(
        evaluateWindowListEligibility(
          { pid: 200, id: 300, bundleId, ownerName, title: "Safe" },
          { policy },
        ),
      ).toMatchObject({ allowed: false, reason: expectedReason });
    }

    // Configured title denylist requires a non-empty CG title and fails closed when missing.
    expect(
      evaluateWindowListEligibility(
        { pid: 200, id: 301, bundleId: "com.apple.TextEdit", ownerName: "TextEdit", title: "" },
        { policy },
      ),
    ).toMatchObject({ allowed: false, reason: "unverified_window_title" });

    // Matches CG title even beyond display truncation length.
    expect(
      evaluateWindowListEligibility(
        {
          pid: 200,
          id: 302,
          bundleId: "com.apple.TextEdit",
          ownerName: "TextEdit",
          title: `${"x".repeat(240)} Payroll 2026`,
        },
        { policy },
      ),
    ).toMatchObject({ allowed: false, reason: "denied_title" });

    // Non-browser with non-denied CG title remains eligible even when deniedDomains is configured.
    expect(
      evaluateWindowListEligibility(
        {
          pid: 200,
          id: 303,
          bundleId: "com.apple.TextEdit",
          ownerName: "TextEdit",
          title: "Release notes",
        },
        { policy },
      ),
    ).toEqual({ allowed: true });

    // Any browser window is declined fail-closed when deniedDomains is configured (no AX reads).
    for (const [bundleId, ownerName] of [
      ["com.brave.Browser", "Brave Browser"],
      ["com.apple.Safari", "Safari"],
      ["com.google.Chrome", "Google Chrome"],
    ] as const) {
      expect(
        evaluateWindowListEligibility(
          { pid: 200, id: 304, bundleId, ownerName, title: "Docs" },
          { policy },
        ),
      ).toMatchObject({ allowed: false, reason: "denied_domain" });
    }

    // Browser windows are eligible when no domain denylist is configured.
    expect(
      evaluateWindowListEligibility(
        {
          pid: 200,
          id: 306,
          bundleId: "com.brave.Browser",
          ownerName: "Brave Browser",
          title: "Docs",
        },
        { policy: { deniedTitles: ["payroll"] } },
      ),
    ).toEqual({ allowed: true });

    // Verify Swift list-windows stays strictly CG metadata-only: zero AX reads, capture, or activation.
    const swiftSource = await Bun.file(
      new URL("../native/mac-snapshot/SnapShot.swift", import.meta.url),
    ).text();
    const listCaseStart = swiftSource.indexOf('case "list-windows":');
    const captureCaseStart = swiftSource.indexOf('case "capture-window":');
    expect(listCaseStart).toBeGreaterThan(-1);
    expect(captureCaseStart).toBeGreaterThan(listCaseStart);
    const listCaseBody = swiftSource.slice(listCaseStart, captureCaseStart);
    expect(listCaseBody).toContain("CGWindowSharingType.none");
    for (const forbidden of [
      "AXIsProcessTrusted",
      "matchAxWindow",
      "axAttribute",
      "readBrowserActiveHost",
      "screencapture",
      "captureWindowPng",
      "CGWindowListCreateImage",
      "CGRequestScreenCaptureAccess",
      "activate(",
    ]) {
      expect(listCaseBody).not.toContain(forbidden);
    }
  });

  test.skipIf(process.platform !== "darwin")(
    "the Finder path bar identifies its folder even when the last item is a selection",
    async () => {
      // Exercise the same Foundation URL and path comparisons used in the signed helper.
      // No Accessibility, screen or real file access.
      const source = await Bun.file(
        new URL("../native/mac-snapshot/SnapShot.swift", import.meta.url),
      ).text();
      const first = source.indexOf("func localFinderURL(");
      const last = source.indexOf("func finderPathBar(");
      expect(first).toBeGreaterThan(-1);
      expect(last).toBeGreaterThan(first);
      const program = [
        "import Foundation",
        source.slice(first, last),
        'let root=URL(fileURLWithPath:"/",isDirectory:true)',
        'let users=URL(fileURLWithPath:"/Users",isDirectory:true)',
        'let folder=URL(fileURLWithPath:"/Users/Workshop",isDirectory:true)',
        "let chain=[root,users,folder]",
        'let selected=folder.appendingPathComponent("Synthetic Draft 0300.txt",isDirectory:false)',
        'let sub=folder.appendingPathComponent("Inbox",isDirectory:true)',
        'func check(_ urls:[URL]) -> String? { finderPathFolder(urls,title:"Workshop")?.path }',
        "precondition(check(chain)==folder.path)",
        "precondition(check(chain+[selected])==folder.path)",
        "precondition(check(chain+[sub])==folder.path)",
        'precondition(check(chain+[sub,sub.appendingPathComponent("deeper")])==nil)',
        "precondition(check([users,folder])==nil)",
        "precondition(check([root,folder])==nil)",
        'precondition(check(chain+[folder.appendingPathComponent("Workshop",isDirectory:true)])==nil)',
        'precondition(check([root,users,URL(string:"file://external/Users/Workshop/")!])==nil)',
        'precondition(check([root,users,URL(string:"file:///Users/Workshop/?injected")!])==nil)',
        'precondition(check([root,users,URL(string:"https://example.invalid/Users/Workshop/")!])==nil)',
        'precondition(check([root,users,URL(string:"file:///Users/./Workshop/")!])==nil)',
        'precondition(check([root,users,URL(fileURLWithPath:"/Users/Workshop",isDirectory:false)])==nil)',
      ].join("\n");
      const proc = Bun.spawn(["xcrun", "swift", "-"], {
        stdin: new TextEncoder().encode(program),
        stdout: "pipe",
        stderr: "pipe",
      });
      const [exit, diagnostic] = await Promise.all([proc.exited, new Response(proc.stderr).text()]);
      expect(exit, diagnostic).toBe(0);
    },
    30_000,
  );

  test("listEligibleMacWindows passes policy flags and re-filters helper output fail-closed", async () => {
    const capturedCalls: Array<{ helper: string; args: string[] }> = [];
    const helperJson = JSON.stringify([
      {
        pid: 500,
        id: 1001,
        bundleId: "com.apple.TextEdit",
        ownerName: "TextEdit",
        title: "<b>Untrusted</b>\nnotes",
      },
      // Duplicate pid+id should be collapsed.
      {
        pid: 500,
        id: 1001,
        bundleId: "com.apple.TextEdit",
        ownerName: "TextEdit",
        title: "Duplicate",
      },
      // Own app and sensitive/missing-identity entries must be dropped even if helper returned them.
      {
        pid: 999,
        id: 1002,
        bundleId: "com.heliasar.overseer",
        ownerName: "Overseer",
        title: "Overseer",
      },
      {
        pid: 501,
        id: 1003,
        bundleId: "com.1password.1password",
        ownerName: "1Password",
        title: "Vault",
      },
      {
        pid: 502,
        id: 1004,
        bundleId: "",
        ownerName: "Unsigned",
        title: "Mystery",
      },
      {
        pid: 503,
        id: 1005,
        bundleId: "dev.zed.Zed",
        ownerName: "Zed",
        title: "Secret Payroll",
      },
      {
        pid: 504,
        id: 1006,
        bundleId: "com.brave.Browser",
        ownerName: "Brave Browser",
        title: "Safe Docs",
      },
    ]);

    const result = await listEligibleMacWindows({
      bundleRoot: "/fake/bundle",
      excludePid: 999,
      policy: {
        deniedBundles: ["com.acme.Private"],
        deniedTitles: ["payroll"],
        deniedDomains: ["bank.example.com"],
      },
      platform: "darwin",
      resolveHelper: () => "/fake/overseer-snapshot",
      execHelper: async (helper, args) => {
        capturedCalls.push({ helper, args });
        return { stdout: helperJson };
      },
    });

    expect(capturedCalls).toEqual([
      {
        helper: "/fake/overseer-snapshot",
        args: [
          "list-windows",
          "--exclude-pid",
          "999",
          "--denied-bundles",
          "com.acme.Private",
          "--denied-titles",
          "payroll",
          "--denied-domains",
          "bank.example.com",
        ],
      },
    ]);
    expect(result).toEqual({
      status: "ok",
      windows: [
        {
          pid: 500,
          id: 1001,
          bundleId: "com.apple.TextEdit",
          ownerName: "TextEdit",
          title: "<b>Untrusted</b> notes",
        },
      ],
    });

    // Unavailable / malformed / non-darwin / missing-helper all fail closed.
    expect(
      await listEligibleMacWindows({
        bundleRoot: "/fake",
        platform: "darwin",
        resolveHelper: () => "/fake/overseer-snapshot",
        execHelper: async () => ({ error: new Error("timed out"), stdout: helperJson }),
      }),
    ).toMatchObject({ status: "unavailable", reason: "helper_error" });
    expect(
      parseMacWindowListOutput(
        JSON.stringify({
          status: "unavailable",
          reason: "window_list_unavailable",
          message: "No list",
        }),
      ),
    ).toEqual({
      status: "unavailable",
      reason: "window_list_unavailable",
      message: "No list",
    });
    expect(parseMacWindowListOutput("not json")).toMatchObject({
      status: "unavailable",
      reason: "invalid_helper_output",
    });
    expect(await listEligibleMacWindows({ bundleRoot: "/fake", platform: "linux" })).toMatchObject({
      status: "unavailable",
      reason: "unsupported_platform",
    });
    expect(
      await listEligibleMacWindows({
        bundleRoot: "/fake",
        platform: "darwin",
        resolveHelper: () => undefined,
      }),
    ).toMatchObject({ status: "unavailable", reason: "helper_missing" });
  });
});
