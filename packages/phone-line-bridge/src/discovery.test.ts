import { afterEach, describe, expect, it } from "bun:test";
import { ownClock } from "@overseer/test-support/clock";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DEFAULT_IPV4_CACHE_TTL_MS,
  Ipv4EndpointCache,
  isValidIpv4,
  lookupIpv4WithBudget,
  parseAvahiBrowseOutput,
  parseDnsSdAddressOutput,
  parseDnsSdBrowseInstances,
  parseDnsSdLookupOutput,
  parseTxtRecords,
  resolveVocalisEndpoint,
  type DiscoveredVocalisEndpoint,
  type VocalisDiscoveryAdapter,
} from "./discovery.ts";

ownClock();

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "vocalis-discovery-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

/** Discovery adapter that records calls so tests can prove cache bypasses. */
function spyDiscovery(endpoint: DiscoveredVocalisEndpoint | (() => DiscoveredVocalisEndpoint)) {
  const calls: string[] = [];
  const adapter: VocalisDiscoveryAdapter = {
    discover(deviceId: string) {
      calls.push(deviceId);
      const resolved = typeof endpoint === "function" ? endpoint() : endpoint;
      return Promise.resolve({ ...resolved });
    },
  };
  return { adapter, calls };
}

describe("isValidIpv4", () => {
  it("accepts canonical dotted-quad addresses", () => {
    for (const address of [
      "0.0.0.0",
      "127.0.0.1",
      "10.0.0.1",
      "192.168.1.42",
      "172.16.254.1",
      "255.255.255.255",
      "8.8.8.8",
    ]) {
      expect(isValidIpv4(address)).toBe(true);
    }
  });

  it("trims surrounding whitespace before validating", () => {
    expect(isValidIpv4("  192.168.1.42  ")).toBe(true);
    expect(isValidIpv4("\t10.1.2.3\n")).toBe(true);
  });

  it("rejects octets with leading zeros", () => {
    expect(isValidIpv4("01.2.3.4")).toBe(false);
    expect(isValidIpv4("1.2.3.04")).toBe(false);
    expect(isValidIpv4("192.168.001.1")).toBe(false);
    expect(isValidIpv4("00.0.0.0")).toBe(false);
  });

  it("rejects out-of-range octets", () => {
    expect(isValidIpv4("256.1.1.1")).toBe(false);
    expect(isValidIpv4("1.1.1.999")).toBe(false);
    expect(isValidIpv4("192.168.1.-1")).toBe(false);
  });

  it("rejects the wrong number of octets", () => {
    expect(isValidIpv4("")).toBe(false);
    expect(isValidIpv4("1.2.3")).toBe(false);
    expect(isValidIpv4("1.2.3.4.5")).toBe(false);
    expect(isValidIpv4("192.168.1.")).toBe(false);
    expect(isValidIpv4(".192.168.1")).toBe(false);
  });

  it("rejects IPv6, hostnames, and non-numeric octets", () => {
    expect(isValidIpv4("::1")).toBe(false);
    expect(isValidIpv4("fe80::1c9a:2bff:fe04:1234")).toBe(false);
    expect(isValidIpv4("::ffff:192.168.1.42")).toBe(false);
    expect(isValidIpv4("localhost")).toBe(false);
    expect(isValidIpv4("vocalis.local")).toBe(false);
    expect(isValidIpv4("pixel8.lan")).toBe(false);
    expect(isValidIpv4("1.2.3.four")).toBe(false);
    expect(isValidIpv4("1.2.3.4a")).toBe(false);
    expect(isValidIpv4("1.2.3. 4")).toBe(false);
  });
});

describe("Ipv4EndpointCache", () => {
  it("defaults to a 10 minute TTL", () => {
    expect(DEFAULT_IPV4_CACHE_TTL_MS).toBe(10 * 60 * 1000);
  });

  it("returns a live entry within the TTL", () => {
    let nowMs = 1_000;
    const cache = new Ipv4EndpointCache({ ttlMs: 5_000, now: () => nowMs });

    const stored = cache.set({
      deviceId: "pixel-8",
      ipv4: "192.168.1.42",
      port: 8060,
      host: "vocalis.local",
    });

    expect(stored.deviceId).toBe("pixel-8");
    expect(stored.cachedAtMs).toBe(1_000);
    expect(stored.expiresAtMs).toBe(6_000);

    nowMs = 5_999;
    const hit = cache.get("pixel-8");
    expect(hit?.ipv4).toBe("192.168.1.42");
    expect(hit?.port).toBe(8060);
    expect(hit?.host).toBe("vocalis.local");
  });

  it("expires entries at the TTL boundary", () => {
    let nowMs = 1_000;
    const cache = new Ipv4EndpointCache({ ttlMs: 5_000, now: () => nowMs });
    cache.set({ deviceId: "pixel-8", ipv4: "192.168.1.42", port: 8060 });

    nowMs = 6_000;
    expect(cache.get("pixel-8")).toBeUndefined();
    // The expired entry is dropped, not merely hidden.
    nowMs = 1_001;
    expect(cache.get("pixel-8")).toBeUndefined();
  });

  it("returns undefined for unknown devices", () => {
    const cache = new Ipv4EndpointCache();
    expect(cache.get("missing")).toBeUndefined();
  });

  it("invalidates a single device entry", () => {
    const cache = new Ipv4EndpointCache();
    cache.set({ deviceId: "a", ipv4: "10.0.0.1", port: 8060 });
    cache.set({ deviceId: "b", ipv4: "10.0.0.2", port: 8060 });

    expect(cache.invalidate("a")).toBe(true);
    expect(cache.get("a")).toBeUndefined();
    expect(cache.get("b")?.ipv4).toBe("10.0.0.2");
    expect(cache.invalidate("a")).toBe(false);
  });

  it("refuses to cache non-IPv4 addresses and invalid ports", () => {
    const cache = new Ipv4EndpointCache();
    expect(() => cache.set({ deviceId: "a", ipv4: "vocalis.local", port: 8060 })).toThrow(
      /Refusing to cache non-IPv4 address/,
    );
    expect(() => cache.set({ deviceId: "a", ipv4: "10.0.0.1", port: 0 })).toThrow(
      /Refusing to cache invalid port/,
    );
    expect(() => cache.set({ deviceId: "a", ipv4: "10.0.0.1", port: 70_000 })).toThrow(
      /Refusing to cache invalid port/,
    );
    expect(cache.get("a")).toBeUndefined();
  });

  it("persists entries across cache instances in the same file", () => {
    const cacheFilePath = join(makeTempDir(), "nested", "vocalis-ipv4.json");
    const first = new Ipv4EndpointCache({ cacheFilePath });
    first.set({ deviceId: "pixel-8", ipv4: "192.168.1.42", port: 8060, host: "vocalis.local" });

    const onDisk = JSON.parse(readFileSync(cacheFilePath, "utf8")) as Record<string, unknown>;
    expect(Object.keys(onDisk)).toEqual(["pixel-8"]);

    const second = new Ipv4EndpointCache({ cacheFilePath });
    const restored = second.get("pixel-8");
    expect(restored?.ipv4).toBe("192.168.1.42");
    expect(restored?.port).toBe(8060);
    expect(restored?.host).toBe("vocalis.local");
  });

  it("persists invalidation across instances", () => {
    const cacheFilePath = join(makeTempDir(), "vocalis-ipv4.json");
    const first = new Ipv4EndpointCache({ cacheFilePath });
    first.set({ deviceId: "pixel-8", ipv4: "192.168.1.42", port: 8060 });
    expect(first.invalidate("pixel-8")).toBe(true);

    const second = new Ipv4EndpointCache({ cacheFilePath });
    expect(second.get("pixel-8")).toBeUndefined();
  });

  it("survives a corrupt cache file", () => {
    const dir = makeTempDir();
    const cacheFilePath = join(dir, "vocalis-ipv4.json");
    writeFileSync(cacheFilePath, "{not json at all", "utf8");

    const cache = new Ipv4EndpointCache({ cacheFilePath });
    expect(cache.get("pixel-8")).toBeUndefined();

    // Still usable after recovering from the corrupt file.
    cache.set({ deviceId: "pixel-8", ipv4: "192.168.1.42", port: 8060 });
    expect(new Ipv4EndpointCache({ cacheFilePath }).get("pixel-8")?.ipv4).toBe("192.168.1.42");
  });

  it("ignores structurally invalid persisted entries", () => {
    const cacheFilePath = join(makeTempDir(), "vocalis-ipv4.json");
    const future = Date.now() + 60_000;
    writeFileSync(
      cacheFilePath,
      JSON.stringify({
        "bad-ipv4": { ipv4: "999.1.1.1", port: 8060, cachedAtMs: 1, expiresAtMs: future },
        "bad-port": { ipv4: "10.0.0.1", port: 0, cachedAtMs: 1, expiresAtMs: future },
        "already-expired": { ipv4: "10.0.0.2", port: 8060, cachedAtMs: 1, expiresAtMs: 1 },
        "not-an-object": "nope",
        good: { ipv4: "10.0.0.3", port: 8060, cachedAtMs: 1, expiresAtMs: future },
      }),
      "utf8",
    );

    const cache = new Ipv4EndpointCache({ cacheFilePath });
    expect(cache.get("bad-ipv4")).toBeUndefined();
    expect(cache.get("bad-port")).toBeUndefined();
    expect(cache.get("already-expired")).toBeUndefined();
    expect(cache.get("not-an-object")).toBeUndefined();
    expect(cache.get("good")?.ipv4).toBe("10.0.0.3");
  });

  it("ignores a persisted JSON array or scalar", () => {
    const dir = makeTempDir();
    const arrayPath = join(dir, "array.json");
    const scalarPath = join(dir, "scalar.json");
    writeFileSync(arrayPath, "[]", "utf8");
    writeFileSync(scalarPath, "42", "utf8");

    expect(new Ipv4EndpointCache({ cacheFilePath: arrayPath }).get("pixel-8")).toBeUndefined();
    expect(new Ipv4EndpointCache({ cacheFilePath: scalarPath }).get("pixel-8")).toBeUndefined();
  });

  it("tolerates an unwritable cache path without failing", () => {
    const dir = makeTempDir();
    // A regular file where the cache directory would need to be created.
    const blocker = join(dir, "blocker");
    writeFileSync(blocker, "", "utf8");

    const cache = new Ipv4EndpointCache({ cacheFilePath: join(blocker, "vocalis-ipv4.json") });
    expect(() => cache.set({ deviceId: "a", ipv4: "10.0.0.1", port: 8060 })).not.toThrow();
    expect(cache.get("a")?.ipv4).toBe("10.0.0.1");
  });
});

describe("resolveVocalisEndpoint", () => {
  it("returns a cache hit without touching discovery", async () => {
    const cache = new Ipv4EndpointCache();
    cache.set({ deviceId: "pixel-8", ipv4: "192.168.1.42", port: 8060, host: "vocalis.local" });
    const { adapter, calls } = spyDiscovery(() => {
      throw new Error("discovery must not run on a cache hit");
    });

    const resolved = await resolveVocalisEndpoint({
      deviceId: "pixel-8",
      cache,
      discovery: adapter,
    });

    expect(calls).toEqual([]);
    expect(resolved).toEqual({
      deviceId: "pixel-8",
      ipv4: "192.168.1.42",
      port: 8060,
      host: "vocalis.local",
      fromCache: true,
    });
  });

  it("discovers on a cache miss without poisoning cache before TLS verification, and caches when cacheUnverified is set", async () => {
    const cache = new Ipv4EndpointCache();
    const { adapter, calls } = spyDiscovery({
      deviceId: "pixel-8",
      ipv4: "192.168.1.42",
      port: 8060,
      host: "vocalis.local",
      txtFp: "deadbeef",
    });

    const first = await resolveVocalisEndpoint({ deviceId: "pixel-8", cache, discovery: adapter });
    expect(calls).toEqual(["pixel-8"]);
    expect(first.fromCache).toBe(false);
    expect(first.ipv4).toBe("192.168.1.42");
    expect(first.txtFp).toBe("deadbeef");
    // Unverified discovery result must not poison the cache before TLS+SPKI verification.
    expect(cache.get("pixel-8")).toBeUndefined();

    const second = await resolveVocalisEndpoint({
      deviceId: "pixel-8",
      cache,
      discovery: adapter,
      cacheUnverified: true,
    });
    expect(calls).toEqual(["pixel-8", "pixel-8"]);
    expect(second.fromCache).toBe(false);

    const third = await resolveVocalisEndpoint({ deviceId: "pixel-8", cache, discovery: adapter });
    expect(calls).toEqual(["pixel-8", "pixel-8"]);
    expect(third.fromCache).toBe(true);
    expect(third.ipv4).toBe("192.168.1.42");
  });

  it("bypasses a warm cache when forceFresh is set", async () => {
    const cache = new Ipv4EndpointCache();
    cache.set({ deviceId: "pixel-8", ipv4: "192.168.1.42", port: 8060 });
    const { adapter, calls } = spyDiscovery({
      deviceId: "pixel-8",
      ipv4: "192.168.1.99",
      port: 8060,
    });

    const resolved = await resolveVocalisEndpoint({
      deviceId: "pixel-8",
      cache,
      discovery: adapter,
      forceFresh: true,
    });

    expect(calls).toEqual(["pixel-8"]);
    expect(resolved.ipv4).toBe("192.168.1.99");
    expect(resolved.fromCache).toBe(false);
    // Warm cache is not overwritten until caller verifies TLS+SPKI on the new IP.
    expect(cache.get("pixel-8")?.ipv4).toBe("192.168.1.42");
  });

  it("rejects a discovered device whose device_id does not match", async () => {
    const cache = new Ipv4EndpointCache();
    const { adapter } = spyDiscovery({
      deviceId: "someone-elses-pixel",
      ipv4: "192.168.1.66",
      port: 8060,
    });

    await expect(
      resolveVocalisEndpoint({ deviceId: "pixel-8", cache, discovery: adapter }),
    ).rejects.toThrow(
      'Discovered device_id "someone-elses-pixel" does not match expected "pixel-8"',
    );
    expect(cache.get("pixel-8")).toBeUndefined();
  });

  it("rejects a discovered non-IPv4 address", async () => {
    const cache = new Ipv4EndpointCache();
    const { adapter } = spyDiscovery({
      deviceId: "pixel-8",
      ipv4: "vocalis.local",
      port: 8060,
    });

    await expect(
      resolveVocalisEndpoint({ deviceId: "pixel-8", cache, discovery: adapter }),
    ).rejects.toThrow('Discovery returned invalid IPv4 address "vocalis.local"');
    expect(cache.get("pixel-8")).toBeUndefined();
  });

  it("works without a cache", async () => {
    const { adapter, calls } = spyDiscovery({
      deviceId: "pixel-8",
      ipv4: "192.168.1.42",
      port: 8060,
    });

    const first = await resolveVocalisEndpoint({ deviceId: "pixel-8", discovery: adapter });
    const second = await resolveVocalisEndpoint({ deviceId: "pixel-8", discovery: adapter });

    expect(calls).toEqual(["pixel-8", "pixel-8"]);
    expect(first.fromCache).toBe(false);
    expect(second.fromCache).toBe(false);
  });
});

describe("parseTxtRecords", () => {
  it("parses quoted key=value tokens", () => {
    expect(parseTxtRecords('"device_id=px8a1" "fp=aabbccdd"')).toEqual({
      device_id: "px8a1",
      fp: "aabbccdd",
    });
  });

  it("parses space separated bare key=value tokens", () => {
    expect(parseTxtRecords("device_id=px8a1 fp=aabbccdd")).toEqual({
      device_id: "px8a1",
      fp: "aabbccdd",
    });
  });

  it("parses tab separated tokens", () => {
    expect(parseTxtRecords('"device_id=px8a1"\t"fp=aabbccdd"')).toEqual({
      device_id: "px8a1",
      fp: "aabbccdd",
    });
  });

  it("keeps values that contain '=' and empty values", () => {
    expect(parseTxtRecords('"device_id=px8a1" "note=a=b" "empty="')).toEqual({
      device_id: "px8a1",
      note: "a=b",
      empty: "",
    });
  });

  it("skips tokens without a usable key", () => {
    expect(parseTxtRecords('garbage "=novalue" "" "device_id=px8a1"')).toEqual({
      device_id: "px8a1",
    });
  });

  it("returns an empty object for empty input", () => {
    expect(parseTxtRecords("")).toEqual({});
    expect(parseTxtRecords("   ")).toEqual({});
  });
});

const AVAHI_MULTI_DEVICE = `+;wlan0;IPv4;_skyphone._tcp.local.;Vocalis Pixel 8;_skyphone._tcp.local.
+;wlan0;IPv4;_skyphone._tcp.local.;Vocalis Tablet;_skyphone._tcp.local.
=;wlan0;IPv4;Vocalis Tablet;_skyphone._tcp.local.;local;vocalis-tablet.local;192.168.1.77;8060;"device_id=tab9z" "fp=11223344"
=;wlan0;IPv4;Vocalis Pixel 8;_skyphone._tcp.local.;local;vocalis.local;192.168.1.42;8060;"device_id=px8a1" "fp=aabbccdd"
=;wlan0;IPv6;Vocalis Pixel 8;_skyphone._tcp.local.;local;vocalis.local;fe80::1c9a:2bff:fe04:1234;8060;"device_id=px8a1" "fp=aabbccdd"
`;

describe("parseAvahiBrowseOutput", () => {
  it("selects the IPv4 record whose TXT device_id matches", () => {
    expect(parseAvahiBrowseOutput(AVAHI_MULTI_DEVICE, "px8a1")).toEqual({
      deviceId: "px8a1",
      ipv4: "192.168.1.42",
      port: 8060,
      host: "vocalis.local",
      txtFp: "aabbccdd",
    });
  });

  it("filters out other devices on the same network", () => {
    expect(parseAvahiBrowseOutput(AVAHI_MULTI_DEVICE, "tab9z")).toEqual({
      deviceId: "tab9z",
      ipv4: "192.168.1.77",
      port: 8060,
      host: "vocalis-tablet.local",
      txtFp: "11223344",
    });
  });

  it("returns undefined when no device matches", () => {
    expect(parseAvahiBrowseOutput(AVAHI_MULTI_DEVICE, "unknown-device")).toBeUndefined();
  });

  it("skips IPv6-only and non-IPv4 address lines", () => {
    const output = `=;wlan0;IPv6;Vocalis Pixel 8;_skyphone._tcp.local.;local;vocalis.local;fe80::1;8060;"device_id=px8a1"
=;wlan0;IPv4;Vocalis Pixel 8;_skyphone._tcp.local.;local;vocalis.local;vocalis.local;8060;"device_id=px8a1"
`;
    expect(parseAvahiBrowseOutput(output, "px8a1")).toBeUndefined();
  });

  it("skips malformed or incomplete records", () => {
    const output = `+;wlan0;IPv4;_skyphone._tcp.local.;Vocalis Pixel 8;_skyphone._tcp.local.
=;wlan0;IPv4;too;few;fields
=;wlan0;IPv4;Vocalis Pixel 8;_skyphone._tcp.local.;local;vocalis.local;192.168.1.42;99999;"device_id=px8a1"
=;wlan0;IPv4;Vocalis Pixel 8;_skyphone._tcp.local.;local;vocalis.local;192.168.1.42;8060;"device_id=px8a1"
`;
    expect(parseAvahiBrowseOutput(output, "px8a1")?.port).toBe(8060);
  });

  it("returns an endpoint without txtFp when the TXT record has no fp", () => {
    const output =
      '=;wlan0;IPv4;Vocalis Pixel 8;_skyphone._tcp.local.;local;vocalis.local;192.168.1.42;8060;"device_id=px8a1"\n';
    const parsed = parseAvahiBrowseOutput(output, "px8a1");
    expect(parsed).toEqual({
      deviceId: "px8a1",
      ipv4: "192.168.1.42",
      port: 8060,
      host: "vocalis.local",
    });
    expect(parsed && "txtFp" in parsed).toBe(false);
  });

  it("handles CRLF line endings", () => {
    const output = AVAHI_MULTI_DEVICE.replace(/\n/g, "\r\n");
    expect(parseAvahiBrowseOutput(output, "px8a1")?.ipv4).toBe("192.168.1.42");
  });

  it("matches Vocalis gateway TXT records using the short id= key", () => {
    const output =
      '=;wlan0;IPv4;vocalis;_skyphone._tcp;local;vocalis.local;192.168.1.140;8060;"id=912eb497b3282d1c6d2655874570eb27" "fp=28a563b8591ab630" "paired=1" "v=1"\n';
    expect(parseAvahiBrowseOutput(output, "912eb497b3282d1c6d2655874570eb27")).toEqual({
      deviceId: "912eb497b3282d1c6d2655874570eb27",
      ipv4: "192.168.1.140",
      port: 8060,
      host: "vocalis.local",
      txtFp: "28a563b8591ab630",
    });
  });
});

const DNS_SD_BROWSE = `Browsing for _skyphone._tcp.local.
DATE: ---Fri 18 Dec 2026---
 7:31:02.123  ...STARTING...
Timestamp     A/R    Flags  if Domain               Service Type         Instance Name
 7:31:02.456  Add        3  14 local.               _skyphone._tcp.      Vocalis Pixel 8
 7:31:02.789  Add        3  14 local.               _skyphone._tcp.      Vocalis Tablet
 7:31:03.012  Add        3  14 local.               _skyphone._tcp.      Vocalis Pixel 8
`;

describe("parseDnsSdBrowseInstances", () => {
  it("extracts instance names from dns-sd browse output", () => {
    expect(parseDnsSdBrowseInstances(DNS_SD_BROWSE)).toEqual(["Vocalis Pixel 8", "Vocalis Tablet"]);
  });

  it("ignores header, STARTING, and Rmv lines", () => {
    const output = `Browsing for _skyphone._tcp.local.
DATE: ---Fri 18 Dec 2026---
 7:31:02.123  ...STARTING...
 7:31:09.123  Rmv        0  14 local.               _skyphone._tcp.      Vocalis Pixel 8
 7:31:10.123  Add        3  14 local.               _skyphone._tcp.      Vocalis Tablet
`;
    expect(parseDnsSdBrowseInstances(output)).toEqual(["Vocalis Tablet"]);
  });

  it("returns an empty list when the service is absent", () => {
    expect(parseDnsSdBrowseInstances("Browsing for _skyphone._tcp.local.\n")).toEqual([]);
  });
});

const DNS_SD_LOOKUP = `Lookup Vocalis Pixel 8._skyphone._tcp.local.
DATE: ---Fri 18 Dec 2026---
 7:31:05.100  ...STARTING...
 7:31:05.250  Vocalis Pixel 8._skyphone._tcp.local. can be reached at vocalis.local.:8060 (interface 14)
 device_id=px8a1 fp=aabbccdd
`;

describe("parseDnsSdLookupOutput", () => {
  it("parses host, port, and TXT records from dns-sd lookup output", () => {
    expect(parseDnsSdLookupOutput(DNS_SD_LOOKUP)).toEqual({
      host: "vocalis.local",
      port: 8060,
      txt: { device_id: "px8a1", fp: "aabbccdd" },
    });
  });

  it("parses a different device instance without mixing TXT", () => {
    const output = `Lookup Vocalis Tablet._skyphone._tcp.local.
 7:31:05.250  Vocalis Tablet._skyphone._tcp.local. can be reached at vocalis-tablet.local.:8123 (interface 14)
 device_id=tab9z fp=11223344
`;
    expect(parseDnsSdLookupOutput(output)).toEqual({
      host: "vocalis-tablet.local",
      port: 8123,
      txt: { device_id: "tab9z", fp: "11223344" },
    });
  });

  it("handles TXT records without an fp token", () => {
    const output = ` 7:31:05.250  Vocalis Pixel 8._skyphone._tcp.local. can be reached at vocalis.local.:8060 (interface 14)
 device_id=px8a1
`;
    expect(parseDnsSdLookupOutput(output)?.txt).toEqual({ device_id: "px8a1" });
  });

  it("parses real Vocalis gateway TXT records using id= without device_id=", () => {
    const output = `Lookup vocalis._skyphone._tcp.local.
11:02:54.203  vocalis._skyphone._tcp.local. can be reached at vocalis.local.:8060 (interface 15)
 id=912eb497b3282d1c6d2655874570eb27 paired=1 setup=0 v=1
`;
    expect(parseDnsSdLookupOutput(output)).toEqual({
      host: "vocalis.local",
      port: 8060,
      txt: {
        id: "912eb497b3282d1c6d2655874570eb27",
        paired: "1",
        setup: "0",
        v: "1",
      },
    });
  });

  it("returns null when the instance never resolves to a host", () => {
    expect(
      parseDnsSdLookupOutput("Lookup Vocalis Pixel 8._skyphone._tcp.local.\n ...STARTING...\n"),
    ).toBeNull();
  });

  it("keeps the default port when the reach line has no valid port", () => {
    const output = ` 7:31:05.250  Vocalis Pixel 8._skyphone._tcp.local. can be reached at vocalis.local.:0 (interface 14)
 device_id=px8a1
`;
    expect(parseDnsSdLookupOutput(output)).toEqual({
      host: "vocalis.local",
      port: 8060,
      txt: { device_id: "px8a1" },
    });
  });
});

const DNS_SD_ADDRESS = `Timestamp     A/R    Flags         IF  Hostname                 Address                                      TTL
 7:31:06.200  Add  40000003         14  vocalis.local.           192.168.1.42                                 120
`;

describe("parseDnsSdAddressOutput", () => {
  it("returns the first IPv4 address in dns-sd -G output", () => {
    expect(parseDnsSdAddressOutput(DNS_SD_ADDRESS)).toBe("192.168.1.42");
  });

  it("picks the IPv4 address out of a mixed v4/v6 listing", () => {
    const output = `Timestamp     A/R    Flags         IF  Hostname                 Address                                      TTL
 7:31:06.100  Add  40000002         14  vocalis.local.           fe80::1c9a:2bff:fe04:1234                    120
 7:31:06.200  Add  40000003         14  vocalis.local.           192.168.1.42                                 120
 7:31:06.300  Add  40000003         14  vocalis.local.           192.168.1.43                                 120
`;
    expect(parseDnsSdAddressOutput(output)).toBe("192.168.1.42");
  });

  it("returns undefined when no IPv4 address is present", () => {
    expect(
      parseDnsSdAddressOutput(` 7:31:06.100  Add  40000002  14  vocalis.local.  fe80::1  120\n`),
    ).toBeUndefined();
    expect(parseDnsSdAddressOutput("")).toBeUndefined();
  });
});

describe("lookupIpv4WithBudget", () => {
  it("returns undefined when timeout budget expires without hanging", async () => {
    const startedAt = Date.now();
    const result = await lookupIpv4WithBudget(
      "vocalis.local",
      30,
      undefined,
      () => new Promise<{ address: string }>(() => {}),
    );
    expect(result).toBeUndefined();
    expect(Date.now() - startedAt).toBeLessThan(500);
  });

  it("rejects immediately when the discovery signal aborts", async () => {
    const controller = new AbortController();
    const promise = lookupIpv4WithBudget(
      "vocalis.local",
      5_000,
      controller.signal,
      () => new Promise<{ address: string }>(() => {}),
    );
    setTimeout(() => controller.abort(), 15);
    await expect(promise).rejects.toThrow("Vocalis discovery aborted");
  });

  it("returns a valid IPv4 address and filters 0.0.0.0 / 255.255.255.255", async () => {
    expect(
      await lookupIpv4WithBudget("vocalis.local", 500, undefined, async () => ({
        address: "192.168.1.140",
      })),
    ).toBe("192.168.1.140");
    expect(
      await lookupIpv4WithBudget("vocalis.local", 500, undefined, async () => ({
        address: "0.0.0.0",
      })),
    ).toBeUndefined();
  });
});
