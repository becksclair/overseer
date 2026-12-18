import { describe, expect, test } from "bun:test";
import {
  DEFAULT_WEBHOOK_TOLERANCE_SEC,
  decodeWebhookSecret,
  generateWebhookSecret,
  signStandardWebhook,
  STANDARD_WEBHOOK_SECRET_PREFIX,
  validateWebhookSecret,
  verifyStandardWebhook,
  type StandardWebhookVerificationInput,
} from "./standard-webhooks.ts";

/** Published Standard Webhooks "sign function works" vector, as the connector daemon uses it. */
const VECTOR = {
  id: "msg_p5jXN8AQM9LWM0D4loKWxJek",
  timestampSec: 1_614_265_330,
  body: '{"test": 2432232314}',
  secret: "whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw",
  signature: "v1,g0hM9SsE+OTPJTGt/tmIKtSyZlE3uFJELVlNIOLJ1OE=",
};

/** Synthetic rotation key and its signature, both mirrored from the daemon's Go test. */
const ROTATION = {
  secret: "whsec_AAECAwQFBgcICQoLDA0ODxAREhMUFRYX",
  signature: "v1,/485aUtxlie+TIScVpHggMfqOB4so2KWb7+Gf727B44=",
};

/** Known-answer vector computed by running daemon/internal/webhook/sign.go's `Sign` directly. */
const CROSS_CHECKED = {
  id: "evt_test_1",
  timestampSec: 1_700_000_000,
  body: '{"eventId":"evt_test_1"}',
  secret: "whsec_AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8=",
  signature: "v1,5ywL9guJQvrnTqe+JcIKe7flgqRiBOVEDsGzK75c4lA=",
};

const encodedSecret = (bytes: number, fill = 0xff): string =>
  `${STANDARD_WEBHOOK_SECRET_PREFIX}${Buffer.alloc(bytes, fill).toString("base64")}`;

const verify = (input: Partial<StandardWebhookVerificationInput>) =>
  verifyStandardWebhook({
    headers: {},
    rawBody: "",
    secrets: [],
    nowSec: VECTOR.timestampSec,
    ...input,
  });

describe("webhook secrets", () => {
  test("generateWebhookSecret emits a decodable 256-bit secret", () => {
    const secret = generateWebhookSecret();
    expect(secret.startsWith(STANDARD_WEBHOOK_SECRET_PREFIX)).toBe(true);
    expect(decodeWebhookSecret(secret)).toHaveLength(32);
    expect(validateWebhookSecret(secret)).toBe(true);
    expect(generateWebhookSecret()).not.toBe(secret);
  });

  test("decodeWebhookSecret accepts 24 to 64 byte keys", () => {
    for (const bytes of [24, 25, 32, 63, 64]) {
      const secret = encodedSecret(bytes);
      expect(decodeWebhookSecret(secret)).toEqual(Buffer.alloc(bytes, 0xff));
      expect(validateWebhookSecret(secret)).toBe(true);
    }
  });

  test("decodeWebhookSecret mirrors Go's strict base64 rules", () => {
    const full = encodedSecret(24);
    const invalid = [
      encodedSecret(23),
      encodedSecret(65),
      STANDARD_WEBHOOK_SECRET_PREFIX,
      "",
      STANDARD_WEBHOOK_SECRET_PREFIX.repeat(2) + full.slice(6),
      `${STANDARD_WEBHOOK_SECRET_PREFIX}${"*".repeat(32)}`,
      `${STANDARD_WEBHOOK_SECRET_PREFIX}\n${full.slice(6)}`,
      `${STANDARD_WEBHOOK_SECRET_PREFIX}${full.slice(6).slice(0, -1)}`,
      `${STANDARD_WEBHOOK_SECRET_PREFIX}${Buffer.alloc(24, 0xff).toString("base64url")}`,
      `${STANDARD_WEBHOOK_SECRET_PREFIX} ${full.slice(6)}`,
      `${STANDARD_WEBHOOK_SECRET_PREFIX}${Buffer.alloc(25, 0xff).toString("base64").replace(/=+$/u, "")}`,
    ];
    for (const secret of invalid) {
      expect(validateWebhookSecret(secret)).toBe(false);
      expect(() => decodeWebhookSecret(secret)).toThrow();
    }
  });

  test("decodeWebhookSecret rejects non-canonical padding bits", () => {
    // "AA==" and "AB==" decode to the same byte, but only the first is canonical standard base64.
    const canonical = Buffer.alloc(25, 0).toString("base64");
    const secret = `${STANDARD_WEBHOOK_SECRET_PREFIX}${canonical}`;
    expect(decodeWebhookSecret(secret)).toEqual(Buffer.alloc(25, 0));
    const tweaked = `${STANDARD_WEBHOOK_SECRET_PREFIX}${canonical.slice(0, -3)}B==`;
    expect(tweaked).toHaveLength(secret.length);
    expect(Buffer.from(tweaked.slice(6), "base64")).toEqual(Buffer.from(canonical, "base64"));
    expect(validateWebhookSecret(tweaked)).toBe(false);
    expect(() => decodeWebhookSecret(tweaked)).toThrow();
  });
});

describe("signing", () => {
  test("matches the published reference vector", () => {
    expect(
      signStandardWebhook({
        id: VECTOR.id,
        timestampSec: VECTOR.timestampSec,
        body: VECTOR.body,
        secrets: [VECTOR.secret],
      }),
    ).toEqual({
      "Webhook-Id": VECTOR.id,
      "Webhook-Timestamp": String(VECTOR.timestampSec),
      "Webhook-Signature": VECTOR.signature,
    });
  });

  test("matches the daemon's Go signing output byte for byte", () => {
    expect(
      signStandardWebhook({
        id: CROSS_CHECKED.id,
        timestampSec: CROSS_CHECKED.timestampSec,
        body: CROSS_CHECKED.body,
        secrets: [CROSS_CHECKED.secret],
      })["Webhook-Signature"],
    ).toBe(CROSS_CHECKED.signature);
  });

  test("signs with every secret during rotation, in order", () => {
    const headers = signStandardWebhook({
      id: VECTOR.id,
      timestampSec: VECTOR.timestampSec,
      body: VECTOR.body,
      secrets: [VECTOR.secret, ROTATION.secret],
    });
    expect(headers["Webhook-Signature"]).toBe(`${VECTOR.signature} ${ROTATION.signature}`);
  });

  test("accepts raw bytes and rejects impossible inputs", () => {
    const utf8Body = '{"text":"héllo 🎉"}';
    expect(
      signStandardWebhook({
        id: "evt_1",
        timestampSec: 1_700_000_000,
        body: new TextEncoder().encode(utf8Body),
        secrets: [VECTOR.secret],
      }),
    ).toEqual(
      signStandardWebhook({
        id: "evt_1",
        timestampSec: 1_700_000_000,
        body: utf8Body,
        secrets: [VECTOR.secret],
      }),
    );

    expect(() =>
      signStandardWebhook({ id: "", timestampSec: 1, body: "", secrets: [VECTOR.secret] }),
    ).toThrow();
    expect(() =>
      signStandardWebhook({ id: "evt_1", timestampSec: 1.5, body: "", secrets: [VECTOR.secret] }),
    ).toThrow();
    expect(() =>
      signStandardWebhook({
        id: "evt_1",
        timestampSec: Number.MAX_SAFE_INTEGER + 2,
        body: "",
        secrets: [VECTOR.secret],
      }),
    ).toThrow();
    expect(() =>
      signStandardWebhook({ id: "evt_1", timestampSec: 1, body: "", secrets: [] }),
    ).toThrow();
    expect(() =>
      signStandardWebhook({
        id: "evt_1",
        timestampSec: 1,
        body: "",
        secrets: [VECTOR.secret, "whsec_invalid"],
      }),
    ).toThrow();
  });
});

describe("verification", () => {
  const headers = signStandardWebhook({
    id: VECTOR.id,
    timestampSec: VECTOR.timestampSec,
    body: VECTOR.body,
    secrets: [VECTOR.secret],
  });

  test("verifies a fresh delivery", () => {
    expect(verify({ headers, rawBody: VECTOR.body, secrets: [VECTOR.secret] })).toEqual({
      ok: true,
      webhookId: VECTOR.id,
      timestampSec: VECTOR.timestampSec,
      matchedSecretIndex: 0,
    });
  });

  test("accepts Headers, raw records and multi-byte UTF-8 bodies", () => {
    const body = '{"text":"héllo 🎉"}';
    const signed = signStandardWebhook({
      id: "evt_utf8",
      timestampSec: 1_700_000_000,
      body,
      secrets: [VECTOR.secret],
    });
    expect(
      verify({
        headers: new Headers(signed),
        rawBody: new TextEncoder().encode(body),
        secrets: [VECTOR.secret],
        nowSec: 1_700_000_000,
      }),
    ).toEqual({
      ok: true,
      webhookId: "evt_utf8",
      timestampSec: 1_700_000_000,
      matchedSecretIndex: 0,
    });
    expect(
      verify({
        headers: {
          "webhook-id": signed["Webhook-Id"],
          "webhook-timestamp": signed["Webhook-Timestamp"],
          "webhook-signature": signed["Webhook-Signature"],
        },
        rawBody: body,
        secrets: [VECTOR.secret],
        nowSec: 1_700_000_000,
      }),
    ).toEqual({
      ok: true,
      webhookId: "evt_utf8",
      timestampSec: 1_700_000_000,
      matchedSecretIndex: 0,
    });
  });

  test("verifies either secret during rotation and reports which matched", () => {
    const rotated = signStandardWebhook({
      id: VECTOR.id,
      timestampSec: VECTOR.timestampSec,
      body: VECTOR.body,
      secrets: [VECTOR.secret, ROTATION.secret],
    });
    expect(verify({ headers: rotated, rawBody: VECTOR.body, secrets: [ROTATION.secret] })).toEqual({
      ok: true,
      webhookId: VECTOR.id,
      timestampSec: VECTOR.timestampSec,
      matchedSecretIndex: 0,
    });
    expect(
      verify({
        headers: rotated,
        rawBody: VECTOR.body,
        secrets: ["whsec_invalid", ROTATION.secret],
      }),
    ).toEqual({
      ok: true,
      webhookId: VECTOR.id,
      timestampSec: VECTOR.timestampSec,
      matchedSecretIndex: 1,
    });
    expect(
      verify({
        headers: rotated,
        rawBody: VECTOR.body,
        secrets: [ROTATION.secret, VECTOR.secret],
      }),
    ).toEqual({
      ok: true,
      webhookId: VECTOR.id,
      timestampSec: VECTOR.timestampSec,
      matchedSecretIndex: 0,
    });
  });

  test("rejects tampered bodies, ids, timestamps and signatures", () => {
    const tampered = { ...headers, "Webhook-Id": "msg_other" };
    expect(verify({ headers: tampered, rawBody: VECTOR.body, secrets: [VECTOR.secret] })).toEqual({
      ok: false,
      reason: "invalid_signature",
    });
    expect(verify({ headers, rawBody: `${VECTOR.body} `, secrets: [VECTOR.secret] })).toEqual({
      ok: false,
      reason: "invalid_signature",
    });
    expect(
      verify({
        headers: { ...headers, "Webhook-Timestamp": String(VECTOR.timestampSec + 1) },
        rawBody: VECTOR.body,
        secrets: [VECTOR.secret],
      }),
    ).toEqual({ ok: false, reason: "invalid_signature" });
    const tamperedSignature =
      "v1," + Buffer.from(VECTOR.signature.slice(3), "base64").fill(0, 0, 1).toString("base64");
    expect(
      verify({
        headers: { ...headers, "Webhook-Signature": tamperedSignature },
        rawBody: VECTOR.body,
        secrets: [VECTOR.secret],
      }),
    ).toEqual({ ok: false, reason: "invalid_signature" });
    expect(
      verify({
        headers: { ...headers, "Webhook-Signature": "v2,abc v1,notbase64" },
        rawBody: VECTOR.body,
        secrets: [VECTOR.secret],
      }),
    ).toEqual({ ok: false, reason: "invalid_signature" });
    expect(verify({ headers, rawBody: VECTOR.body, secrets: [ROTATION.secret] })).toEqual({
      ok: false,
      reason: "invalid_signature",
    });
  });

  test("enforces the timestamp tolerance window", () => {
    expect(
      verify({
        headers,
        rawBody: VECTOR.body,
        secrets: [VECTOR.secret],
        nowSec: VECTOR.timestampSec + DEFAULT_WEBHOOK_TOLERANCE_SEC,
      }).ok,
    ).toBe(true);
    expect(
      verify({
        headers,
        rawBody: VECTOR.body,
        secrets: [VECTOR.secret],
        nowSec: VECTOR.timestampSec - DEFAULT_WEBHOOK_TOLERANCE_SEC,
      }).ok,
    ).toBe(true);
    for (const nowSec of [
      VECTOR.timestampSec + DEFAULT_WEBHOOK_TOLERANCE_SEC + 1,
      VECTOR.timestampSec - 301,
    ])
      expect(verify({ headers, rawBody: VECTOR.body, secrets: [VECTOR.secret], nowSec })).toEqual({
        ok: false,
        reason: "timestamp_out_of_range",
      });
    expect(
      verify({
        headers,
        rawBody: VECTOR.body,
        secrets: [VECTOR.secret],
        nowSec: VECTOR.timestampSec + 10,
        toleranceSec: 5,
      }),
    ).toEqual({ ok: false, reason: "timestamp_out_of_range" });
  });

  test("requires every signature header and a strict integer timestamp", () => {
    for (const missing of ["Webhook-Id", "Webhook-Timestamp", "Webhook-Signature"] as const) {
      const partial: Record<string, string> = { ...headers };
      delete partial[missing];
      expect(verify({ headers: partial, rawBody: VECTOR.body, secrets: [VECTOR.secret] })).toEqual({
        ok: false,
        reason: "missing_headers",
      });
    }
    expect(
      verify({
        headers: { ...headers, "Webhook-Signature": ["a", "b"] },
        rawBody: VECTOR.body,
        secrets: [VECTOR.secret],
      }),
    ).toEqual({ ok: false, reason: "missing_headers" });
    expect(
      verify({
        headers: { ...headers, "Webhook-Timestamp": ["1614265330", "1614265331"] },
        rawBody: VECTOR.body,
        secrets: [VECTOR.secret],
      }),
    ).toEqual({ ok: false, reason: "missing_headers" });
    expect(
      verify({
        headers: { ...headers, "Webhook-Timestamp": "" },
        rawBody: VECTOR.body,
        secrets: [VECTOR.secret],
      }),
    ).toEqual({ ok: false, reason: "missing_headers" });

    for (const timestamp of ["1.614e9", "+1614265330", " 1614265330", "1614265330.0", "-1"])
      expect(
        verify({
          headers: { ...headers, "Webhook-Timestamp": timestamp },
          rawBody: VECTOR.body,
          secrets: [VECTOR.secret],
        }),
      ).toEqual({ ok: false, reason: "invalid_timestamp" });
    expect(
      verify({
        headers: { ...headers, "Webhook-Timestamp": "99999999999999999999" },
        rawBody: VECTOR.body,
        secrets: [VECTOR.secret],
        nowSec: VECTOR.timestampSec,
      }),
    ).toEqual({ ok: false, reason: "invalid_timestamp" });
  });

  test("reports invalid secrets when none can be decoded", () => {
    expect(verify({ headers, rawBody: VECTOR.body, secrets: [] })).toEqual({
      ok: false,
      reason: "invalid_secret",
    });
    expect(
      verify({ headers, rawBody: VECTOR.body, secrets: ["whsec_short", "not-a-secret"] }),
    ).toEqual({ ok: false, reason: "invalid_secret" });
  });

  test("round-trips a generated secret", () => {
    const secret = generateWebhookSecret();
    const signed = signStandardWebhook({
      id: "evt_round_trip",
      timestampSec: 1_700_000_000,
      body: "{}",
      secrets: [secret],
    });
    expect(
      verify({ headers: signed, rawBody: "{}", secrets: [secret], nowSec: 1_700_000_000 }),
    ).toEqual({
      ok: true,
      webhookId: "evt_round_trip",
      timestampSec: 1_700_000_000,
      matchedSecretIndex: 0,
    });
  });
});
