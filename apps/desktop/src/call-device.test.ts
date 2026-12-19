import { describe, expect, test } from "bun:test";
import { desktopCallDevice } from "./call-device.ts";

type ExecCall = { file: string; args: string[]; opts: { timeout: number } };

describe("desktopCallDevice", () => {
  test("uses macOS ComputerName via scutil and includes host timeZone", async () => {
    const calls: ExecCall[] = [];
    const result = await desktopCallDevice({
      platform: "darwin",
      fallbackHostname: () => "fallback-mac",
      resolveTimeZone: () => "Europe/Madrid",
      exec: async (file, args, opts) => {
        calls.push({ file, args, opts });
        return { stdout: "Bex's MacBook Pro\n" };
      },
    });

    expect(calls).toEqual([
      { file: "/usr/sbin/scutil", args: ["--get", "ComputerName"], opts: { timeout: 500 } },
    ]);
    expect(result).toEqual({
      kind: "desktop",
      name: "Bex's MacBook Pro",
      timeZone: "Europe/Madrid",
    });
  });

  test("uses Linux pretty hostname via hostnamectl", async () => {
    const calls: ExecCall[] = [];
    const result = await desktopCallDevice({
      platform: "linux",
      fallbackHostname: () => "fallback-linux",
      resolveTimeZone: () => "Europe/Madrid",
      exec: async (file, args, opts) => {
        calls.push({ file, args, opts });
        return { stdout: "  Bex Workstation  \n" };
      },
    });

    expect(calls).toEqual([{ file: "hostnamectl", args: ["--pretty"], opts: { timeout: 500 } }]);
    expect(result).toEqual({
      kind: "desktop",
      name: "Bex Workstation",
      timeZone: "Europe/Madrid",
    });
  });

  test("falls back to hostname() when the command returns empty output", async () => {
    for (const [platform, file, args] of [
      ["darwin", "/usr/sbin/scutil", ["--get", "ComputerName"]],
      ["linux", "hostnamectl", ["--pretty"]],
    ] as const) {
      const result = await desktopCallDevice({
        platform,
        fallbackHostname: () => "fallback-host",
        resolveTimeZone: () => "UTC",
        exec: async (calledFile, calledArgs) => {
          expect(calledFile).toBe(file);
          expect(calledArgs).toEqual([...args]);
          return { stdout: "   \n" };
        },
      });
      expect(result).toEqual({ kind: "desktop", name: "fallback-host", timeZone: "UTC" });
    }
  });

  test("falls back to hostname() when the command fails", async () => {
    for (const platform of ["darwin", "linux"] as const) {
      let called = 0;
      const result = await desktopCallDevice({
        platform,
        fallbackHostname: () => "fallback-host",
        resolveTimeZone: () => "UTC",
        exec: async () => {
          called += 1;
          throw new Error("ENOENT");
        },
      });
      expect(called).toBe(1);
      expect(result).toEqual({ kind: "desktop", name: "fallback-host", timeZone: "UTC" });
    }
  });

  test("omits name and timeZone when both command output, hostname, and time zone are unavailable", async () => {
    const result = await desktopCallDevice({
      platform: "linux",
      fallbackHostname: () => "",
      resolveTimeZone: () => {
        throw new Error("no tz");
      },
      exec: async () => ({ stdout: "" }),
    });
    expect(result).toEqual({ kind: "desktop", name: undefined });
  });
});
