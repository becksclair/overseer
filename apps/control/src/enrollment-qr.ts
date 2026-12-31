import { randomInt } from "node:crypto";
import {
  androidEnrollmentQrSchema,
  androidEnrollmentTicketRequestSchema,
} from "@overseer/protocol";
import QRCode from "qrcode";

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

/** Where phones reach this daemon: through the internet, and through the owner's tailnet. */
export type DaemonAddresses = { internet?: string; tailnet?: string };

export function daemonAddresses(env: Record<string, string | undefined>): DaemonAddresses {
  const { OVERSEER_INTERNET_ORIGIN: internet, OVERSEER_PUBLIC_ORIGIN: tailnet } = env;
  return {
    ...(internet && { internet: canonicalEnrollmentOrigin(internet) }),
    ...(tailnet && { tailnet: canonicalEnrollmentOrigin(tailnet) }),
  };
}

/**
 * The addresses for a phone, the one to use first in front. The phone with the assistant's line is
 * usually in the same network as the daemon, and gets its commands over an event stream, so it uses
 * the tailnet first. Without that address it is told nothing and keeps the one it was paired with.
 */
export function addressesFor(
  { internet, tailnet }: DaemonAddresses,
  hasAssistantsLine: boolean,
): string[] {
  if (hasAssistantsLine && !tailnet) return [];
  const ordered = hasAssistantsLine ? [tailnet, internet] : [internet, tailnet];
  return ordered.filter((address) => address !== undefined);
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

function killSubprocesses(procs: ReadonlyArray<ReturnType<typeof Bun.spawn>>): void {
  for (const proc of procs) {
    if (proc.exitCode !== null) continue;
    try {
      proc.kill("SIGKILL");
    } catch {
      // Process already exited.
    }
  }
}

export async function detectEnrollmentOrigin(
  daemonHost: string,
  daemonPort: number,
  options: {
    quiet?: boolean;
    timeoutMs?: number;
    commands?: readonly [readonly string[], readonly string[]];
  } = {},
): Promise<string> {
  const stderr = options.quiet ? "ignore" : "inherit";
  const [statusCmd, serveCmd] = options.commands ?? [
    ["tailscale", "status", "--json"],
    ["tailscale", "serve", "status", "--json"],
  ];
  let statusProc: ReturnType<typeof Bun.spawn> | undefined;
  let serveProc: ReturnType<typeof Bun.spawn> | undefined;
  try {
    statusProc = Bun.spawn([...statusCmd], { stdout: "pipe", stderr });
    serveProc = Bun.spawn([...serveCmd], { stdout: "pipe", stderr });
  } catch {
    if (statusProc) killSubprocesses([statusProc]);
    if (serveProc) killSubprocesses([serveProc]);
    throw new Error(
      "Cannot run Tailscale Serve status; pass an origin to --qr or set OVERSEER_PUBLIC_ORIGIN",
    );
  }
  const processes = [statusProc, serveProc] as const;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let timedOut = false;
  if (options.timeoutMs && options.timeoutMs > 0) {
    timer = setTimeout(() => {
      timedOut = true;
      killSubprocesses(processes);
    }, options.timeoutMs);
    timer.unref?.();
  }
  let tailscaleStatus: unknown;
  let serveStatus: unknown;
  try {
    [tailscaleStatus, serveStatus] = await Promise.all(
      processes.map(async (process) =>
        JSON.parse(await new Response(process.stdout as ReadableStream<Uint8Array>).text()),
      ),
    );
  } catch {
    killSubprocesses(processes);
    await Promise.all(processes.map((process) => process.exited));
    clearTimeout(timer);
    throw new Error(
      timedOut
        ? "Timed out reading Tailscale Serve status; pass an origin to --qr or set OVERSEER_PUBLIC_ORIGIN"
        : "Cannot read Tailscale Serve status; pass an origin to --qr or set OVERSEER_PUBLIC_ORIGIN",
    );
  }
  const exits = await Promise.all(processes.map((process) => process.exited));
  clearTimeout(timer);
  if (timedOut || exits.some((exit) => exit !== 0))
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

export async function renderEnrollmentQr(
  payload: string,
  outputPath = process.env.OVERSEER_ENROLLMENT_QR_OUTPUT,
): Promise<void> {
  const qrPayload = androidEnrollmentQrSchema.parse(JSON.parse(payload));
  const encoded = JSON.stringify(qrPayload);
  if (outputPath) {
    await QRCode.toFile(outputPath, encoded, { type: "png", scale: 10, margin: 4 });
    console.log(`Enrollment QR image: ${outputPath}`);
  } else {
    process.stdout.write(await enrollmentQrUtf8(encoded));
  }
  console.log(`Enrollment QR expires at ${qrPayload.expiresAt}`);
}

export async function enrollmentQrUtf8(payload: string): Promise<string> {
  const parsed = androidEnrollmentQrSchema.parse(JSON.parse(payload));
  return QRCode.toString(JSON.stringify(parsed), { type: "utf8" });
}
