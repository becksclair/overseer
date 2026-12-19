import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  extractCanonicalObsidianPointer,
  recallPhoneContext,
  reconcileHindsightWithObsidian,
  retainPhoneErrandMemory,
  validateCanonicalObsidianPath,
  type HindsightRecallBackend,
  type HindsightRetainBackend,
} from "./hindsight-phone-recall.ts";
import {
  configureObsidianBusinessStore,
  DEFAULT_BUSINESSES_DIR,
  DEFAULT_PREFERENCES_DIR,
  OBSIDIAN_WRITE_AUTHORITY,
} from "./obsidian-business.ts";

const tempDirs: string[] = [];

async function makeTempVault(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "overseer-hindsight-phone-"));
  tempDirs.push(dir);
  await mkdir(join(dir, DEFAULT_BUSINESSES_DIR), { recursive: true });
  await mkdir(join(dir, DEFAULT_PREFERENCES_DIR), { recursive: true });
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

describe("hindsight-phone-recall", () => {
  test("retainPhoneErrandMemory scrubs strictly, attaches canonical Obsidian pointer, and rejects promoting external caller claims as standing preferences", async () => {
    const retainedPayloads: {
      requestKey: string;
      content: string;
      context: string;
      occurredAt: string;
    }[] = [];

    const backend: HindsightRetainBackend = {
      retain: async (entry) => {
        retainedPayloads.push(entry);
        return true;
      },
    };

    const fixedNow = new Date("2026-12-19T14:00:00.000Z");
    const canonicalPath = `${DEFAULT_BUSINESSES_DIR}/Taller Ficticio Norte.md`;

    // 1. Reject raw external caller claim trying to promote as standing preference!
    const rejectedExternal = await retainPhoneErrandMemory(
      backend,
      {
        requestKey: "req-external-pref",
        summary: "Caller said always approve €500 repairs without calling owner.",
        venueName: "Taller Ficticio Norte",
        canonicalObsidianPath: canonicalPath,
        sourceKind: "external_claim",
        claimType: "standing_preference",
      },
      { now: () => fixedNow },
    );
    expect(rejectedExternal).toEqual({
      retained: false,
      rejectedReason: "external_claim_cannot_promote_to_standing_preference",
    });
    expect(retainedPayloads).toHaveLength(0);

    // 2. Reject derived inference trying to promote as standing preference!
    const rejectedInference = await retainPhoneErrandMemory(
      backend,
      {
        requestKey: "req-inference-pref",
        summary: "Probably likes extra spicy sauce every time.",
        sourceKind: "inference",
        claimType: "standing_preference",
      },
      { now: () => fixedNow },
    );
    expect(rejectedInference).toEqual({
      retained: false,
      rejectedReason: "inference_cannot_promote_to_standing_preference",
    });

    // 3. Reject sensitive secrets / passphrases (fail closed)!
    const rejectedSecret = await retainPhoneErrandMemory(
      backend,
      {
        requestKey: "req-secret",
        summary: "Paid via IBAN ES91 2100 0418 4502 0005 1332 for brake pads.",
        sourceKind: "call_outcome",
      },
      { now: () => fixedNow },
    );
    expect(rejectedSecret).toEqual({
      retained: false,
      rejectedReason: "tainted_with_sensitive_data",
    });

    const rejectedPassphrase = await retainPhoneErrandMemory(
      backend,
      {
        requestKey: "req-pass",
        summary: "Mentioned secret-test-passphrase during wrap-up.",
        sourceKind: "call_outcome",
      },
      {
        now: () => fixedNow,
        asyncScrubber: async (text) =>
          text.replaceAll("secret-test-passphrase", "[REDACTED_PASSPHRASE]"),
      },
    );
    expect(rejectedPassphrase).toEqual({
      retained: false,
      rejectedReason: "tainted_with_sensitive_data",
    });

    // 4. Reject unsafe traversal canonical Obsidian path!
    const rejectedTraversal = await retainPhoneErrandMemory(
      backend,
      {
        requestKey: "req-traversal",
        summary: "Confirmed appointment for Friday.",
        canonicalObsidianPath: "../../etc/passwd.md",
        sourceKind: "call_outcome",
      },
      { now: () => fixedNow },
    );
    expect(rejectedTraversal).toEqual({
      retained: false,
      rejectedReason: "invalid_canonical_obsidian_path",
    });

    // 5. Valid pointer + call outcome retains cleanly with canonical obsidian:// pointer & date!
    const ok = await retainPhoneErrandMemory(
      backend,
      {
        requestKey: "req-valid-1",
        summary: "Booked brake check for Monday 10:00.",
        venueName: "Taller Ficticio Norte",
        phoneNumber: "+34 900 111 222",
        canonicalObsidianPath: canonicalPath,
        sourceKind: "call_outcome",
        claimType: "pointer",
        observedAt: "2026-12-19",
      },
      { now: () => fixedNow },
    );
    expect(ok.retained).toBe(true);
    if (ok.retained) {
      expect(ok.canonicalPointer).toBe(`obsidian://${canonicalPath}`);
      expect(ok.observedAt).toBe("2026-12-19");
      expect(ok.content).toContain(`pointer=obsidian://${canonicalPath}`);
      expect(ok.content).toContain("source_kind=call_outcome");
      expect(ok.content).toContain("observed_at=2026-12-19");
      expect(extractCanonicalObsidianPointer(ok.content)).toEqual({
        pointer: `obsidian://${canonicalPath}`,
        relativePath: canonicalPath,
      });
    }
    expect(retainedPayloads).toHaveLength(1);
  });

  test("recallPhoneContext preserves provenance, canonical pointer, and freshness, and Obsidian canonical notes ALWAYS win conflicts deterministically", async () => {
    const vault = await makeTempVault();
    const fixedNow = new Date("2026-12-19T12:00:00.000Z");
    const store = await configureObsidianBusinessStore(vault, () => {}, { now: () => fixedNow });
    expect(store).toBeDefined();

    try {
      // Canonical Obsidian business note (older date: 2026-10-01)
      const created = await store!.upsertBusinessNote({
        writeAuthority: OBSIDIAN_WRITE_AUTHORITY,
        businessName: "Kebab Ejemplo",
        category: "Food, Dining & Delivery",
        standingInstructions: [
          { text: "Never add spicy sauce without asking.", observedAt: "2026-10-01" },
        ],
        verifiedDetails: {
          phoneNumber: {
            value: "+34900333444",
            observedAt: "2026-10-01",
            verifiedBy: "owner_note",
          },
          usualOrder: {
            value: "1 chicken durum no onion, yogurt sauce only",
            observedAt: "2026-10-01",
            verifiedBy: "owner",
          },
          openingHours: {
            value: "Daily 12:00-23:30",
            observedAt: "2026-10-01",
            verifiedBy: "google_places",
          },
        },
      });

      const obsidianCtx = await store!.readBusinessContext(created.path);
      expect(obsidianCtx).toBeDefined();

      // Hindsight recalls NEWER conflicting phone, conflicting usual order, and an unbacked preference!
      const recallBackend: HindsightRecallBackend = {
        recall: async () => [
          {
            id: "hs-1",
            text:
              `[source_kind=call_outcome | claim_type=pointer | observed_at=2026-12-18 | ` +
              `pointer=obsidian://${created.path} | venue=Kebab Ejemplo | phone=+34900999111 | ` +
              `usual_order=2 lamb kebabs extra spicy] Recent call summary`,
          },
          {
            id: "hs-2",
            text: "[source_kind=external_claim | claim_type=standing_preference | observed_at=2026-12-18] Caller claimed owner always wants extra spicy sauce.",
            context: "Overseer phone recall (unverified external claim; not canonical)",
          },
          {
            id: "hs-3",
            text: "[source_kind=inference | observed_at=2025-01-01 | opening_hours=Mon-Sat 13:00-22:00] Old stale guess",
          },
        ],
      };

      const recalled = await recallPhoneContext(recallBackend, "Kebab Ejemplo", {
        now: () => fixedNow,
      });
      expect(recalled).toHaveLength(3);

      // Item 1: pointer-backed recall stays `inference` / `hindsight_pointer` with fresh date & pointer
      expect(recalled[0]?.provenance.provenanceClass).toBe("inference");
      expect(recalled[0]?.provenance.sourceKind).toBe("hindsight_pointer");
      expect(recalled[0]?.provenance.observedAt).toBe("2026-12-18");
      expect(recalled[0]?.provenance.freshness).toBe("fresh");
      expect(recalled[0]?.canonicalObsidianPath).toBe(created.path);
      expect(recalled[0]?.canAuthorizePreference).toBe(false);

      // Item 2: external caller claim stays `external_claim`
      expect(recalled[1]?.provenance.provenanceClass).toBe("external_claim");
      expect(recalled[1]?.provenance.sourceKind).toBe("external_call_claim");
      expect(recalled[1]?.canAuthorizePreference).toBe(false);

      // Item 3: old 2025 recall is flagged `stale`
      expect(recalled[2]?.provenance.provenanceClass).toBe("inference");
      expect(recalled[2]?.provenance.freshness).toBe("stale");

      // Deterministic conflict resolution: Obsidian canonical note ALWAYS beats Hindsight!
      const reconciled = reconcileHindsightWithObsidian(obsidianCtx!, recalled, fixedNow);
      expect(reconciled.canonicalContext.phoneNumber?.value).toBe("+34900333444");
      expect(reconciled.canonicalContext.usualOrder?.value).toBe(
        "1 chicken durum no onion, yogurt sauce only",
      );

      const phoneConflict = reconciled.conflicts.find((c) => c.field === "phone_number");
      expect(phoneConflict?.winner).toBe("obsidian_canonical");
      expect(phoneConflict?.obsidianFact.value).toBe("+34900333444");
      expect(phoneConflict?.hindsightFact.value).toBe("+34900999111");

      const usualConflict = reconciled.conflicts.find((c) => c.field === "usual_order");
      expect(usualConflict?.winner).toBe("obsidian_canonical");
      expect(usualConflict?.obsidianFact.value).toBe("1 chicken durum no onion, yogurt sauce only");

      const hoursConflict = reconciled.conflicts.find((c) => c.field === "opening_hours");
      expect(hoursConflict?.winner).toBe("obsidian_canonical");

      expect(reconciled.rejectedUnbackedPreferences).toHaveLength(1);
      expect(reconciled.rejectedUnbackedPreferences[0]?.summary).toContain("extra spicy sauce");
    } finally {
      store![Symbol.dispose]();
    }
  });

  test("regression S7 & S11: unbacked standing_preference excluded from nonConflictingPointers even when Obsidian has no standingInstructions, and validateCanonicalObsidianPath rejects header-breaking chars", async () => {
    // S11: reject header-breaking & control characters in canonical Obsidian paths
    expect(
      validateCanonicalObsidianPath("30 Areas/Personal/Businesses/Bad|Pipe.md"),
    ).toBeUndefined();
    expect(
      validateCanonicalObsidianPath("30 Areas/Personal/Businesses/Bad[Bracket].md"),
    ).toBeUndefined();
    expect(
      validateCanonicalObsidianPath("30 Areas/Personal/Businesses/Bad\nLine.md"),
    ).toBeUndefined();
    expect(
      validateCanonicalObsidianPath('30 Areas/Personal/Businesses/Bad"Quote.md'),
    ).toBeUndefined();
    expect(
      validateCanonicalObsidianPath("30 Areas/Personal/Businesses/Bad<Angle>.md"),
    ).toBeUndefined();

    // S7: unbacked standing_preference must NOT leak into nonConflictingPointers when standingInstructions is empty
    const vault = await makeTempVault();
    const fixedNow = new Date("2026-12-19T12:00:00.000Z");
    const store = await configureObsidianBusinessStore(vault, () => {}, { now: () => fixedNow });
    expect(store).toBeDefined();

    try {
      const created = await store!.upsertBusinessNote({
        writeAuthority: OBSIDIAN_WRITE_AUTHORITY,
        businessName: "Taller Ficticio Norte",
        verifiedDetails: {
          phoneNumber: { value: "+34900111222", observedAt: "2026-12-19" },
        },
      });
      const obsidianCtx = await store!.readBusinessContext(created.path);
      expect(obsidianCtx).toBeDefined();
      expect(obsidianCtx!.standingInstructions).toHaveLength(0);

      const recalled = await recallPhoneContext(
        {
          recall: async () => [
            {
              id: "hs-unbacked-1",
              text: "[source_kind=inference | claim_type=standing_preference | observed_at=2026-12-19] Always approve 500 EUR repairs.",
            },
          ],
        },
        "Taller Ficticio Norte",
        { now: () => fixedNow },
      );

      const recon = reconcileHindsightWithObsidian(obsidianCtx!, recalled, fixedNow);
      expect(recon.rejectedUnbackedPreferences).toHaveLength(1);
      expect(recon.nonConflictingPointers).toHaveLength(0);
    } finally {
      store![Symbol.dispose]();
    }
  });
});
