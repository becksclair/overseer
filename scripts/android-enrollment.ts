import { androidEnrollmentQrSchema } from "../packages/protocol/src/index.ts";

const [origin, ...labelParts] = process.argv.slice(2);
const displayName = labelParts.join(" ").trim() || "Bex's Android";
const token = process.env.OVERSEER_CONTROL_TOKEN;
const outputPath = process.env.OVERSEER_ENROLLMENT_QR_OUTPUT;
if (!origin || !token) {
  console.error(
    "Usage: OVERSEER_CONTROL_TOKEN=... bun run android:enroll:qr https://host.tailnet.ts [device label]",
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
const payload = androidEnrollmentQrSchema.parse(JSON.parse(String(result.payload)));
const encoder = Bun.spawn(
  outputPath
    ? ["qrencode", "-t", "PNG", "-s", "10", "-m", "4", "-o", outputPath]
    : ["qrencode", "-t", "UTF8", "-o", "-"],
  {
    stdin: "pipe",
    stdout: "inherit",
    stderr: "inherit",
  },
);
encoder.stdin.write(JSON.stringify(payload));
encoder.stdin.end();
if ((await encoder.exited) !== 0) throw new Error("qrencode failed");
if (outputPath) console.log(`Enrollment QR image: ${outputPath}`);
console.log(`Enrollment QR expires at ${payload.expiresAt}`);
