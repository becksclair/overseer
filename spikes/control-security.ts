import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const directory = mkdtempSync(join(tmpdir(), "overseer-control-security-"));
const database = new Database(join(directory, "pairing.sqlite"), { create: true, strict: true });
database.exec(`
  CREATE TABLE pairing_codes (
    code_hash TEXT PRIMARY KEY,
    expires_at INTEGER NOT NULL,
    consumed_at INTEGER
  ) STRICT;
  CREATE TABLE devices (
    device_id TEXT PRIMARY KEY,
    token_hash TEXT NOT NULL UNIQUE,
    paired_at INTEGER NOT NULL,
    revoked_at INTEGER
  ) STRICT;
`);

const hash = (value: string) => new Bun.CryptoHasher("sha256").update(value).digest("hex");
const pairingCode = crypto.randomUUID();
database
  .query("INSERT INTO pairing_codes VALUES (?, ?, NULL)")
  .run(hash(pairingCode), Date.now() + 60_000);

const allowedOrigin = "https://overseer.tailnet.invalid";
const server = Bun.serve<{ deviceId: string }>({
  hostname: "127.0.0.1",
  port: 0,
  fetch(request, bunServer) {
    const url = new URL(request.url);
    if (url.pathname === "/pair" && request.method === "POST") {
      return request.json().then((body: unknown) => {
        const code =
          typeof body === "object" && body !== null && "code" in body ? String(body.code) : "";
        const row = database
          .query<{ expires_at: number; consumed_at: number | null }, [string]>(`
          SELECT expires_at, consumed_at FROM pairing_codes WHERE code_hash = ?
        `)
          .get(hash(code));
        if (row === null || row.consumed_at !== null || row.expires_at < Date.now())
          return new Response("invalid", { status: 401 });
        const token = `${crypto.randomUUID()}${crypto.randomUUID()}`;
        const deviceId = crypto.randomUUID();
        database.exec("BEGIN IMMEDIATE");
        try {
          database
            .query(
              "UPDATE pairing_codes SET consumed_at = ? WHERE code_hash = ? AND consumed_at IS NULL",
            )
            .run(Date.now(), hash(code));
          database
            .query("INSERT INTO devices VALUES (?, ?, ?, NULL)")
            .run(deviceId, hash(token), Date.now());
          database.exec("COMMIT");
        } catch (error) {
          database.exec("ROLLBACK");
          throw error;
        }
        return Response.json({ deviceId, token });
      });
    }
    if (url.pathname !== "/control") return new Response("not found", { status: 404 });
    if (request.headers.get("origin") !== allowedOrigin)
      return new Response("origin rejected", { status: 403 });
    const bearer = request.headers.get("authorization")?.replace(/^Bearer /, "") ?? "";
    const device = database
      .query<{ device_id: string }, [string]>(`
      SELECT device_id FROM devices WHERE token_hash = ? AND revoked_at IS NULL
    `)
      .get(hash(bearer));
    if (device === null) return new Response("unauthorized", { status: 401 });
    if (!bunServer.upgrade(request, { data: { deviceId: device.device_id } }))
      return new Response("upgrade failed", { status: 400 });
  },
  websocket: {
    message(socket, message) {
      socket.send(
        JSON.stringify({ accepted: message === "probe", deviceId: socket.data.deviceId }),
      );
    },
  },
});

const base = `http://127.0.0.1:${server.port}`;
const pairing = await fetch(`${base}/pair`, {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ code: pairingCode }),
});
if (!pairing.ok) throw new Error(`Pairing failed: ${pairing.status}`);
const credentials = (await pairing.json()) as { deviceId: string; token: string };
const reusedCode = await fetch(`${base}/pair`, {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ code: pairingCode }),
});
const unauthorized = await fetch(`${base}/control`, { headers: { origin: allowedOrigin } });
const badOrigin = await fetch(`${base}/control`, {
  headers: { origin: "https://attacker.invalid", authorization: `Bearer ${credentials.token}` },
});

async function websocketProbe(token: string): Promise<boolean> {
  return await new Promise((resolve, reject) => {
    const socket = new WebSocket(`ws://127.0.0.1:${server.port}/control`, {
      headers: { origin: allowedOrigin, authorization: `Bearer ${token}` },
    });
    const timeout = setTimeout(() => reject(new Error("WebSocket timeout")), 5_000);
    socket.addEventListener("open", () => socket.send("probe"));
    socket.addEventListener("message", (event) => {
      clearTimeout(timeout);
      const response = JSON.parse(String(event.data)) as { accepted: boolean };
      socket.close();
      resolve(response.accepted);
    });
    socket.addEventListener("error", () => {
      clearTimeout(timeout);
      reject(new Error("WebSocket rejected"));
    });
  });
}

const authenticated = await websocketProbe(credentials.token);
database
  .query("UPDATE devices SET revoked_at = ? WHERE device_id = ?")
  .run(Date.now(), credentials.deviceId);
const afterRevocation = await fetch(`${base}/control`, {
  headers: { origin: allowedOrigin, authorization: `Bearer ${credentials.token}` },
});

const result = {
  pass:
    server.hostname === "127.0.0.1" &&
    pairing.status === 200 &&
    reusedCode.status === 401 &&
    unauthorized.status === 401 &&
    badOrigin.status === 403 &&
    authenticated &&
    afterRevocation.status === 401,
  loopbackOnly: server.hostname === "127.0.0.1",
  oneTimePairing: reusedCode.status === 401,
  unauthenticatedRejected: unauthorized.status === 401,
  originRejected: badOrigin.status === 403,
  authenticatedWebSocket: authenticated,
  revokedTokenRejected: afterRevocation.status === 401,
};

console.log(JSON.stringify(result, null, 2));
server.stop(true);
database.close();
rmSync(directory, { recursive: true, force: true });
if (!result.pass) process.exitCode = 1;
