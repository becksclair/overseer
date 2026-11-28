import { readFile } from "node:fs/promises";
import { defaultControlTokenPath } from "../apps/control/src/control-token.ts";
import { controlListener } from "../apps/control/src/daemon-config.ts";
import { renderEnrollmentQr } from "../apps/control/src/enrollment-qr.ts";

async function readControlToken(port?: number): Promise<string> {
  return (await readFile(defaultControlTokenPath(port), "utf8").catch(() => "")).trim();
}

const [origin, ...labelParts] = process.argv.slice(2);
const displayName = labelParts.join(" ").trim() || "Bex's Android";
const port = process.env.OVERSEER_PORT
  ? controlListener({ OVERSEER_PORT: process.env.OVERSEER_PORT }).port
  : undefined;
const token =
  process.env.OVERSEER_CONTROL_TOKEN ||
  (port && (await readControlToken(port))) ||
  (await readControlToken());
const outputPath = process.env.OVERSEER_ENROLLMENT_QR_OUTPUT;
if (!origin || !token) {
  console.error(
    "Usage: bun run android:enroll:qr https://host.tailnet.ts [device label] (set OVERSEER_PORT for a custom local port, or set OVERSEER_CONTROL_TOKEN)",
  );
  process.exit(2);
}

const canonicalOrigin = new URL(origin);
canonicalOrigin.pathname = "/";
canonicalOrigin.search = "";
canonicalOrigin.hash = "";
const response = await fetch(new URL("/v1/android/enrollment-tickets", canonicalOrigin), {
  method: "POST",
  headers: {
    authorization: `Bearer ${token}`,
    "content-type": "application/json",
  },
  body: JSON.stringify({ origin: canonicalOrigin.toString(), displayName }),
});
if (!response.ok) throw new Error(`Enrollment ticket request failed with HTTP ${response.status}`);
const result = (await response.json()) as { payload?: unknown; expiresAt?: unknown };
await renderEnrollmentQr(String(result.payload), outputPath);
