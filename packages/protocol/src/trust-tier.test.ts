import { describe, expect, test } from "bun:test";
import {
  DEFAULT_TRUST_TIER,
  PHONE_CALLER_UNTRUSTED_SOURCE,
  PUBLIC_WEB_UNTRUSTED_SOURCE,
  REDACTED_PASSPHRASE_MARKER,
  phoneAuthStateSchema,
  phoneCallCallerNumberSchema,
  phoneCallDirectionSchema,
  trustTierForPhoneAuthState,
  trustTierSchema,
} from "./trust-tier.ts";

describe("trust tier protocol", () => {
  test("trustTierSchema accepts owner and external_phone and rejects unknown values", () => {
    expect(trustTierSchema.parse("owner")).toBe("owner");
    expect(trustTierSchema.parse("external_phone")).toBe("external_phone");
    expect(trustTierSchema.safeParse("owner_unlocked").success).toBe(false);
    expect(trustTierSchema.safeParse("public_web").success).toBe(false);
    expect(trustTierSchema.safeParse("untrusted").success).toBe(false);
    expect(trustTierSchema.safeParse("").success).toBe(false);
    expect(trustTierSchema.safeParse(undefined).success).toBe(false);
    expect(trustTierSchema.safeParse(null).success).toBe(false);
    expect(trustTierSchema.safeParse(1).success).toBe(false);
  });

  test("phoneAuthStateSchema accepts only the three auth states", () => {
    expect(phoneAuthStateSchema.parse("external_public")).toBe("external_public");
    expect(phoneAuthStateSchema.parse("owner_locked")).toBe("owner_locked");
    expect(phoneAuthStateSchema.parse("owner_unlocked")).toBe("owner_unlocked");
    expect(phoneAuthStateSchema.safeParse("owner").success).toBe(false);
    expect(phoneAuthStateSchema.safeParse("external_phone").success).toBe(false);
    expect(phoneAuthStateSchema.safeParse("locked").success).toBe(false);
    expect(phoneAuthStateSchema.safeParse("").success).toBe(false);
    expect(phoneAuthStateSchema.safeParse(undefined).success).toBe(false);
  });

  test("canonical constants stay pinned", () => {
    expect(DEFAULT_TRUST_TIER).toBe("owner");
    expect(REDACTED_PASSPHRASE_MARKER).toBe("[REDACTED_PASSPHRASE]");
    expect(PHONE_CALLER_UNTRUSTED_SOURCE).toBe("phone_caller");
    expect(PUBLIC_WEB_UNTRUSTED_SOURCE).toBe("public_web");
  });

  test("trustTierForPhoneAuthState maps only owner_unlocked to owner", () => {
    expect(trustTierForPhoneAuthState("owner_unlocked")).toBe("owner");
    expect(trustTierForPhoneAuthState("owner_locked")).toBe("external_phone");
    expect(trustTierForPhoneAuthState("external_public")).toBe("external_phone");
  });

  test("phoneCallDirectionSchema and phoneCallCallerNumberSchema validate call metadata", () => {
    expect(phoneCallDirectionSchema.parse("inbound")).toBe("inbound");
    expect(phoneCallDirectionSchema.parse("outbound")).toBe("outbound");
    expect(phoneCallDirectionSchema.safeParse("internal").success).toBe(false);

    expect(phoneCallCallerNumberSchema.parse(" +34 669 910 242 ")).toBe("+34 669 910 242");
    expect(phoneCallCallerNumberSchema.safeParse("").success).toBe(false);
    expect(phoneCallCallerNumberSchema.safeParse("   ").success).toBe(false);
    expect(phoneCallCallerNumberSchema.safeParse("+34669\n910242").success).toBe(false);
    expect(phoneCallCallerNumberSchema.safeParse("1".repeat(65)).success).toBe(false);
  });
});
