import { describe, expect, onTestFinished, test } from "bun:test";
import { mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  connectionPreferencePath,
  connectionPreferenceView,
  nextConnectionPreference,
  readConnectionPreference,
  remoteControlUrl,
  writeConnectionPreference,
} from "./connection-preference.ts";

const remote = {
  mode: "remote" as const,
  url: "wss://mac.example.ts.net:8443/v1/control",
  token: "t1",
};

describe("remoteControlUrl", () => {
  test("accepts a server origin or its control URL", () => {
    expect(remoteControlUrl("https://mac.example.ts.net:8443")).toBe(remote.url);
    expect(remoteControlUrl(" wss://mac.example.ts.net:8443/v1/control ")).toBe(remote.url);
    expect(remoteControlUrl("http://127.0.0.1:8797/")).toBe("ws://127.0.0.1:8797/v1/control");
  });

  test("keeps the token off plaintext and unexpected destinations", () => {
    expect(() => remoteControlUrl("http://mac.example.ts.net:8787")).toThrow(/https/);
    expect(() => remoteControlUrl("https://user:pw@mac.example.ts.net")).toThrow(/credentials/);
    expect(() => remoteControlUrl("https://mac.example.ts.net/other")).toThrow(/v1\/control/);
    expect(() => remoteControlUrl("ftp://mac.example.ts.net")).toThrow();
    expect(() => remoteControlUrl("not a url")).toThrow();
  });
});

describe("nextConnectionPreference", () => {
  test("switching back to local forgets the remote token", () => {
    expect(nextConnectionPreference(remote, { mode: "local" })).toEqual({ mode: "local" });
  });

  test("a blank token keeps the saved one only for the same server", () => {
    expect(
      nextConnectionPreference(remote, { mode: "remote", url: "https://mac.example.ts.net:8443" }),
    ).toEqual(remote);
    expect(() =>
      nextConnectionPreference(remote, {
        mode: "remote",
        url: "https://other.example.ts.net:8443",
      }),
    ).toThrow(/token/);
    expect(() =>
      nextConnectionPreference({ mode: "local" }, { mode: "remote", url: remote.url }),
    ).toThrow(/token/);
    expect(
      nextConnectionPreference(remote, {
        mode: "remote",
        url: "https://other.example.ts.net",
        token: " t2 ",
      }),
    ).toEqual({ mode: "remote", url: "wss://other.example.ts.net/v1/control", token: "t2" });
  });

  test("the renderer view never carries the token", () => {
    expect(JSON.stringify(connectionPreferenceView(remote))).not.toContain("t1");
  });
});

/** A fresh private directory that is removed when the current test finishes. */
function ownedDirectory() {
  const directory = mkdtempSync(join(tmpdir(), "overseer-connection-"));
  onTestFinished(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}

describe("stored preference", () => {
  test("round-trips through an owner-only file", () => {
    const directory = ownedDirectory();
    expect(readConnectionPreference(directory)).toEqual({ mode: "local" });
    writeConnectionPreference(directory, remote);
    expect(readConnectionPreference(directory)).toEqual(remote);
    expect(statSync(connectionPreferencePath(directory)).mode & 0o777).toBe(0o600);
  });

  test("only a missing file or an explicit Local choice selects the bundled service", () => {
    const directory = ownedDirectory();
    expect(readConnectionPreference(directory)).toEqual({ mode: "local" });
    writeConnectionPreference(directory, { mode: "local" });
    expect(readConnectionPreference(directory)).toEqual({ mode: "local" });
    for (const content of [
      "{",
      "null",
      JSON.stringify({ mode: "remote", url: "https://mac.example.ts.net" }),
      JSON.stringify({ ...remote, url: "http://evil.example" }),
      JSON.stringify({ ...remote, token: "" }),
      JSON.stringify({ ...remote, token: "  " }),
      JSON.stringify({ mode: "other" }),
    ]) {
      writeFileSync(connectionPreferencePath(directory), content);
      expect(readConnectionPreference(directory)).toEqual({ mode: "unusable" });
    }
  });

  test("an unusable saved choice never lends a token to the next server", () => {
    expect(() =>
      nextConnectionPreference({ mode: "unusable" }, { mode: "remote", url: "https://a.example" }),
    ).toThrow(/token/);
    expect(nextConnectionPreference({ mode: "unusable" }, { mode: "local" })).toEqual({
      mode: "local",
    });
  });
});
