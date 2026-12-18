import { createSystemMdnsDiscoveryAdapter, Ipv4EndpointCache } from "./discovery.ts";
import { assertValidBearerToken, assertValidSni, normalizeSpkiSha256 } from "./pinned-tls.ts";
import { VOCALIS_SNI } from "./protocol.ts";
import { VocalisGatewayClient } from "./ws-client.ts";

export type BridgeCliConfig = {
  deviceId: string;
  pinnedSpkiSha256: string;
  bearerToken: string;
  overseerUrl: string;
  ipv4CachePath?: string;
  sni: string;
};

/**
 * Parses standalone worker configuration from environment variables so the phone-line bridge can
 * run outside `overseerd`'s core event loop without exposing secrets in argv.
 */
export function parseBridgeCliEnv(
  env: Record<string, string | undefined> = process.env,
): BridgeCliConfig {
  const deviceId = env.SKYPHONE_VOCALIS_DEVICE_ID?.trim() ?? "";
  const pinnedSpkiSha256 = env.SKYPHONE_VOCALIS_SPKI_SHA256?.trim() ?? "";
  const bearerToken = env.SKYPHONE_VOCALIS_BEARER_TOKEN?.trim() ?? "";
  const overseerUrl = env.OVERSEER_CONTROL_URL?.trim() || "http://127.0.0.1:43123";
  const ipv4CachePath = env.SKYPHONE_VOCALIS_IPV4_CACHE_PATH?.trim() || undefined;
  const sni = env.SKYPHONE_VOCALIS_SNI?.trim() || VOCALIS_SNI;

  if (!deviceId) throw new Error("SKYPHONE_VOCALIS_DEVICE_ID is required");
  if (!pinnedSpkiSha256) throw new Error("SKYPHONE_VOCALIS_SPKI_SHA256 is required");
  if (!bearerToken) throw new Error("SKYPHONE_VOCALIS_BEARER_TOKEN is required");
  normalizeSpkiSha256(pinnedSpkiSha256);
  assertValidBearerToken(bearerToken);
  assertValidSni(sni);

  return {
    deviceId,
    pinnedSpkiSha256,
    bearerToken,
    overseerUrl,
    ...(ipv4CachePath ? { ipv4CachePath } : {}),
    sni,
  };
}

if (import.meta.main) {
  const cfg = parseBridgeCliEnv(process.env);
  const client = new VocalisGatewayClient({
    deviceId: cfg.deviceId,
    pinnedSpkiSha256: cfg.pinnedSpkiSha256,
    bearerToken: cfg.bearerToken,
    sni: cfg.sni,
    discovery: createSystemMdnsDiscoveryAdapter(),
    cache: new Ipv4EndpointCache(cfg.ipv4CachePath ? { cacheFilePath: cfg.ipv4CachePath } : {}),
    listeners: {
      onHello: (hello, info) => {
        console.log(
          JSON.stringify({
            event: info.reconnected ? "vocalis.reconnected" : "vocalis.connected",
            ipv4: info.endpoint.ipv4,
            port: info.endpoint.port,
            fromCache: info.endpoint.fromCache,
            rate: hello.rate,
            channels: hello.channels,
            frameMs: hello.frame_ms,
            usbAudioState: hello.state,
          }),
        );
      },
      onDisconnect: (detail) => {
        console.error(JSON.stringify({ event: "vocalis.disconnected", ...detail }));
      },
      onError: (error) => {
        console.error(JSON.stringify({ event: "vocalis.error", message: error.message }));
      },
    },
  });

  const shutdown = () => {
    client.close();
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);

  await client.connect();
}
