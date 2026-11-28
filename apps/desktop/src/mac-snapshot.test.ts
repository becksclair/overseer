import { describe, expect, test } from "bun:test";
import {
  domainMatchesDenied,
  evaluateRegionEligibility,
  evaluateSnapshotEligibility,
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
