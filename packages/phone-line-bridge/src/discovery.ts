import { spawn } from "node:child_process";
import { lookup as dnsLookup } from "node:dns/promises";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { VOCALIS_DEFAULT_PORT } from "./protocol.ts";

export type DiscoveredVocalisEndpoint = {
  deviceId: string;
  ipv4: string;
  port: number;
  host?: string;
  txtFp?: string;
};

export interface VocalisDiscoveryAdapter {
  discover(deviceId: string, signal?: AbortSignal): Promise<DiscoveredVocalisEndpoint>;
}

export type CachedIpv4Entry = {
  deviceId: string;
  ipv4: string;
  port: number;
  host?: string;
  cachedAtMs: number;
  expiresAtMs: number;
};

export type ResolvedVocalisEndpoint = DiscoveredVocalisEndpoint & {
  fromCache: boolean;
};

const IPV4_OCTET = /^(?:0|[1-9]\d{0,2})$/;

export function isValidIpv4(value: string): boolean {
  const parts = value.trim().split(".");
  if (parts.length !== 4) return false;
  return parts.every((part) => {
    if (!IPV4_OCTET.test(part)) return false;
    const n = Number(part);
    return Number.isInteger(n) && n >= 0 && n <= 255;
  });
}

export const DEFAULT_IPV4_CACHE_TTL_MS = 10 * 60 * 1000;

export type Ipv4EndpointCacheOptions = {
  ttlMs?: number;
  cacheFilePath?: string;
  now?: () => number;
};

/**
 * Caches Vocalis's last verified IPv4 address with a TTL to bypass multi-second mDNS lookups.
 * Always paired with strict TLS 1.3 SNI `vocalis.local` and SPKI SHA-256 pinning.
 */
export class Ipv4EndpointCache {
  private readonly ttlMs: number;
  private readonly cacheFilePath?: string;
  private readonly now: () => number;
  private readonly entries = new Map<string, CachedIpv4Entry>();

  constructor(options: Ipv4EndpointCacheOptions = {}) {
    this.ttlMs = options.ttlMs ?? DEFAULT_IPV4_CACHE_TTL_MS;
    this.cacheFilePath = options.cacheFilePath;
    this.now = options.now ?? (() => Date.now());
    this.loadBestEffort();
  }

  get(deviceId: string): CachedIpv4Entry | undefined {
    const entry = this.entries.get(deviceId);
    if (!entry) return undefined;
    if (this.now() >= entry.expiresAtMs || !isValidIpv4(entry.ipv4)) {
      this.entries.delete(deviceId);
      return undefined;
    }
    return entry;
  }

  set(endpoint: DiscoveredVocalisEndpoint): CachedIpv4Entry {
    if (!isValidIpv4(endpoint.ipv4)) {
      throw new Error(`Refusing to cache non-IPv4 address: ${endpoint.ipv4}`);
    }
    if (!Number.isInteger(endpoint.port) || endpoint.port < 1 || endpoint.port > 65535) {
      throw new Error(`Refusing to cache invalid port: ${endpoint.port}`);
    }
    const nowMs = this.now();
    const entry: CachedIpv4Entry = {
      deviceId: endpoint.deviceId,
      ipv4: endpoint.ipv4.trim(),
      port: endpoint.port,
      ...(endpoint.host ? { host: endpoint.host } : {}),
      cachedAtMs: nowMs,
      expiresAtMs: nowMs + this.ttlMs,
    };
    this.entries.set(endpoint.deviceId, entry);
    this.persistBestEffort();
    return entry;
  }

  invalidate(deviceId: string): boolean {
    const deleted = this.entries.delete(deviceId);
    if (deleted) this.persistBestEffort();
    return deleted;
  }

  private loadBestEffort(): void {
    if (!this.cacheFilePath) return;
    try {
      const raw = readFileSync(this.cacheFilePath, "utf8");
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return;
      const nowMs = this.now();
      for (const [deviceId, value] of Object.entries(parsed)) {
        if (typeof value !== "object" || value === null || Array.isArray(value)) continue;
        const record = value as Record<string, unknown>;
        if (
          typeof record.ipv4 === "string" &&
          isValidIpv4(record.ipv4) &&
          typeof record.port === "number" &&
          Number.isInteger(record.port) &&
          record.port >= 1 &&
          record.port <= 65535 &&
          typeof record.cachedAtMs === "number" &&
          typeof record.expiresAtMs === "number" &&
          record.expiresAtMs > nowMs
        ) {
          this.entries.set(deviceId, {
            deviceId,
            ipv4: record.ipv4,
            port: record.port,
            ...(typeof record.host === "string" && record.host ? { host: record.host } : {}),
            cachedAtMs: record.cachedAtMs,
            expiresAtMs: record.expiresAtMs,
          });
        }
      }
    } catch {
      // Best-effort cache: missing or corrupt files fall back to live discovery.
    }
  }

  private persistBestEffort(): void {
    if (!this.cacheFilePath) return;
    try {
      mkdirSync(dirname(this.cacheFilePath), { recursive: true, mode: 0o700 });
      const payload: Record<string, CachedIpv4Entry> = {};
      for (const [deviceId, entry] of this.entries.entries()) {
        payload[deviceId] = entry;
      }
      const tempPath = `${this.cacheFilePath}.${process.pid}.${Math.random().toString(16).slice(2)}.tmp`;
      writeFileSync(tempPath, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600 });
      renameSync(tempPath, this.cacheFilePath);
    } catch {
      // Cache persistence is strictly best-effort.
    }
  }
}

export async function resolveVocalisEndpoint(options: {
  deviceId: string;
  cache?: Ipv4EndpointCache;
  discovery: VocalisDiscoveryAdapter;
  forceFresh?: boolean;
  /**
   * When false (recommended for TLS clients), newly discovered endpoints are NOT written to cache
   * until the caller verifies TLS 1.3 + SPKI SHA-256 pinning, preventing unauthenticated mDNS cache
   * poisoning.
   */
  cacheUnverified?: boolean;
  signal?: AbortSignal;
}): Promise<ResolvedVocalisEndpoint> {
  if (!options.forceFresh && options.cache) {
    const cached = options.cache.get(options.deviceId);
    if (cached) {
      return {
        deviceId: cached.deviceId,
        ipv4: cached.ipv4,
        port: cached.port,
        ...(cached.host ? { host: cached.host } : {}),
        fromCache: true,
      };
    }
  }

  const discovered = await options.discovery.discover(options.deviceId, options.signal);
  if (discovered.deviceId !== options.deviceId) {
    throw new Error(
      `Discovered device_id "${discovered.deviceId}" does not match expected "${options.deviceId}"`,
    );
  }
  if (!isValidIpv4(discovered.ipv4)) {
    throw new Error(`Discovery returned invalid IPv4 address "${discovered.ipv4}"`);
  }
  if (options.cacheUnverified === true) {
    options.cache?.set(discovered);
  }
  return {
    ...discovered,
    fromCache: false,
  };
}

/**
 * Parses mDNS TXT tokens like `"device_id=abc123" "fp=deadbeef"` or space-separated `k=v` pairs.
 */
export function parseTxtRecords(raw: string): Record<string, string> {
  const result: Record<string, string> = {};
  const tokenPattern = /"([^"]*)"|(\S+)/g;
  for (const match of raw.matchAll(tokenPattern)) {
    const token = match[1] ?? match[2] ?? "";
    const eq = token.indexOf("=");
    if (eq <= 0) continue;
    const key = token.slice(0, eq).trim();
    const value = token.slice(eq + 1).trim();
    if (key) result[key] = value;
  }
  return result;
}

/**
 * Parses `avahi-browse -rtpk _skyphone._tcp` parsable output and selects the IPv4 entry whose
 * TXT `device_id` matches `deviceId`.
 */
export function parseAvahiBrowseOutput(
  stdout: string,
  deviceId: string,
): DiscoveredVocalisEndpoint | undefined {
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line.startsWith("=")) continue;
    const fields = line.split(";");
    if (fields.length < 10) continue;
    const protocol = fields[2];
    const host = fields[6];
    const address = fields[7];
    const portStr = fields[8];
    const txtRaw = fields.slice(9).join(";");
    if (protocol !== "IPv4" || !address || !isValidIpv4(address)) continue;
    const port = Number(portStr);
    if (!Number.isInteger(port) || port < 1 || port > 65535) continue;
    const txt = parseTxtRecords(txtRaw);
    const advertisedDeviceId = txt.device_id ?? txt.id;
    if (advertisedDeviceId !== deviceId) continue;
    return {
      deviceId,
      ipv4: address,
      port,
      ...(host ? { host } : {}),
      ...(txt.fp ? { txtFp: txt.fp } : {}),
    };
  }
  return undefined;
}

/**
 * Parses instance names from `dns-sd -B _skyphone._tcp local.` output.
 */
export function parseDnsSdBrowseInstances(stdout: string): string[] {
  const instances = new Set<string>();
  for (const rawLine of stdout.split(/\r?\n/)) {
    const match = /\bAdd\s+\d+\s+\d+\s+\S+\s+_skyphone\._tcp\.?\s+(.+)$/.exec(rawLine.trim());
    const name = match?.[1]?.trim();
    if (name) instances.add(name);
  }
  return [...instances];
}

/**
 * Parses one `dns-sd -L <instance> _skyphone._tcp local.` output block.
 */
export function parseDnsSdLookupOutput(stdout: string): {
  host: string;
  port: number;
  txt: Record<string, string>;
} | null {
  let host: string | undefined;
  let port: number = VOCALIS_DEFAULT_PORT;
  const txt: Record<string, string> = {};

  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    const reach = /can be reached at\s+([^\s:]+):(\d+)/i.exec(line);
    if (reach?.[1] && reach[2]) {
      host = reach[1].replace(/\.$/, "");
      const parsedPort = Number(reach[2]);
      if (Number.isInteger(parsedPort) && parsedPort >= 1 && parsedPort <= 65535) {
        port = parsedPort;
      }
      continue;
    }
    if (line.includes("device_id=") || /\bid=/.test(line) || line.includes("fp=")) {
      Object.assign(txt, parseTxtRecords(line));
    }
  }

  if (!host) return null;
  return { host, port, txt };
}

/**
 * Parses an IPv4 address from `dns-sd -G v4 <host>` output, ignoring `Rmv`, `No Such Record`,
 * `0.0.0.0`, and `255.255.255.255`.
 */
export function parseDnsSdAddressOutput(stdout: string): string | undefined {
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || /No Such Record/i.test(line) || /\bRmv\b/.test(line)) continue;
    const tokens = line.split(/\s+/);
    for (const token of tokens) {
      if (isValidIpv4(token) && token !== "0.0.0.0" && token !== "255.255.255.255") {
        return token;
      }
    }
  }
  return undefined;
}

const MAX_MDNS_STDOUT_BYTES = 256 * 1024;
const MAX_MDNS_INSTANCES = 16;

function collectCommandOutput(
  command: string,
  args: string[],
  timeoutMs: number,
  signal?: AbortSignal,
  stopWhen?: (output: string) => boolean,
): Promise<string> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error("Vocalis discovery aborted"));
      return;
    }
    const child = spawn(command, args, { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stdoutBytes = 0;
    let settled = false;

    const finish = (err?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      try {
        child.kill("SIGTERM");
      } catch {
        // Ignore kill races when the helper already exited.
      }
      if (err) reject(err);
      else resolve(stdout);
    };

    const onAbort = () => finish(new Error("Vocalis discovery aborted"));
    signal?.addEventListener("abort", onAbort, { once: true });

    const timer = setTimeout(() => finish(), timeoutMs);
    timer.unref?.();

    child.stdout.on("data", (chunk: Buffer) => {
      stdoutBytes += chunk.byteLength;
      if (stdoutBytes > MAX_MDNS_STDOUT_BYTES) {
        finish();
        return;
      }
      stdout += chunk.toString("utf8");
      if (stopWhen?.(stdout)) {
        finish();
      }
    });
    child.on("error", (error) => finish(error));
    child.on("close", () => finish());
  });
}

export async function lookupIpv4WithBudget(
  host: string,
  timeoutMs: number,
  signal?: AbortSignal,
  lookupFn: (hostname: string, options: { family: 4 }) => Promise<{ address: string }> = dnsLookup,
): Promise<string | undefined> {
  if (signal?.aborted) {
    throw new Error("Vocalis discovery aborted");
  }
  if (timeoutMs <= 0) return undefined;

  return await new Promise<string | undefined>((resolve, reject) => {
    let settled = false;
    const finish = (err?: Error, value?: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      if (err) reject(err);
      else resolve(value);
    };
    const onAbort = () => finish(new Error("Vocalis discovery aborted"));
    signal?.addEventListener("abort", onAbort, { once: true });
    const timer = setTimeout(() => finish(undefined, undefined), timeoutMs);
    timer.unref?.();

    lookupFn(host, { family: 4 })
      .then((resolved) => {
        if (
          isValidIpv4(resolved.address) &&
          resolved.address !== "0.0.0.0" &&
          resolved.address !== "255.255.255.255"
        ) {
          finish(undefined, resolved.address);
        } else {
          finish(undefined, undefined);
        }
      })
      .catch(() => {
        finish(undefined, undefined);
      });
  });
}

export type SystemMdnsDiscoveryOptions = {
  platform?: NodeJS.Platform;
  timeoutMs?: number;
};

/**
 * Real OS mDNS discovery adapter for `_skyphone._tcp.local.` using `dns-sd` on macOS and
 * `avahi-browse` on Linux. Matches strictly on TXT `device_id`.
 */
export function createSystemMdnsDiscoveryAdapter(
  options: SystemMdnsDiscoveryOptions = {},
): VocalisDiscoveryAdapter {
  const platform = options.platform ?? process.platform;
  const timeoutMs = options.timeoutMs ?? 4_000;

  return {
    async discover(deviceId: string, signal?: AbortSignal): Promise<DiscoveredVocalisEndpoint> {
      if (!deviceId.trim()) {
        throw new Error("Vocalis device_id is required for mDNS discovery");
      }

      if (platform === "darwin") {
        const deadline = Date.now() + timeoutMs;
        const remaining = () => Math.max(200, deadline - Date.now());
        const browseOut = await collectCommandOutput(
          "dns-sd",
          ["-B", "_skyphone._tcp", "local."],
          Math.min(remaining(), 1_500),
          signal,
        );
        const instances = parseDnsSdBrowseInstances(browseOut).slice(0, MAX_MDNS_INSTANCES);
        for (const instance of instances) {
          if (Date.now() >= deadline) break;
          const lookupOut = await collectCommandOutput(
            "dns-sd",
            ["-L", instance, "_skyphone._tcp", "local."],
            Math.min(remaining(), 1_500),
            signal,
            (out) =>
              out.includes("can be reached at") &&
              (out.includes("device_id=") || /\bid=/.test(out)),
          );
          const lookup = parseDnsSdLookupOutput(lookupOut);
          const advertisedDeviceId = lookup?.txt.device_id ?? lookup?.txt.id;
          if (!lookup || advertisedDeviceId !== deviceId) continue;
          const addrOut = await collectCommandOutput(
            "dns-sd",
            ["-G", "v4", lookup.host],
            Math.min(remaining(), 1_500),
            signal,
            (out) => parseDnsSdAddressOutput(out) !== undefined,
          );
          let ipv4 = parseDnsSdAddressOutput(addrOut);
          if (!ipv4) {
            const fallbackBudgetMs = deadline - Date.now();
            if (fallbackBudgetMs > 0) {
              ipv4 = await lookupIpv4WithBudget(lookup.host, fallbackBudgetMs, signal);
            }
          }
          if (!ipv4) continue;
          return {
            deviceId,
            ipv4,
            port: lookup.port,
            host: lookup.host,
            ...(lookup.txt.fp ? { txtFp: lookup.txt.fp } : {}),
          };
        }
        throw new Error(`No _skyphone._tcp.local. service found matching device_id "${deviceId}"`);
      }

      const avahiOut = await collectCommandOutput(
        "avahi-browse",
        ["-rtpk", "_skyphone._tcp"],
        timeoutMs,
        signal,
        (out) => parseAvahiBrowseOutput(out, deviceId) !== undefined,
      );
      const found = parseAvahiBrowseOutput(avahiOut, deviceId);
      if (!found) {
        throw new Error(`No _skyphone._tcp.local. service found matching device_id "${deviceId}"`);
      }
      return found;
    },
  };
}
