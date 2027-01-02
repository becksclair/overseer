import { describe, expect, test } from "bun:test";
import { handleDesktopMapAction, type DesktopMapReply } from "./desktop-map-actions.ts";

const session = { sessionId: "desktop-one", connectionEpoch: 4 };
const walking = {
  kind: "walk_to",
  label: "Estanco Carretas 21",
  latitude: 40.41642,
  longitude: -3.703,
};

function fixture(action: unknown, systemVersion = "15.4") {
  const browser: string[] = [];
  const native: string[] = [];
  const replies: DesktopMapReply[] = [];
  const frame = { type: "phone.action", ...session, requestId: "request", action };
  let current: typeof session | undefined = session;
  const host = {
    systemVersion,
    async openExternal(url: string) {
      browser.push(url);
    },
    async openAppleMaps(url: string) {
      native.push(url);
    },
    async getLocation(kind: "location" | "local_context") {
      if (kind === "local_context")
        return {
          status: "local_context" as const,
          locality: "Test City",
          observedAt: "2026-01-01T10:00:00.000Z",
          weatherCenter: { latitude: 1.2, longitude: 3.4 },
        };

      return { status: "location" as const, latitude: 1, longitude: 2, accuracyMeters: 4 };
    },
  };
  const run = () =>
    handleDesktopMapAction(
      frame,
      () => current,
      host,
      (reply) => replies.push(reply),
    );
  return {
    browser,
    native,
    replies,
    host,
    run,
    disconnect: () => {
      current = undefined;
    },
    frame,
  };
}

describe("Mac operator actions", () => {
  test("opens a walking route to the exact result in Google Maps by default", async () => {
    const { run, browser, native, replies } = fixture({ ...walking, googlePlaceId: "ChIJ-test" });
    await run();
    const url = new URL(browser[0]!);
    expect(url.origin + url.pathname).toBe("https://www.google.com/maps/dir/");
    expect(Object.fromEntries(url.searchParams)).toEqual({
      api: "1",
      destination: "40.41642,-3.703",
      travelmode: "walking",
      destination_place_id: "ChIJ-test",
    });
    expect(native).toEqual([]);
    expect(replies).toEqual([
      { type: "phone.result", ...session, requestId: "request", result: { status: "opened" } },
    ]);
  });
  test("opens Apple Maps with walking selected and plain decimal coordinates", async () => {
    const { run, browser, native } = fixture({
      ...walking,
      mapsApp: "apple",
      longitude: -0.0000002,
      googlePlaceId: "google-only",
    });
    await run();
    const url = new URL(native[0]!);
    expect(url.origin + url.pathname).toBe("https://maps.apple.com/directions");
    expect(Object.fromEntries(url.searchParams)).toEqual({
      destination: "40.41642,-0.0000002",
      mode: "walking",
    });
    expect(browser).toEqual([]);
  });
  test("Apple Maps uses the verified street address when its coordinate would snap to another door", async () => {
    const { run, native } = fixture({
      ...walking,
      mapsApp: "apple",
      address: "Calle de Carretas, 21, Madrid",
    });
    await run();
    expect(new URL(native[0]!).searchParams.get("destination")).toBe(
      "Calle de Carretas, 21, Madrid",
    );
  });
  test.each([
    ["13.0", "Calle de Carretas, 21, Madrid", "Calle de Carretas, 21, Madrid"],
    ["15.3.2", undefined, "40.41642,-3.703"],
  ])(
    "opens a walking route with the Apple Maps URL supported on macOS %s",
    async (version, address, destination) => {
      const { run, native } = fixture({ ...walking, mapsApp: "apple", address }, version);
      await run();
      const url = new URL(native[0]!);
      expect(url.origin + url.pathname).toBe("https://maps.apple.com/");
      expect(Object.fromEntries(url.searchParams)).toEqual({ daddr: destination, dirflg: "w" });
    },
  );
  test("opens web links, also on the home network, and obtains location from the current Mac", async () => {
    for (const url of ["https://example.com/", "http://192.168.1.20/scan"]) {
      const link = fixture({ kind: "open_link", url });
      await link.run();
      expect(link.browser).toEqual([url]);
    }
    const fix = fixture({ kind: "location" });
    await fix.run();
    expect(fix.replies[0]?.result).toEqual({
      status: "location",
      latitude: 1,
      longitude: 2,
      accuracyMeters: 4,
    });
  });
  test("requests coarse locality independently from a Maps location fix", async () => {
    const context = fixture({ kind: "local_context" });
    await context.run();
    expect(context.replies[0]?.result).toEqual({
      status: "local_context",
      locality: "Test City",
      observedAt: "2026-01-01T10:00:00.000Z",
      weatherCenter: { latitude: 1.2, longitude: 3.4 },
    });
  });
  test("refuses unknown apps, invalid coordinates, and non-web or credential-bearing links", async () => {
    for (const action of [
      { ...walking, latitude: 91 },
      { ...walking, longitude: NaN },
      { ...walking, mapsApp: "other" },
      { kind: "open_link", url: "file:///etc/hosts" },
      { kind: "open_link", url: "https://user:pass@example.com/" },
    ]) {
      const { run, replies, browser, native } = fixture(action);
      await run();
      expect(replies[0]?.result.status).toBe("unavailable");
      expect([...browser, ...native]).toEqual([]);
    }
  });
  test("ignores mismatched identities and suppresses late location results after disconnect", async () => {
    for (const mismatch of [
      { sessionId: "other" },
      { connectionEpoch: session.connectionEpoch - 1 },
    ]) {
      const fix = fixture(walking);
      Object.assign(fix.frame, mismatch);
      await fix.run();
      expect([...fix.replies, ...fix.browser, ...fix.native]).toEqual([]);
    }
    const late = fixture({ kind: "location" });
    const pending = late.run();
    late.disconnect();
    await pending;
    expect(late.replies).toEqual([]);
  });
});
