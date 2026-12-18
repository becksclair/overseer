import crypto from "node:crypto";
import tls, { type TLSSocket } from "node:tls";
import { VOCALIS_SNI } from "./protocol.ts";

export class SpkiPinMismatchError extends Error {
  readonly code = "SPKI_MISMATCH" as const;
  readonly expectedSpkiHex: string;
  readonly actualSpkiHex: string | null;

  constructor(expectedSpkiHex: string, actualSpkiHex: string | null, detail?: string) {
    super(
      detail ??
        `Vocalis TLS SPKI SHA-256 pin mismatch (expected ${expectedSpkiHex}, got ${actualSpkiHex ?? "missing certificate"})`,
    );
    this.name = "SpkiPinMismatchError";
    this.expectedSpkiHex = expectedSpkiHex;
    this.actualSpkiHex = actualSpkiHex;
  }
}

export class TlsVersionError extends Error {
  readonly code = "TLS_VERSION_REJECTED" as const;

  constructor(protocol: string | null) {
    super(`Vocalis TLS connection rejected: expected TLSv1.3, got ${protocol ?? "none"}`);
    this.name = "TlsVersionError";
  }
}

const HEX_SHA256_PATTERN = /^[0-9a-f]{64}$/;
const SNI_HOST_PATTERN =
  /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/i;
const HTTP_PATH_PATTERN = /^\/[\x21-\x7e]*$/;
const BEARER_TOKEN_PATTERN = /^[\x21-\x7e]+$/;
const HTTP_HEADER_NAME_PATTERN = /^[!#$%&'*+\-.^_`|~0-9a-zA-Z]+$/;
const HTTP_HEADER_VALUE_FORBIDDEN = /[\r\n\p{Cc}]/u;
const CHUNK_SIZE_HEX_PATTERN = /^[0-9a-f]+$/i;
const FORBIDDEN_CALLER_HEADERS = new Set([
  "origin",
  "host",
  "authorization",
  "content-length",
  "transfer-encoding",
  "connection",
]);

export function assertValidSni(sni: string): string {
  if (!sni || sni.length > 253 || !SNI_HOST_PATTERN.test(sni)) {
    throw new Error("Invalid TLS SNI hostname");
  }
  return sni;
}

export function assertValidHttpPath(path: string): string {
  if (!path || path.length > 2048 || !HTTP_PATH_PATTERN.test(path)) {
    throw new Error("Invalid HTTP request path");
  }
  return path;
}

export function assertValidBearerToken(token: string): string {
  if (!token || token.length > 4096 || !BEARER_TOKEN_PATTERN.test(token)) {
    throw new Error("Invalid bearer token");
  }
  return token;
}

export function assertValidHttpHeader(name: string, value: string): void {
  if (!HTTP_HEADER_NAME_PATTERN.test(name)) {
    throw new Error(`Invalid HTTP header name: ${name}`);
  }
  if (HTTP_HEADER_VALUE_FORBIDDEN.test(value)) {
    throw new Error(`Invalid HTTP header value for ${name}`);
  }
}

/**
 * Normalizes a pinned SPKI SHA-256 fingerprint (64 hex chars, optional `sha256:` prefix or colons)
 * into a 32-byte Buffer. Rejects truncated or malformed fingerprints so callers always fail closed.
 */
export function normalizeSpkiSha256(pin: string): Buffer {
  const cleaned = pin
    .trim()
    .replace(/^sha256:/i, "")
    .replace(/:/g, "")
    .toLowerCase();
  if (!HEX_SHA256_PATTERN.test(cleaned)) {
    throw new Error("Pinned SPKI SHA-256 must be a full 64-character hex digest");
  }
  return Buffer.from(cleaned, "hex");
}

/**
 * Computes the SHA-256 digest of the leaf certificate's SubjectPublicKeyInfo (DER).
 */
export function computeSpkiSha256FromCertDer(certDer: Buffer): Buffer {
  const cert = new crypto.X509Certificate(certDer);
  const spkiDer = cert.publicKey.export({ type: "spki", format: "der" });
  return crypto.createHash("sha256").update(spkiDer).digest();
}

export type PinnedTlsConnectOptions = {
  /** Direct IPv4 (cached or freshly discovered) or host to connect TCP to. */
  host: string;
  port: number;
  /** Required full 64-hex SPKI SHA-256 fingerprint of Vocalis's device identity key. */
  pinnedSpkiSha256: string;
  /** TLS SNI hostname; defaults to `vocalis.local`. */
  sni?: string;
  connectTimeoutMs?: number;
  signal?: AbortSignal;
};

/**
 * Opens a TLS 1.3 connection directly to `options.host:options.port` using SNI `vocalis.local`
 * and verifies the leaf certificate's SPKI SHA-256 fingerprint before resolving.
 *
 * Fail-closed guarantee: on SPKI mismatch or TLS version mismatch, the socket is immediately
 * destroyed before a single application byte (HTTP request or bearer token) is written.
 */
export function connectPinnedTls13(options: PinnedTlsConnectOptions): Promise<TLSSocket> {
  const expectedPin = normalizeSpkiSha256(options.pinnedSpkiSha256);
  const expectedHex = expectedPin.toString("hex");
  const sni = assertValidSni(options.sni ?? VOCALIS_SNI);
  const connectTimeoutMs = options.connectTimeoutMs ?? 10_000;

  return new Promise((resolve, reject) => {
    if (options.signal?.aborted) {
      reject(new Error("Pinned TLS connection aborted"));
      return;
    }

    let settled = false;
    const socket = tls.connect({
      host: options.host,
      port: options.port,
      servername: sni,
      minVersion: "TLSv1.3",
      maxVersion: "TLSv1.3",
      // Vocalis serves a self-signed persistent device identity cert; authenticity is enforced
      // strictly via leaf SPKI SHA-256 pinning right below before any application data is sent.
      rejectUnauthorized: false,
    });

    const cleanup = () => {
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", onAbort);
      socket.removeListener("secureConnect", onSecureConnect);
      socket.removeListener("error", onError);
      socket.removeListener("close", onClose);
    };

    const fail = (error: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      socket.destroy();
      reject(error);
    };

    const onAbort = () => fail(new Error("Pinned TLS connection aborted"));
    options.signal?.addEventListener("abort", onAbort, { once: true });

    const timer = setTimeout(() => {
      fail(new Error(`Pinned TLS connect to ${options.host}:${options.port} timed out`));
    }, connectTimeoutMs);
    timer.unref?.();

    const onError = (error: Error) => fail(error);
    const onClose = () => fail(new Error("TLS socket closed before handshake completed"));

    const onSecureConnect = () => {
      try {
        const protocol = socket.getProtocol();
        if (protocol !== "TLSv1.3") {
          fail(new TlsVersionError(protocol));
          return;
        }
        const peer = socket.getPeerCertificate(true);
        if (!peer || !Buffer.isBuffer(peer.raw) || peer.raw.length === 0) {
          fail(new SpkiPinMismatchError(expectedHex, null, "Vocalis peer certificate missing"));
          return;
        }
        const actualPin = computeSpkiSha256FromCertDer(peer.raw);
        if (
          actualPin.length !== expectedPin.length ||
          !crypto.timingSafeEqual(actualPin, expectedPin)
        ) {
          fail(new SpkiPinMismatchError(expectedHex, actualPin.toString("hex")));
          return;
        }
        settled = true;
        cleanup();
        resolve(socket);
      } catch (error) {
        fail(error instanceof Error ? error : new Error(String(error)));
      }
    };

    socket.once("secureConnect", onSecureConnect);
    socket.once("error", onError);
    socket.once("close", onClose);
  });
}

export type PinnedHttpsRequestOptions = PinnedTlsConnectOptions & {
  method: "GET" | "POST" | "DELETE";
  path: string;
  bearerToken?: string;
  headers?: Record<string, string>;
  body?: string;
  timeoutMs?: number;
  maxResponseBytes?: number;
};

export type PinnedHttpsResponse = {
  status: number;
  statusText: string;
  headers: Record<string, string>;
  body: string;
};

function decodeChunkedBody(raw: Buffer): Buffer {
  const chunks: Buffer[] = [];
  let offset = 0;
  let sawTerminator = false;
  while (offset < raw.length) {
    const lineEnd = raw.indexOf("\r\n", offset);
    if (lineEnd === -1) throw new Error("Malformed chunked HTTP response");
    const sizeToken = raw.subarray(offset, lineEnd).toString("ascii").split(";")[0]?.trim() ?? "";
    if (!CHUNK_SIZE_HEX_PATTERN.test(sizeToken)) {
      throw new Error("Invalid chunk size in HTTP response");
    }
    const chunkSize = Number.parseInt(sizeToken, 16);
    if (!Number.isSafeInteger(chunkSize) || chunkSize < 0) {
      throw new Error("Invalid chunk size in HTTP response");
    }
    offset = lineEnd + 2;
    if (chunkSize === 0) {
      const hasImmediateEnd =
        offset + 2 <= raw.length && raw[offset] === 0x0d && raw[offset + 1] === 0x0a;
      const hasTrailerEnd = raw.indexOf("\r\n\r\n", offset) !== -1;
      if (!hasImmediateEnd && !hasTrailerEnd) {
        throw new Error("Truncated chunked HTTP terminator");
      }
      sawTerminator = true;
      break;
    }
    if (offset + chunkSize + 2 > raw.length) {
      throw new Error("Truncated chunked HTTP response");
    }
    if (raw[offset + chunkSize] !== 0x0d || raw[offset + chunkSize + 1] !== 0x0a) {
      throw new Error("Missing CRLF delimiter after HTTP chunk");
    }
    chunks.push(raw.subarray(offset, offset + chunkSize));
    offset += chunkSize + 2;
  }
  if (!sawTerminator) {
    throw new Error("Missing terminating zero-length HTTP chunk");
  }
  return Buffer.concat(chunks);
}

/**
 * Performs a pinned TLS 1.3 HTTP/1.1 request to Vocalis (for `/api/pair/redeem`, `/api/status`,
 * etc.) omitting browser `Origin` headers per `gateway-protocol.md`.
 */
export async function pinnedHttpsRequest(
  options: PinnedHttpsRequestOptions,
): Promise<PinnedHttpsResponse> {
  const sni = assertValidSni(options.sni ?? VOCALIS_SNI);
  const path = assertValidHttpPath(options.path);
  const bearerToken =
    options.bearerToken !== undefined ? assertValidBearerToken(options.bearerToken) : undefined;
  const maxResponseBytes = options.maxResponseBytes ?? 256 * 1024;
  const timeoutMs = options.timeoutMs ?? 10_000;

  const extraHeaderLines: string[] = [];
  for (const [key, value] of Object.entries(options.headers ?? {})) {
    assertValidHttpHeader(key, value);
    if (FORBIDDEN_CALLER_HEADERS.has(key.toLowerCase())) {
      throw new Error(`Header "${key}" cannot be overridden in pinnedHttpsRequest`);
    }
    extraHeaderLines.push(`${key}: ${value}`);
  }

  const socket = await connectPinnedTls13({ ...options, sni });

  return new Promise((resolve, reject) => {
    let settled = false;
    const chunks: Buffer[] = [];
    let totalBytes = 0;

    const cleanup = () => {
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", onAbort);
      socket.removeListener("data", onData);
      socket.removeListener("error", onError);
      socket.removeListener("end", onEnd);
      socket.removeListener("close", onClose);
    };

    const finish = (err?: Error, response?: PinnedHttpsResponse) => {
      if (settled) return;
      settled = true;
      cleanup();
      socket.destroy();
      if (err) reject(err);
      else resolve(response!);
    };

    const onAbort = () => finish(new Error(`Pinned HTTPS ${options.method} ${path} aborted`));
    if (options.signal?.aborted) {
      onAbort();
      return;
    }
    options.signal?.addEventListener("abort", onAbort, { once: true });

    const timer = setTimeout(() => {
      finish(new Error(`Pinned HTTPS ${options.method} ${path} timed out`));
    }, timeoutMs);
    timer.unref?.();

    const bodyBuf = options.body !== undefined ? Buffer.from(options.body, "utf8") : undefined;
    const headerLines: string[] = [
      `${options.method} ${path} HTTP/1.1`,
      `Host: ${sni}`,
      "Connection: close",
    ];
    if (bearerToken) {
      headerLines.push(`Authorization: Bearer ${bearerToken}`);
    }
    if (bodyBuf !== undefined) {
      headerLines.push("Content-Type: application/json");
      headerLines.push(`Content-Length: ${bodyBuf.length}`);
    }
    headerLines.push(...extraHeaderLines, "", "");

    const onData = (chunk: Buffer) => {
      totalBytes += chunk.length;
      if (totalBytes > maxResponseBytes) {
        finish(new Error(`Pinned HTTPS response exceeded ${maxResponseBytes} bytes`));
        return;
      }
      chunks.push(chunk);
    };

    const onError = (error: Error) => finish(error);
    const onClose = () => finish(new Error("TLS socket closed before HTTP response completed"));
    const onEnd = () => {
      try {
        const raw = Buffer.concat(chunks);
        const splitIdx = raw.indexOf("\r\n\r\n");
        if (splitIdx === -1) {
          finish(new Error("Malformed HTTP response from Vocalis"));
          return;
        }
        const headText = raw.subarray(0, splitIdx).toString("utf8");
        const rawBody = raw.subarray(splitIdx + 4);
        const lines = headText.split("\r\n");
        const statusMatch = /^HTTP\/1\.[01]\s+(\d{3})(?:\s+(.*))?$/.exec(lines[0] ?? "");
        if (!statusMatch?.[1]) {
          finish(new Error(`Invalid HTTP status line: ${lines[0] ?? ""}`));
          return;
        }
        const status = Number(statusMatch[1]);
        const statusText = statusMatch[2] ?? "";
        const headers: Record<string, string> = {};
        for (const line of lines.slice(1)) {
          const colon = line.indexOf(":");
          if (colon <= 0) continue;
          const name = line.slice(0, colon).trim().toLowerCase();
          const value = line.slice(colon + 1).trim();
          headers[name] = value;
        }
        const isChunked = headers["transfer-encoding"]?.toLowerCase().includes("chunked") === true;
        if (isChunked && headers["content-length"] !== undefined) {
          finish(new Error("Conflicting Transfer-Encoding and Content-Length in HTTP response"));
          return;
        }
        let bodyBufOut: Buffer;
        if (isChunked) {
          bodyBufOut = decodeChunkedBody(rawBody);
        } else {
          if (headers["content-length"] !== undefined) {
            if (!/^\d+$/.test(headers["content-length"])) {
              finish(new Error("Invalid Content-Length in HTTP response"));
              return;
            }
            const expectedLen = Number(headers["content-length"]);
            if (rawBody.length !== expectedLen) {
              finish(
                new Error(
                  `Truncated HTTP response body (expected ${expectedLen} bytes, got ${rawBody.length})`,
                ),
              );
              return;
            }
          }
          bodyBufOut = rawBody;
        }
        finish(undefined, {
          status,
          statusText,
          headers,
          body: bodyBufOut.toString("utf8"),
        });
      } catch (error) {
        finish(error instanceof Error ? error : new Error(String(error)));
      }
    };

    socket.on("data", onData);
    socket.once("error", onError);
    socket.once("end", onEnd);
    socket.once("close", onClose);

    socket.write(Buffer.from(headerLines.join("\r\n"), "utf8"));
    if (bodyBuf && bodyBuf.length > 0) {
      socket.write(bodyBuf);
    }
  });
}
