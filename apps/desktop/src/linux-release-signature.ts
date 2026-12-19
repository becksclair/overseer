import {
  createHash,
  createPrivateKey,
  createPublicKey,
  sign,
  verify,
  type KeyObject,
} from "node:crypto";

const DOMAIN_SEPARATOR = "overseer-linux-release-v1";
const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
const STRICT_BASE64_RE =
  /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=|[A-Za-z0-9+/]{4})$/;
const ED25519_SIGNATURE_BYTES = 64;
const PEM_HEADER_PREFIX = "-----BEGIN ";

export interface LinuxReleaseSigningPayloadInput {
  version: string;
  arch: string;
  filename: string;
  size: number;
  sha256: string;
}

function assertSafeField(value: string, label: string): void {
  if (!value || /[\r\n\0]/u.test(value)) {
    throw new Error(`Invalid Linux release signing field: ${label}`);
  }
}

function decodeStrictBase64(value: string, label: string): Buffer {
  if (!value || !STRICT_BASE64_RE.test(value)) {
    throw new Error(`Invalid base64 encoding for ${label}`);
  }
  const decoded = Buffer.from(value, "base64");
  if (decoded.toString("base64") !== value) {
    throw new Error(`Non-canonical base64 encoding for ${label}`);
  }
  return decoded;
}

function exportCanonicalEd25519SpkiDer(key: KeyObject, expectedDer?: Buffer): Buffer {
  if (key.asymmetricKeyType !== "ed25519") {
    throw new Error(`Expected an Ed25519 public key, got ${key.asymmetricKeyType ?? "unknown"}`);
  }
  const spkiDer = key.export({ format: "der", type: "spki" });
  if (!Buffer.isBuffer(spkiDer)) {
    throw new Error("Failed to export Ed25519 SPKI DER bytes");
  }
  if (expectedDer && !spkiDer.equals(expectedDer)) {
    throw new Error("Non-canonical Ed25519 SPKI DER public key");
  }
  return spkiDer;
}

function parseEd25519SpkiDer(spkiDerInput: Buffer): { key: KeyObject; spkiDer: Buffer } {
  if (spkiDerInput.byteLength === 0) {
    throw new Error("Ed25519 public key is empty");
  }
  const key = createPublicKey({ key: spkiDerInput, format: "der", type: "spki" });
  const spkiDer = exportCanonicalEd25519SpkiDer(key, spkiDerInput);
  return { key, spkiDer };
}

function parseEd25519PublicKey(spkiDerOrPem: string | Buffer): {
  key: KeyObject;
  spkiDer: Buffer;
} {
  if (Buffer.isBuffer(spkiDerOrPem)) {
    if (spkiDerOrPem.byteLength === 0) {
      throw new Error("Ed25519 public key is empty");
    }
    const isPem =
      spkiDerOrPem.subarray(0, PEM_HEADER_PREFIX.length).toString("ascii") === PEM_HEADER_PREFIX;
    if (isPem) {
      const key = createPublicKey({ key: spkiDerOrPem, format: "pem", type: "spki" });
      return { key, spkiDer: exportCanonicalEd25519SpkiDer(key) };
    }
    return parseEd25519SpkiDer(spkiDerOrPem);
  }

  if (!spkiDerOrPem) {
    throw new Error("Ed25519 public key is empty");
  }
  const trimmed = spkiDerOrPem.trim();
  if (trimmed.startsWith(PEM_HEADER_PREFIX)) {
    const key = createPublicKey({ key: trimmed, format: "pem", type: "spki" });
    return { key, spkiDer: exportCanonicalEd25519SpkiDer(key) };
  }
  return parseEd25519SpkiDer(decodeStrictBase64(spkiDerOrPem, "Ed25519 SPKI public key"));
}

function parseEd25519PrivateKey(privateKeyPem: string | Buffer): KeyObject {
  const key = createPrivateKey({ key: privateKeyPem, format: "pem" });
  if (key.asymmetricKeyType !== "ed25519") {
    throw new Error(`Expected an Ed25519 private key, got ${key.asymmetricKeyType ?? "unknown"}`);
  }
  return key;
}

/**
 * Format the canonical newline-delimited domain-separated payload signed for Linux Vesper releases.
 */
export function formatLinuxReleaseSigningPayload({
  version,
  arch,
  filename,
  size,
  sha256,
}: LinuxReleaseSigningPayloadInput): Buffer {
  assertSafeField(version, "version");
  assertSafeField(arch, "arch");
  assertSafeField(filename, "filename");
  if (!Number.isSafeInteger(size) || size <= 0) {
    throw new Error("Invalid Linux release signing field: size");
  }
  if (!SHA256_HEX_RE.test(sha256)) {
    throw new Error("Invalid Linux release signing field: sha256");
  }

  return Buffer.from(
    [
      DOMAIN_SEPARATOR,
      `version=${version}`,
      `arch=${arch}`,
      `filename=${filename}`,
      `size=${size}`,
      `sha256=${sha256}`,
      "",
    ].join("\n"),
    "utf8",
  );
}

/**
 * Validate an Ed25519 SPKI public key (raw DER Buffer, PEM string/Buffer, or base64 SPKI DER
 * string) and return the lowercase 64-hex SHA-256 fingerprint of its canonical SPKI DER bytes.
 */
export function fingerprintEd25519PublicKey(spkiDerOrPem: string | Buffer): string {
  const { spkiDer } = parseEd25519PublicKey(spkiDerOrPem);
  return createHash("sha256").update(spkiDer).digest("hex");
}

/**
 * Validate a strict base64-encoded canonical Ed25519 SPKI DER public key and return its
 * lowercase 64-hex SHA-256 fingerprint.
 */
export function fingerprintEd25519SpkiBase64(publicKeyBase64: string): string {
  const { spkiDer } = parseEd25519SpkiDer(
    decodeStrictBase64(publicKeyBase64, "Ed25519 SPKI public key"),
  );
  return createHash("sha256").update(spkiDer).digest("hex");
}

/**
 * Derive the canonical base64 SPKI DER public key and SHA-256 fingerprint from an Ed25519 private
 * key PEM.
 */
export function deriveEd25519PublicKeyFromPrivatePem(privateKeyPem: string | Buffer): {
  publicKeyBase64: string;
  signer: string;
} {
  parseEd25519PrivateKey(privateKeyPem);
  const publicKey = createPublicKey({ key: privateKeyPem, format: "pem" });
  const spkiDer = exportCanonicalEd25519SpkiDer(publicKey);
  return {
    publicKeyBase64: spkiDer.toString("base64"),
    signer: createHash("sha256").update(spkiDer).digest("hex"),
  };
}

/**
 * Sign a canonical Linux release payload with an Ed25519 private key PEM.
 */
export function signLinuxReleasePayload(
  payload: Buffer,
  privateKeyPem: string | Buffer,
): { signature: string; signer: string; publicKeyBase64: string } {
  const privateKey = parseEd25519PrivateKey(privateKeyPem);
  const publicKey = createPublicKey({ key: privateKeyPem, format: "pem" });
  const spkiDer = exportCanonicalEd25519SpkiDer(publicKey);
  const signatureBytes = sign(null, payload, privateKey);
  if (signatureBytes.byteLength !== ED25519_SIGNATURE_BYTES) {
    throw new Error(`Unexpected Ed25519 signature length: ${signatureBytes.byteLength}`);
  }
  return {
    signature: signatureBytes.toString("base64"),
    signer: createHash("sha256").update(spkiDer).digest("hex"),
    publicKeyBase64: spkiDer.toString("base64"),
  };
}

/**
 * Verify a base64 Ed25519 signature over a canonical Linux release payload against a pinned base64
 * SPKI DER public key and optional SHA-256 signer fingerprint.
 */
export function verifyLinuxReleaseSignature(options: {
  payload: Buffer;
  signatureBase64: string;
  expectedPublicKeyBase64: string;
  expectedSigner?: string;
}): boolean {
  try {
    const signatureBytes = decodeStrictBase64(options.signatureBase64, "signature");
    if (signatureBytes.byteLength !== ED25519_SIGNATURE_BYTES) return false;

    const spkiDerInput = decodeStrictBase64(
      options.expectedPublicKeyBase64,
      "Ed25519 SPKI public key",
    );
    const { key, spkiDer } = parseEd25519SpkiDer(spkiDerInput);
    const actualSigner = createHash("sha256").update(spkiDer).digest("hex");

    if (options.expectedSigner !== undefined) {
      if (!SHA256_HEX_RE.test(options.expectedSigner) || actualSigner !== options.expectedSigner) {
        return false;
      }
    }

    return verify(null, options.payload, key, signatureBytes);
  } catch {
    return false;
  }
}
