import { randomInt } from "node:crypto";
import {
  androidEnrollmentQrSchema,
  androidEnrollmentTicketRequestSchema,
} from "@overseer/protocol";

export type EnrollmentQrCliOptions = {
  origin?: string;
  displayName: string;
};

/** Parse the daemon's local QR convenience flag without starting the server. */
export function parseEnrollmentQrArgs(argv: readonly string[]): EnrollmentQrCliOptions | undefined {
  if (argv.length === 0) return undefined;
  if (argv[0] !== "--qr") {
    throw new Error("Usage: overseerd --qr [https://host.tailnet.ts/] [device label]");
  }
  const first = argv[1];
  const origin = first?.includes("://") ? canonicalEnrollmentOrigin(first) : undefined;
  const labelParts = origin ? argv.slice(2) : argv.slice(1);
  return { origin, displayName: labelParts.join(" ").trim() || generatedEnrollmentLabel() };
}

export function canonicalEnrollmentOrigin(value: string): string {
  const url = new URL(value);
  if (url.username || url.password)
    throw new Error("Android enrollment origin cannot contain userinfo");
  url.pathname = "/";
  url.search = "";
  url.hash = "";
  return androidEnrollmentTicketRequestSchema.parse({
    origin: url.toString(),
    displayName: "Android device",
  }).origin;
}

export function enrollmentTicketRequest(origin: string, displayName: string) {
  return androidEnrollmentTicketRequestSchema.parse({
    origin: canonicalEnrollmentOrigin(origin),
    displayName,
  });
}

const ADJECTIVES = ["Cobalt", "Copper", "Crimson", "Golden", "Indigo", "Silver"];
const NOUNS = ["Badger", "Comet", "Falcon", "Maple", "Otter", "Panda"];

export function generatedEnrollmentLabel(): string {
  return `${ADJECTIVES[randomInt(ADJECTIVES.length)]} ${NOUNS[randomInt(NOUNS.length)]}`;
}

export function enrollmentOriginFromTailscaleStatus(
  tailscaleStatus: unknown,
  serveStatus: unknown,
  daemonHost: string,
  daemonPort: number,
): string | undefined {
  if (
    !tailscaleStatus ||
    typeof tailscaleStatus !== "object" ||
    !serveStatus ||
    typeof serveStatus !== "object"
  )
    return undefined;
  const identity = tailscaleStatus as { Self?: { DNSName?: unknown } };
  const routes = serveStatus as { Web?: unknown };
  const dnsName =
    typeof identity.Self?.DNSName === "string" ? identity.Self.DNSName.replace(/\.$/, "") : "";
  if (!dnsName || !routes.Web || typeof routes.Web !== "object") return undefined;
  const target = `http://${daemonHost}:${daemonPort}`;
  const matches: string[] = [];
  for (const [authority, config] of Object.entries(routes.Web as Record<string, unknown>)) {
    const handlers =
      config && typeof config === "object"
        ? (config as { Handlers?: unknown }).Handlers
        : undefined;
    const rootHandler =
      handlers && typeof handlers === "object"
        ? (handlers as Record<string, unknown>)["/"]
        : undefined;
    if (
      rootHandler &&
      typeof rootHandler === "object" &&
      (rootHandler as { Proxy?: unknown }).Proxy === target
    ) {
      const url = new URL(`https://${authority}`);
      if (url.hostname !== dnsName) return undefined;
      matches.push(url.toString());
    }
  }
  const match = matches[0];
  return matches.length === 1 && match ? canonicalEnrollmentOrigin(match) : undefined;
}

export async function detectEnrollmentOrigin(
  daemonHost: string,
  daemonPort: number,
): Promise<string> {
  const processes = (() => {
    try {
      return [
        Bun.spawn(["tailscale", "status", "--json"], { stdout: "pipe", stderr: "inherit" }),
        Bun.spawn(["tailscale", "serve", "status", "--json"], {
          stdout: "pipe",
          stderr: "inherit",
        }),
      ] as const;
    } catch {
      throw new Error(
        "Cannot run Tailscale Serve status; pass an origin to --qr or set OVERSEER_PUBLIC_ORIGIN",
      );
    }
  })();
  let tailscaleStatus: unknown;
  let serveStatus: unknown;
  try {
    [tailscaleStatus, serveStatus] = await Promise.all(
      processes.map(async (process) => JSON.parse(await new Response(process.stdout).text())),
    );
  } catch {
    await Promise.all(processes.map((process) => process.exited));
    throw new Error(
      "Cannot read Tailscale Serve status; pass an origin to --qr or set OVERSEER_PUBLIC_ORIGIN",
    );
  }
  const exits = await Promise.all(processes.map((process) => process.exited));
  if (exits.some((exit) => exit !== 0))
    throw new Error(
      "Cannot read Tailscale Serve status; pass an origin to --qr or set OVERSEER_PUBLIC_ORIGIN",
    );
  const origin = enrollmentOriginFromTailscaleStatus(
    tailscaleStatus,
    serveStatus,
    daemonHost,
    daemonPort,
  );
  if (!origin)
    throw new Error(
      "Cannot determine a unique Tailscale HTTPS origin; pass one to --qr or set OVERSEER_PUBLIC_ORIGIN",
    );
  return origin;
}

export function enrollmentQrEncodeCommand(outputPath?: string): string[] {
  return outputPath
    ? ["qrencode", "-t", "PNG", "-s", "10", "-m", "4", "-o", outputPath]
    : ["qrencode", "-t", "UTF8", "-o", "-"];
}

export async function renderEnrollmentQr(
  payload: string,
  outputPath = process.env.OVERSEER_ENROLLMENT_QR_OUTPUT,
): Promise<void> {
  const qrPayload = androidEnrollmentQrSchema.parse(JSON.parse(payload));
  const encoder = Bun.spawn(enrollmentQrEncodeCommand(outputPath), {
    stdin: "pipe",
    stdout: "inherit",
    stderr: "inherit",
  });
  encoder.stdin.write(JSON.stringify(qrPayload));
  encoder.stdin.end();
  if ((await encoder.exited) !== 0) throw new Error("qrencode failed");
  if (outputPath) console.log(`Enrollment QR image: ${outputPath}`);
  console.log(`Enrollment QR expires at ${qrPayload.expiresAt}`);
}
