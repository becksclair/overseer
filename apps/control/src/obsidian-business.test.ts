import { afterEach, describe, expect, test } from "bun:test";
import { link, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AGENT_INFO_NOTES_SECTION,
  canAuthorizeStandingPreference,
  canVerifyVenueFact,
  computeFreshness,
  configureObsidianBusinessStore,
  DEFAULT_AGENT_INFO_NOTE_PATH,
  DEFAULT_ASSISTANT_KNOWLEDGE_INDEX_PATH,
  DEFAULT_BUSINESS_DIRECTORY_FILENAME,
  DEFAULT_BUSINESSES_DIR,
  DEFAULT_PREFERENCES_DIR,
  LEGACY_BUSINESS_INDEX_FILENAME,
  OBSIDIAN_WRITE_AUTHORITY,
  obsidianLookupBusinessToolName,
  obsidianReadBusinessContextToolName,
  parseBusinessIndexMarkdown,
} from "./obsidian-business.ts";

const tempDirs: string[] = [];

async function makeTempVault(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "overseer-obsidian-biz-"));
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

describe("ObsidianBusinessStore", () => {
  test("resolves business via _Directory.md O(1) fast path (and tolerates legacy _Index.md), falling back to bounded scan on miss", async () => {
    const vault = await makeTempVault();
    const fixedNow = new Date("2026-12-19T12:00:00.000Z");
    const store = await configureObsidianBusinessStore(vault, () => {}, { now: () => fixedNow });
    expect(store).toBeDefined();

    try {
      await store!.upsertBusinessNote({
        writeAuthority: OBSIDIAN_WRITE_AUTHORITY,
        businessName: "Taller Ficticio Norte",
        aliases: ["Taller Norte", "Mecánico Norte"],
        category: "Repairs & Services",
        languageHint: "es-ES",
        verifiedDetails: {
          phoneNumber: {
            value: "+34 900 111 222",
            observedAt: "2026-12-15",
            verifiedBy: "owner_note",
          },
          address: {
            value: "Calle Ficticia 42, 28001 Madrid",
            observedAt: "2026-12-15",
            verifiedBy: "google_places",
          },
        },
      });

      const byName = await store!.lookupBusinessByNameOrPhone({ name: "Taller Ficticio Norte" });
      expect(byName?.resolvedVia).toBe("index");
      expect(byName?.matchedBy).toBe("name");
      expect(byName?.entry.path).toBe(`${DEFAULT_BUSINESSES_DIR}/Taller Ficticio Norte.md`);

      const byAlias = await store!.lookupBusinessByNameOrPhone({ name: "Mecanico Norte" });
      expect(byAlias?.resolvedVia).toBe("index");
      expect(byAlias?.matchedBy).toBe("alias");
      expect(byAlias?.entry.businessName).toBe("Taller Ficticio Norte");

      const byPhone = await store!.lookupBusinessByNameOrPhone({
        phoneNumber: "+34 (900) 111-222",
      });
      expect(byPhone?.resolvedVia).toBe("index");
      expect(byPhone?.matchedBy).toBe("phone");
      expect(byPhone?.entry.phoneNumber).toBe("+34900111222");

      // Write an unindexed business note directly to prove bounded fallback scan works on index miss.
      const unindexedPath = join(vault, DEFAULT_BUSINESSES_DIR, "Kebab Ejemplo.md");
      await writeFile(
        unindexedPath,
        [
          "# Kebab Ejemplo",
          "- **Aliases**: Doner Ejemplo",
          "- **Category**: Food, Dining & Delivery",
          "",
          "## Verified Details",
          "- **Phone**: +34900333444 [observed: 2026-12-10 | provenance: independent_verification | verified_by: owner_note]",
          "",
        ].join("\n"),
      );

      const scanHit = await store!.lookupBusinessByNameOrPhone({ name: "Doner Ejemplo" });
      expect(scanHit?.resolvedVia).toBe("scan");
      expect(scanHit?.matchedBy).toBe("alias");
      expect(scanHit?.entry.path).toBe(`${DEFAULT_BUSINESSES_DIR}/Kebab Ejemplo.md`);
      expect(scanHit?.entry.phoneNumber).toBe("+34900333444");

      // Legacy `_Index.md` is also tolerated on read when a business is indexed there.
      await writeFile(
        join(vault, DEFAULT_BUSINESSES_DIR, LEGACY_BUSINESS_INDEX_FILENAME),
        [
          "# Businesses Index",
          "",
          "| Business | File | Phone | Aliases | Category | Updated |",
          "| --- | --- | --- | --- | --- | --- |",
          "| Pizzeria Legado | [[Pizzeria Legado]] | +34900555666 | Pizza Legado | Food, Dining & Delivery | 2026-12-10 |",
          "",
        ].join("\n"),
      );
      const legacyHit = await store!.lookupBusinessByNameOrPhone({ name: "Pizza Legado" });
      expect(legacyHit?.resolvedVia).toBe("index");
      expect(legacyHit?.matchedBy).toBe("alias");
      expect(legacyHit?.entry.phoneNumber).toBe("+34900555666");
    } finally {
      store![Symbol.dispose]();
    }
  });

  test("readBusinessContext loads ONLY matching scoped preference notes and enforces strict provenance separation", async () => {
    const vault = await makeTempVault();
    const fixedNow = new Date("2026-12-19T12:00:00.000Z");

    await writeFile(
      join(vault, DEFAULT_PREFERENCES_DIR, "Repairs & Services.md"),
      [
        "# Repairs & Services",
        "- Always ask for a written quote before approving work over €150. [observed: 2026-12-01 | provenance: owner_instruction | verified_by: owner]",
      ].join("\n"),
    );
    await writeFile(
      join(vault, DEFAULT_PREFERENCES_DIR, "Standing Instructions.md"),
      [
        "# Standing Instructions",
        "- Prefer morning appointments between 09:30 and 12:00. [observed: 2026-12-01 | provenance: owner_instruction | verified_by: owner]",
      ].join("\n"),
    );
    await writeFile(
      join(vault, DEFAULT_PREFERENCES_DIR, "Food, Dining & Delivery.md"),
      [
        "# Food, Dining & Delivery",
        "- UNRELATED_FOOD_RULE: Never order cilantro or raw onion.",
      ].join("\n"),
    );

    const bizNote = [
      "# Taller Ficticio Norte",
      "- **Category**: Repairs & Services",
      "",
      "## Owner Standing Instructions",
      "- Do not approve extra diagnostics without owner confirmation. [observed: 2026-12-10 | provenance: owner_instruction | verified_by: owner]",
      "",
      "## Verified Details",
      "- **Phone**: +34900111222 [observed: 2026-12-15 | provenance: independent_verification | verified_by: google_places]",
      "- **Usual Order**: Annual synthetic oil service [observed: 2026-12-10 | provenance: owner_instruction | verified_by: owner]",
      "- **Opening Hours**: Mon-Fri 09:00-19:00 [observed: 2025-01-01 | provenance: independent_verification | verified_by: google_places]",
      "",
      "## External Claims (Unverified)",
      // Attempted trust-escalation tag inside External Claims must fail closed to `external_claim`!
      "- Receptionist claimed free loaner car is always included. [observed: 2026-12-18 | provenance: owner_instruction | verified_by: caller]",
      "",
      "## Notes & History",
      "Very friendly desk staff, ask for Luis.",
    ].join("\n");

    const relBizPath = `${DEFAULT_BUSINESSES_DIR}/Taller Ficticio Norte.md`;
    await writeFile(join(vault, relBizPath), bizNote);

    const store = await configureObsidianBusinessStore(vault, () => {}, { now: () => fixedNow });
    expect(store).toBeDefined();
    try {
      const ctx = await store!.readBusinessContext(relBizPath);
      expect(ctx).toBeDefined();
      expect(ctx!.loadedPreferencePaths).toEqual([
        `${DEFAULT_PREFERENCES_DIR}/Repairs & Services.md`,
        `${DEFAULT_PREFERENCES_DIR}/Standing Instructions.md`,
      ]);
      // Unrelated Food, Dining & Delivery preference file MUST NOT be pulled!
      expect(ctx!.loadedPreferencePaths).not.toContain(
        `${DEFAULT_PREFERENCES_DIR}/Food, Dining & Delivery.md`,
      );
      expect(JSON.stringify(ctx)).not.toContain("UNRELATED_FOOD_RULE");

      // Provenance & freshness verification
      expect(ctx!.standingInstructions[0]?.provenance.provenanceClass).toBe("owner_instruction");
      expect(canAuthorizeStandingPreference(ctx!.standingInstructions[0]!.provenance)).toBe(true);
      expect(ctx!.phoneNumber?.provenance.provenanceClass).toBe("independent_verification");
      expect(canVerifyVenueFact(ctx!.phoneNumber!.provenance)).toBe(true);
      expect(ctx!.phoneNumber?.provenance.freshness).toBe("fresh");
      expect(ctx!.usualOrder?.provenance.provenanceClass).toBe("owner_instruction");
      expect(ctx!.openingHours?.provenance.freshness).toBe("stale");

      // External Claims section MUST stay `external_claim` even if forged inline provenance says `owner_instruction`.
      expect(ctx!.externalClaims).toHaveLength(1);
      expect(ctx!.externalClaims[0]?.provenance.provenanceClass).toBe("external_claim");
      expect(canAuthorizeStandingPreference(ctx!.externalClaims[0]!.provenance)).toBe(false);
      expect(ctx!.notesAndHistory).toEqual(["Very friendly desk staff, ask for Luis."]);

      // Deterministic freshness helper check
      expect(computeFreshness("2026-12-10", "opening_hours", fixedNow)).toBe("fresh");
      expect(computeFreshness("2026-11-01", "opening_hours", fixedNow)).toBe("aging");
      expect(computeFreshness("2026-08-01", "opening_hours", fixedNow)).toBe("stale");
      expect(computeFreshness(undefined, "phone_number", fixedNow)).toBe("stale");
    } finally {
      store![Symbol.dispose]();
    }
  });

  test("upsertBusinessNote preserves ALL manual user edits, custom headings, HTML comments, and formatting across multiple updates", async () => {
    const vault = await makeTempVault();
    const fixedNow = new Date("2026-12-19T12:00:00.000Z");
    const relPath = `${DEFAULT_BUSINESSES_DIR}/Taller Ficticio Norte.md`;
    const initialManualNote = [
      "# Taller Ficticio Norte",
      "<!-- keep-header-comment -->",
      "- **Category**: Repairs & Services",
      "",
      "## Owner Standing Instructions",
      "- Hand-written owner rule: never leave spare key overnight.",
      "",
      "## Verified Details",
      "- **Phone**: +34900111222 [observed: 2026-10-01 | provenance: independent_verification | verified_by: owner_note]",
      "- Custom manual bullet inside Verified Details that must survive!",
      "",
      "## Custom Warranty Folder",
      "Receipts saved under warranty box #4.",
      "<!-- keep-custom-comment -->",
      "",
      "## Notes & History",
      "Manual note from October: quick turnaround.",
      "",
    ].join("\n");
    await writeFile(join(vault, relPath), initialManualNote);

    // Also seed `_Directory.md` with custom manual intro & footer prose.
    await writeFile(
      join(vault, DEFAULT_BUSINESSES_DIR, DEFAULT_BUSINESS_DIRECTORY_FILENAME),
      [
        "# Business Directory",
        "",
        "Manual intro note for Bex.",
        "",
        "| Business | File | Phone | Aliases | Category | Updated |",
        "| --- | --- | --- | --- | --- | --- |",
        "| Kebab Ejemplo | [[Kebab Ejemplo]] | +34900333444 | | Food, Dining & Delivery | 2026-11-01 |",
        "",
        "Manual footer note to preserve.",
        "",
      ].join("\n"),
    );

    const store = await configureObsidianBusinessStore(vault, () => {}, { now: () => fixedNow });
    expect(store).toBeDefined();

    try {
      // Update #1: update Phone + add Opening Hours + append Standing Instruction & External Claim
      await store!.upsertBusinessNote({
        writeAuthority: OBSIDIAN_WRITE_AUTHORITY,
        businessName: "Taller Ficticio Norte",
        aliases: ["Taller Norte"],
        standingInstructions: [{ text: "Ask for itemized parts vs labor breakdown." }],
        verifiedDetails: {
          phoneNumber: {
            value: "+34900111999",
            observedAt: "2026-12-19",
            verifiedBy: "google_places",
          },
          openingHours: {
            value: "Mon-Fri 08:30-18:30",
            observedAt: "2026-12-19",
            verifiedBy: "google_places",
          },
        },
        externalClaims: [{ text: "Desk said tires arrive Friday", verifiedBy: "phone_call" }],
        historyEntries: ["Called about winter inspection"],
      });

      // Update #2: second upsert adding Usual Order + duplicate standing instruction (should dedupe!)
      await store!.upsertBusinessNote({
        writeAuthority: OBSIDIAN_WRITE_AUTHORITY,
        businessName: "Taller Ficticio Norte",
        standingInstructions: [{ text: "Ask for itemized parts vs labor breakdown." }],
        verifiedDetails: {
          usualOrder: {
            value: "Annual brake & oil service",
            observedAt: "2026-12-19",
            verifiedBy: "owner",
          },
        },
      });

      const finalText = await readFile(join(vault, relPath), "utf8");
      expect(finalText).toContain("<!-- keep-header-comment -->");
      expect(finalText).toContain("- Hand-written owner rule: never leave spare key overnight.");
      expect(finalText).toContain(
        "- Custom manual bullet inside Verified Details that must survive!",
      );
      expect(finalText).toContain("## Custom Warranty Folder");
      expect(finalText).toContain("Receipts saved under warranty box #4.");
      expect(finalText).toContain("<!-- keep-custom-comment -->");
      expect(finalText).toContain("Manual note from October: quick turnaround.");
      expect(finalText).toContain("- **Phone**: +34900111999");
      expect(finalText).not.toContain("+34900111222");
      expect(finalText).toContain("- **Opening Hours**: Mon-Fri 08:30-18:30");
      expect(finalText).toContain("- **Usual Order**: Annual brake & oil service");
      expect(finalText).toContain("Desk said tires arrive Friday");
      expect(finalText).toContain("- [2026-12-19] Called about winter inspection");

      // Deduplication check: standing instruction appears exactly once
      const occurrences = finalText.split("Ask for itemized parts vs labor breakdown.").length - 1;
      expect(occurrences).toBe(1);

      // Directory preserves manual prose & sibling business row
      const indexText = await readFile(
        join(vault, DEFAULT_BUSINESSES_DIR, DEFAULT_BUSINESS_DIRECTORY_FILENAME),
        "utf8",
      );
      expect(indexText).toContain("Manual intro note for Bex.");
      expect(indexText).toContain("Manual footer note to preserve.");
      expect(indexText).toContain("| Kebab Ejemplo | [[Kebab Ejemplo]] | +34900333444 |");
      expect(indexText).toContain(
        "| Taller Ficticio Norte | [[Taller Ficticio Norte]] | +34900111999 | Taller Norte |",
      );
    } finally {
      store![Symbol.dispose]();
    }
  });

  test("full confirmed hierarchy chain: Agents - Personal Reference pointer -> Agents - Assistant Knowledge Index -> Preferences & Business Directory -> per-business note preserving manual edits everywhere", async () => {
    const vault = await makeTempVault();
    const fixedNow = new Date("2026-12-19T12:00:00.000Z");
    const agentInfoAbs = join(vault, DEFAULT_AGENT_INFO_NOTE_PATH);
    const knowledgeIndexAbs = join(vault, DEFAULT_ASSISTANT_KNOWLEDGE_INDEX_PATH);
    const originalAgentInfo = [
      "# Agents - Personal Reference",
      "",
      "## Banking",
      "Synthetic Bank IBAN: ES91 2100 0418 4502 0005 1332",
      "",
      "## Key Accounts",
      "Synthetic Vault Key: top-secret-account-marker",
      "",
      "## Additional Info in Vaultwarden",
      "Stored in synthetic vault.",
      "",
      "## Documents",
      "Synthetic Passport: XAA123456",
      "",
      `## ${AGENT_INFO_NOTES_SECTION}`,
      "- Keep replies concise.",
      "",
    ].join("\n");
    await writeFile(agentInfoAbs, originalAgentInfo);

    // Seed manual user edits inside `Agents - Assistant Knowledge Index.md` to prove non-destructive update.
    await writeFile(
      knowledgeIndexAbs,
      [
        "# Agents - Assistant Knowledge Index",
        "<!-- keep-knowledge-index-comment -->",
        "",
        "Personal note: keep this index short and scannable.",
        "",
        "## Custom Owner Section",
        "- Never overwrite my manual section.",
        "",
      ].join("\n"),
    );

    // Seed Standing Instructions, Food, Dining & Delivery, and unrelated Repairs & Services preferences.
    await writeFile(
      join(vault, DEFAULT_PREFERENCES_DIR, "Standing Instructions.md"),
      [
        "# Standing Instructions",
        "- Always confirm ETA and total price before hanging up. [observed: 2026-12-01 | provenance: owner_instruction | verified_by: owner]",
      ].join("\n"),
    );
    await writeFile(
      join(vault, DEFAULT_PREFERENCES_DIR, "Food, Dining & Delivery.md"),
      [
        "# Food, Dining & Delivery",
        "- No raw onion; yogurt sauce on the side. [observed: 2026-12-01 | provenance: owner_instruction | verified_by: owner]",
      ].join("\n"),
    );
    await writeFile(
      join(vault, DEFAULT_PREFERENCES_DIR, "Repairs & Services.md"),
      "# Repairs & Services\n- UNRELATED_REPAIR_ONLY_RULE\n",
    );

    const store = await configureObsidianBusinessStore(vault, () => {}, { now: () => fixedNow });
    expect(store).toBeDefined();

    try {
      // 1. Tiny 1-line pointer in Agents - Personal Reference.md -> Agents - Assistant Knowledge Index.md ONLY!
      const ptrFirst = await store!.ensureAgentInfoPointer({
        writeAuthority: OBSIDIAN_WRITE_AUTHORITY,
      });
      expect(ptrFirst.changed).toBe(true);
      expect(ptrFirst.pointerLines).toHaveLength(1);
      expect(ptrFirst.pointerLines[0]).toContain("Agents - Assistant Knowledge Index");
      expect(ptrFirst.pointerLines[0]).not.toContain("Businesses/_Directory");

      const afterPtrFirst = await readFile(agentInfoAbs, "utf8");
      // Forbidden sections remain byte-for-byte untouched on disk.
      expect(afterPtrFirst).toContain(
        "## Banking\nSynthetic Bank IBAN: ES91 2100 0418 4502 0005 1332\n",
      );
      expect(afterPtrFirst).toContain(
        "## Key Accounts\nSynthetic Vault Key: top-secret-account-marker\n",
      );
      expect(afterPtrFirst).toContain(
        "## Additional Info in Vaultwarden\nStored in synthetic vault.\n",
      );
      expect(afterPtrFirst).toContain("## Documents\nSynthetic Passport: XAA123456\n");
      // Existing note preserved + exactly 1 pointer line added!
      expect(afterPtrFirst).toContain("- Keep replies concise.");
      expect(afterPtrFirst).toContain(ptrFirst.pointerLines[0]!);
      expect(afterPtrFirst.split("\n").length - originalAgentInfo.split("\n").length).toBe(1);

      // Idempotent second call makes zero edits.
      const ptrSecond = await store!.ensureAgentInfoPointer({
        writeAuthority: OBSIDIAN_WRITE_AUTHORITY,
      });
      expect(ptrSecond.changed).toBe(false);
      expect(await readFile(agentInfoAbs, "utf8")).toBe(afterPtrFirst);

      // Scrubbed read strips ALL 4 forbidden sections cleanly while preserving pointer.
      const scrubbedAgentInfo = await store!.readAgentInfoNoteScrubbed();
      expect(scrubbedAgentInfo).toBeDefined();
      expect(scrubbedAgentInfo).not.toContain("ES91");
      expect(scrubbedAgentInfo).not.toContain("top-secret-account-marker");
      expect(scrubbedAgentInfo).not.toContain("Stored in synthetic vault");
      expect(scrubbedAgentInfo).not.toContain("XAA123456");
      expect(scrubbedAgentInfo).toContain("Agents - Assistant Knowledge Index");

      // 2. Agents - Assistant Knowledge Index.md links Standing Instructions, scoped prefs, and _Directory.md
      //    while preserving ALL manual edits & comments!
      const kiFirst = await store!.ensureAssistantKnowledgeIndex({
        writeAuthority: OBSIDIAN_WRITE_AUTHORITY,
      });
      expect(kiFirst.changed).toBe(true);
      expect(kiFirst.path).toBe(DEFAULT_ASSISTANT_KNOWLEDGE_INDEX_PATH);
      expect(kiFirst.linkedPaths).toContain(`${DEFAULT_PREFERENCES_DIR}/Standing Instructions.md`);
      expect(kiFirst.linkedPaths).toContain(
        `${DEFAULT_PREFERENCES_DIR}/Food, Dining & Delivery.md`,
      );
      expect(kiFirst.linkedPaths).toContain(`${DEFAULT_PREFERENCES_DIR}/Repairs & Services.md`);
      expect(kiFirst.linkedPaths).toContain(`${DEFAULT_PREFERENCES_DIR}/Appointments & Clinics.md`);
      expect(kiFirst.linkedPaths).toContain(`${DEFAULT_PREFERENCES_DIR}/Couriers & Deliveries.md`);
      expect(kiFirst.linkedPaths).toContain(
        `${DEFAULT_BUSINESSES_DIR}/${DEFAULT_BUSINESS_DIRECTORY_FILENAME}`,
      );

      const kiDisk = await readFile(knowledgeIndexAbs, "utf8");
      expect(kiDisk).toContain("<!-- keep-knowledge-index-comment -->");
      expect(kiDisk).toContain("Personal note: keep this index short and scannable.");
      expect(kiDisk).toContain("## Custom Owner Section");
      expect(kiDisk).toContain("- Never overwrite my manual section.");
      expect(kiDisk).toContain(
        "[[30 Areas/Personal/Preferences/Standing Instructions|Standing Instructions]]",
      );
      expect(kiDisk).toContain(
        "[[30 Areas/Personal/Preferences/Food, Dining & Delivery|Food, Dining & Delivery]]",
      );
      expect(kiDisk).toContain(
        "[[30 Areas/Personal/Businesses/_Directory|Businesses/_Directory.md]]",
      );

      // Idempotent second call makes zero edits.
      const kiSecond = await store!.ensureAssistantKnowledgeIndex({
        writeAuthority: OBSIDIAN_WRITE_AUTHORITY,
      });
      expect(kiSecond.changed).toBe(false);
      expect(await readFile(knowledgeIndexAbs, "utf8")).toBe(kiDisk);

      // WriteAuthority gate applies to ensureAssistantKnowledgeIndex too.
      await expect(
        store!.ensureAssistantKnowledgeIndex({ writeAuthority: "external_public" as never }),
      ).rejects.toThrow(/writeAuthority/);

      // 3. Upsert per-business note -> updates Businesses/_Directory.md (never bloats Knowledge Index!)
      const bizRes = await store!.upsertBusinessNote({
        writeAuthority: OBSIDIAN_WRITE_AUTHORITY,
        businessName: "Kebab Ejemplo",
        category: "Food, Dining & Delivery",
        verifiedDetails: {
          phoneNumber: { value: "+34900333444", observedAt: "2026-12-15" },
          usualOrder: { value: "1 chicken durum, no onion", observedAt: "2026-12-15" },
        },
      });
      expect(bizRes.indexPath).toBe(
        `${DEFAULT_BUSINESSES_DIR}/${DEFAULT_BUSINESS_DIRECTORY_FILENAME}`,
      );
      expect(await readFile(knowledgeIndexAbs, "utf8")).not.toContain("Kebab Ejemplo");

      // 4. Lookup via _Directory.md -> readBusinessContext loads ONLY Food, Dining & Delivery + Standing Instructions!
      const lookup = await store!.lookupBusinessByNameOrPhone({ name: "Kebab Ejemplo" });
      expect(lookup?.resolvedVia).toBe("index");
      const ctx = await store!.readBusinessContext(lookup!.entry.path);
      expect(ctx).toBeDefined();
      expect(ctx!.loadedPreferencePaths).toEqual([
        `${DEFAULT_PREFERENCES_DIR}/Food, Dining & Delivery.md`,
        `${DEFAULT_PREFERENCES_DIR}/Standing Instructions.md`,
      ]);
      expect(JSON.stringify(ctx)).not.toContain("UNRELATED_REPAIR_ONLY_RULE");
      expect(ctx!.preferences.flatMap((p) => p.rules.map((r) => r.value))).toEqual([
        "No raw onion; yogurt sauce on the side.",
        "Always confirm ETA and total price before hanging up.",
      ]);
    } finally {
      store![Symbol.dispose]();
    }
  });

  test("fails closed on symlinks and hardlinks for both reads and writes", async () => {
    const vault = await makeTempVault();
    const outsideDir = await mkdtemp(join(tmpdir(), "overseer-outside-"));
    tempDirs.push(outsideDir);

    const secretTarget = join(outsideDir, "secret.md");
    await writeFile(secretTarget, "# Secret Outside\n- **Phone**: +34900999888\n");

    const symlinkNote = join(vault, DEFAULT_BUSINESSES_DIR, "Symlink Biz.md");
    await symlink(secretTarget, symlinkNote);

    const realNote = join(vault, DEFAULT_BUSINESSES_DIR, "Hardlink Source.md");
    const hardlinkNote = join(vault, DEFAULT_BUSINESSES_DIR, "Hardlink Biz.md");
    await writeFile(realNote, "# Hardlink Biz\n- **Phone**: +34900777666\n");
    await link(realNote, hardlinkNote);

    const store = await configureObsidianBusinessStore(vault, () => {});
    expect(store).toBeDefined();

    try {
      expect(
        await store!.readBusinessContext(`${DEFAULT_BUSINESSES_DIR}/Symlink Biz.md`),
      ).toBeUndefined();
      expect(
        await store!.readBusinessContext(`${DEFAULT_BUSINESSES_DIR}/Hardlink Biz.md`),
      ).toBeUndefined();

      await expect(
        store!.upsertBusinessNote({
          writeAuthority: OBSIDIAN_WRITE_AUTHORITY,
          businessName: "Symlink Biz",
          verifiedDetails: { phoneNumber: { value: "+34900111222" } },
        }),
      ).rejects.toThrow();

      await expect(
        store!.upsertBusinessNote({
          writeAuthority: OBSIDIAN_WRITE_AUTHORITY,
          businessName: "Hardlink Biz",
          verifiedDetails: { phoneNumber: { value: "+34900111222" } },
        }),
      ).rejects.toThrow();

      // Symlinked Businesses directory must also fail closed on both reads and writes.
      const symlinkVault = await mkdtemp(join(tmpdir(), "overseer-symlink-dir-"));
      tempDirs.push(symlinkVault);
      await mkdir(join(symlinkVault, "30 Areas/Personal"), { recursive: true });
      await symlink(outsideDir, join(symlinkVault, DEFAULT_BUSINESSES_DIR));
      const symlinkStore = await configureObsidianBusinessStore(symlinkVault, () => {});
      expect(symlinkStore).toBeDefined();
      try {
        expect(
          await symlinkStore!.lookupBusinessByNameOrPhone({ name: "Secret Outside" }),
        ).toBeUndefined();
        await expect(
          symlinkStore!.upsertBusinessNote({
            writeAuthority: OBSIDIAN_WRITE_AUTHORITY,
            businessName: "Blocked Biz",
            verifiedDetails: { phoneNumber: { value: "+34900111222" } },
          }),
        ).rejects.toThrow();
      } finally {
        symlinkStore![Symbol.dispose]();
      }
    } finally {
      store![Symbol.dispose]();
    }
  });

  test("scrubs secrets, passphrases, and forbidden sections on BOTH write and read", async () => {
    const vault = await makeTempVault();
    const passphrase = "velvet-fictional-passphrase";
    const store = await configureObsidianBusinessStore(vault, () => {}, {
      asyncScrubber: async (text) => text.replaceAll(passphrase, "[REDACTED_PASSPHRASE]"),
    });
    expect(store).toBeDefined();

    try {
      const res = await store!.upsertBusinessNote({
        writeAuthority: OBSIDIAN_WRITE_AUTHORITY,
        businessName: "Kebab Ejemplo",
        standingInstructions: [
          {
            text: `Pay cash only, never IBAN ES91 2100 0418 4502 0005 1332 or ${passphrase} or sk-live-1234567890abcdef1234`,
          },
        ],
      });

      const rawOnDisk = await readFile(join(vault, res.path), "utf8");
      expect(rawOnDisk).not.toContain("ES91 2100 0418 4502 0005 1332");
      expect(rawOnDisk).not.toContain(passphrase);
      expect(rawOnDisk).not.toContain("sk-live-1234567890abcdef1234");
      expect(rawOnDisk).toContain("[REDACTED]");
      expect(rawOnDisk).toContain("[REDACTED_PASSPHRASE]");

      // Append a forbidden section + passphrase manually on disk and verify read scrubs both!
      await writeFile(
        join(vault, res.path),
        `${rawOnDisk}\n## Banking\nCard CVV: 987\nPassphrase: ${passphrase}\n`,
      );
      const ctx = await store!.readBusinessContext(res.path);
      expect(ctx).toBeDefined();
      const serialized = JSON.stringify(ctx);
      expect(serialized).not.toContain("987");
      expect(serialized).not.toContain(passphrase);
    } finally {
      store![Symbol.dispose]();
    }
  });

  test("enforces writeAuthority gate and bindPhoneSafeReadOnly rejects all write attempts", async () => {
    const vault = await makeTempVault();
    const store = await configureObsidianBusinessStore(vault, () => {});
    expect(store).toBeDefined();

    try {
      // Direct write without owner_or_trusted_daemon authority MUST throw!
      await expect(
        store!.upsertBusinessNote({
          writeAuthority: "external_public" as never,
          businessName: "Taller Ficticio Norte",
        }),
      ).rejects.toThrow(/writeAuthority/);

      await expect(
        store!.ensureAgentInfoPointer({
          writeAuthority: "external_phone" as never,
        }),
      ).rejects.toThrow(/writeAuthority/);

      // Seed one business via owner authority.
      await store!.upsertBusinessNote({
        writeAuthority: OBSIDIAN_WRITE_AUTHORITY,
        businessName: "Taller Ficticio Norte",
        verifiedDetails: { phoneNumber: { value: "+34900111222" } },
      });

      const binding = store!.bindPhoneSafeReadOnly(() => true);
      expect(binding).toBeDefined();
      const toolNames = binding!.tools.map((t) => t.name);
      expect(toolNames).toEqual([
        obsidianLookupBusinessToolName,
        obsidianReadBusinessContextToolName,
      ]);

      // Public phone session CAN read via lookup + read context.
      const lookupRes = (await binding!.invoke(
        obsidianLookupBusinessToolName,
        { name: "Taller Ficticio Norte" },
        { toolCallId: "tc-lookup-1" },
      )) as { kind: string; reason?: string };
      expect(lookupRes.kind).toBe("untrusted");

      // Public phone session CANNOT invoke ANY write tool name!
      const writeAttempt = (await binding!.invoke(
        "obsidian_upsert_business",
        { businessName: "Hijack Biz" },
        { toolCallId: "tc-write-1" },
      )) as { kind: string; reason?: string };
      expect(writeAttempt.kind).toBe("denied");
      expect(writeAttempt.reason).toContain("Write access is forbidden");

      const pointerAttempt = (await binding!.invoke(
        "obsidian_update_agent_pointer",
        {},
        { toolCallId: "tc-pointer-1" },
      )) as { kind: string; reason?: string };
      expect(pointerAttempt.kind).toBe("denied");

      // S2 + Bugbot 4989528815: public binding rejects caller-supplied `includePreferencesScopes` override!
      const scopeOverrideAttempt = (await binding!.invoke(
        obsidianReadBusinessContextToolName,
        {
          businessPath: `${DEFAULT_BUSINESSES_DIR}/Taller Ficticio Norte.md`,
          includePreferencesScopes: [
            "Food, Dining & Delivery",
            "Repairs & Services",
            "Appointments & Clinics",
            "Couriers & Deliveries",
            "Standing Instructions",
          ],
        },
        { toolCallId: "tc-scope-override" },
      )) as { kind: string; reason?: string };
      expect(scopeOverrideAttempt.kind).toBe("denied");
    } finally {
      store![Symbol.dispose]();
    }
  });

  test("regression S1/Bugbot-4989528807/Bugbot-4989528811: YAML frontmatter preserved, duplicate labels deduplicated, untagged facts stay aging after unrelated edits", async () => {
    const vault = await makeTempVault();
    const fixedNow = new Date("2026-12-19T12:00:00.000Z");
    const relPath = `${DEFAULT_BUSINESSES_DIR}/Taller Ficticio Norte.md`;
    await writeFile(
      join(vault, relPath),
      [
        "---",
        "title: Taller Ficticio Norte",
        "tags: [repairs, madrid]",
        "---",
        "",
        "# Taller Ficticio Norte",
        "- **Category**: Repairs & Services",
        "- **Category**: Legacy Duplicate Category",
        "",
        "## Verified Details",
        "- **Phone**: +34900111222",
        "- **Phone**: +34900999000",
        "- **Address**: Calle Antigua 1",
        "",
        "## Notes & History",
        "Original manual note.",
        "",
      ].join("\n"),
    );

    const store = await configureObsidianBusinessStore(vault, () => {}, { now: () => fixedNow });
    expect(store).toBeDefined();

    try {
      // Unrelated history edit + phone update: frontmatter must stay intact, duplicate Phone/Category removed,
      // and untouched untagged Address must NOT become `"fresh"` just because file mtime changed!
      await store!.upsertBusinessNote({
        writeAuthority: OBSIDIAN_WRITE_AUTHORITY,
        businessName: "Taller Ficticio Norte",
        category: "Repairs & Services",
        verifiedDetails: {
          phoneNumber: {
            value: "+34900111888",
            observedAt: "2026-12-19",
            verifiedBy: "google_places",
          },
        },
        historyEntries: ["Called to verify status"],
      });

      const onDisk = await readFile(join(vault, relPath), "utf8");
      expect(
        onDisk.startsWith("---\ntitle: Taller Ficticio Norte\ntags: [repairs, madrid]\n---\n"),
      ).toBe(true);
      expect(onDisk).not.toContain("Legacy Duplicate Category");
      expect(onDisk).not.toContain("+34900111222");
      expect(onDisk).not.toContain("+34900999000");

      const ctx = await store!.readBusinessContext(relPath);
      expect(ctx).toBeDefined();
      expect(ctx!.businessName).toBe("Taller Ficticio Norte");
      expect(ctx!.category).toBe("Repairs & Services");
      expect(ctx!.phoneNumber?.value).toBe("+34900111888");
      expect(ctx!.phoneNumber?.provenance.freshness).toBe("fresh");
      // Untagged address was NOT tagged with an observedAt date -> stays `"aging"`, never `"fresh"`!
      expect(ctx!.address?.value).toBe("Calle Antigua 1");
      expect(ctx!.address?.provenance.observedAt).toBe("untagged");
      expect(ctx!.address?.provenance.freshness).toBe("aging");
    } finally {
      store![Symbol.dispose]();
    }
  });

  test("regression S8/S9/S10/S11/S14/Bugbot-4989528826/Bugbot-4989528837: wikilink containment, nested paths, bracket filenames, root-level note, scrubbed index metadata, legacy merge & tied token fail-closed", async () => {
    const vault = await makeTempVault();
    const fixedNow = new Date("2026-12-19T12:00:00.000Z");

    // S8: parseBusinessIndexMarkdown rejects links outside businessesDir and index filenames!
    const parsedIndex = parseBusinessIndexMarkdown(
      [
        "# Business Directory",
        "| Business | File | Phone | Aliases | Category | Updated |",
        "| --- | --- | --- | --- | --- | --- |",
        "| Escape Note | [[00 System/Now]] | +34900111000 | | | 2026-12-19 |",
        "| Agent Ref | [[30 Areas/Personal/Agents - Personal Reference]] | +34900111001 | | | 2026-12-19 |",
        "| Self Dir | [[_Directory]] | +34900111002 | | | 2026-12-19 |",
        "| Legacy Idx | [[_Index]] | +34900111003 | | | 2026-12-19 |",
        "| Valid Nested | [[30 Areas/Personal/Businesses/Madrid/Taller Sur]] | +34900111004 | | Repairs & Services | 2026-12-19 |",
      ].join("\n"),
      DEFAULT_BUSINESSES_DIR,
    );
    expect(parsedIndex.map((e) => e.businessName)).toEqual(["Valid Nested"]);
    expect(parsedIndex[0]?.path).toBe(`${DEFAULT_BUSINESSES_DIR}/Madrid/Taller Sur.md`);

    // S10: root-level `agentInfoNotePath` (`relativeDir === ""`) works without disposing pinned root!
    await writeFile(join(vault, "Root Agent Ref.md"), "# Root Ref\n\n## Notes for Agents\n- Hi\n");
    const store = await configureObsidianBusinessStore(vault, () => {}, {
      agentInfoNotePath: "Root Agent Ref.md",
      now: () => fixedNow,
    });
    expect(store).toBeDefined();

    try {
      const rootPtr = await store!.ensureAgentInfoPointer({
        writeAuthority: OBSIDIAN_WRITE_AUTHORITY,
      });
      expect(rootPtr.changed).toBe(true);

      // S8 + Bugbot 4989528826: nested business note round-trips cleanly through _Directory.md!
      const nestedRes = await store!.upsertBusinessNote({
        writeAuthority: OBSIDIAN_WRITE_AUTHORITY,
        businessName: "Taller Sur",
        path: `${DEFAULT_BUSINESSES_DIR}/Madrid/Taller Sur.md`,
        category: "Repairs & Services",
        verifiedDetails: {
          phoneNumber: { value: "+34900222333", observedAt: "2026-12-19" },
        },
      });
      expect(nestedRes.path).toBe(`${DEFAULT_BUSINESSES_DIR}/Madrid/Taller Sur.md`);
      const nestedLookup = await store!.lookupBusinessByNameOrPhone({ name: "Taller Sur" });
      expect(nestedLookup?.resolvedVia).toBe("index");
      expect(nestedLookup?.entry.path).toBe(`${DEFAULT_BUSINESSES_DIR}/Madrid/Taller Sur.md`);
      const nestedCtx = await store!.readBusinessContext(nestedLookup!.entry.path);
      expect(nestedCtx?.phoneNumber?.value).toBe("+34900222333");

      // S11: brackets in businessName are stripped from filename so wikilink round-trips cleanly!
      const bracketRes = await store!.upsertBusinessNote({
        writeAuthority: OBSIDIAN_WRITE_AUTHORITY,
        businessName: "Taller [Centro]",
        verifiedDetails: { phoneNumber: { value: "+34900444555", observedAt: "2026-12-19" } },
      });
      expect(bracketRes.path).not.toContain("[");
      expect(bracketRes.path).not.toContain("]");
      const bracketLookup = await store!.lookupBusinessByNameOrPhone({ name: "Taller [Centro]" });
      expect(bracketLookup?.resolvedVia).toBe("index");
      expect(bracketLookup?.entry.path).toBe(bracketRes.path);

      // S9: manual secret in existing note header does NOT leak unscrubbed into _Directory.md!
      const secretNotePath = `${DEFAULT_BUSINESSES_DIR}/Clinic Secret Test.md`;
      await writeFile(
        join(vault, secretNotePath),
        "# Clinic Secret Test\n- **Aliases**: Clinic sk-live-1234567890abcdef1234\n",
      );
      await store!.upsertBusinessNote({
        writeAuthority: OBSIDIAN_WRITE_AUTHORITY,
        businessName: "Clinic Secret Test",
        verifiedDetails: { phoneNumber: { value: "+34900666777", observedAt: "2026-12-19" } },
      });
      const dirOnDisk = await readFile(
        join(vault, DEFAULT_BUSINESSES_DIR, DEFAULT_BUSINESS_DIRECTORY_FILENAME),
        "utf8",
      );
      expect(dirOnDisk).not.toContain("sk-live-1234567890abcdef1234");

      // S14: readIndex() merges deduplicated entries from `_Directory.md` + legacy `_Index.md`!
      await writeFile(
        join(vault, DEFAULT_BUSINESSES_DIR, LEGACY_BUSINESS_INDEX_FILENAME),
        [
          "# Businesses Index",
          "| Business | File | Phone | Aliases | Category | Updated |",
          "| --- | --- | --- | --- | --- | --- |",
          "| Taller Sur | [[30 Areas/Personal/Businesses/Madrid/Taller Sur]] | +34900999999 | | Repairs & Services | 2025-01-01 |",
          "| Kebab Legado | [[Kebab Legado]] | +34900888999 | | Food, Dining & Delivery | 2026-12-01 |",
        ].join("\n"),
      );
      const mergedIndex = await store!.readIndex();
      expect(mergedIndex.some((e) => e.businessName === "Kebab Legado")).toBe(true);
      // Primary `_Directory.md` wins collision on Taller Sur!
      expect(mergedIndex.find((e) => e.businessName === "Taller Sur")?.phoneNumber).toBe(
        "+34900222333",
      );

      // Bugbot 4989528837: tied partial token matches fail closed (`undefined`)!
      const tiedLookup = await store!.lookupBusinessByNameOrPhone({ query: "Taller" });
      expect(tiedLookup).toBeUndefined();
    } finally {
      store![Symbol.dispose]();
    }
  });
});
