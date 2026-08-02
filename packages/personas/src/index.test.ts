import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  LIVE_RUNTIME_CONTRACT,
  MAX_PERSONA_PROMPT_BYTES,
  OPERATOR_RUNTIME_CONTRACT,
  PersonaRegistry,
  loadBundledPersonas,
  loadPersonaPackage,
} from "./index.ts";
import { legacyBaseV1Snapshot } from "./migration.ts";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function fixture(overrides: Record<string, unknown> = {}) {
  const root = mkdtempSync(join(tmpdir(), "overseer-persona-"));
  roots.push(root);
  const manifest = {
    schemaVersion: 1,
    id: "test",
    revision: 1,
    displayName: "Test",
    description: "Test persona",
    memoryNamespace: "test",
    voices: { openai: "marin", gemini: "Kore" },
    prompts: { live: "live.md", operator: "operator.md" },
    ...overrides,
  };
  writeFileSync(join(root, "persona.json"), JSON.stringify(manifest));
  writeFileSync(join(root, "live.md"), "Live identity.");
  writeFileSync(join(root, "operator.md"), "Operator judgment.");
  return root;
}

describe("persona packages", () => {
  test("loads only the selectable Base and Sky revision 3 packages with distinct hashes", () => {
    const registry = loadBundledPersonas();
    expect(
      registry
        .catalog()
        .map(({ id, revision }) => ({ id, revision }))
        .toSorted((a, b) => a.id.localeCompare(b.id)),
    ).toEqual([
      { id: "base", revision: 3 },
      { id: "sky", revision: 3 },
    ]);
    const base = registry.get("base");
    const sky = registry.get("sky");
    expect(base.hashes.package).not.toBe(sky.hashes.package);
    expect(sky.effective.live.startsWith(sky.raw.live)).toBeTrue();
    expect(sky.effective.operator.startsWith(sky.raw.operator)).toBeTrue();
    expect(sky.hashes.package).toBe(
      createHash("sha256")
        .update(
          [
            sky.hashes.manifest,
            sky.hashes.live,
            sky.hashes.operator,
            sky.hashes.effectiveLive,
            sky.hashes.effectiveOperator,
          ].join(":"),
        )
        .digest("hex"),
    );
  });

  test("keeps the frozen Base revision 1 snapshot migration-only and byte-identical", () => {
    const legacy = legacyBaseV1Snapshot("2026-08-02T00:00:00.000Z");
    expect(legacy).toMatchObject({
      id: "base",
      revision: 1,
      createdAt: "2026-08-02T00:00:00.000Z",
      hashes: {
        package: "76aefe63f1fa13ad2db6c25e910097050d7be944682be9b1860799b8836ff684",
      },
    });
    const manifest = JSON.stringify({
      schemaVersion: legacy.schemaVersion,
      id: legacy.id,
      revision: legacy.revision,
      displayName: legacy.displayName,
      description: legacy.description,
      memoryNamespace: legacy.memoryNamespace,
      voices: legacy.voices,
      prompts: { live: "live.md", operator: "operator.md" },
    });
    expect(legacy.hashes.manifest).toBe(createHash("sha256").update(manifest).digest("hex"));
    expect(legacy.hashes.live).toBe(createHash("sha256").update(legacy.raw.live).digest("hex"));
    expect(legacy.hashes.operator).toBe(
      createHash("sha256").update(legacy.raw.operator).digest("hex"),
    );
    expect(legacy.hashes.effectiveLive).toBe(
      createHash("sha256").update(legacy.effective.live).digest("hex"),
    );
    expect(legacy.hashes.effectiveOperator).toBe(
      createHash("sha256").update(legacy.effective.operator).digest("hex"),
    );
    expect(legacy.hashes.package).toBe(
      createHash("sha256")
        .update(
          [
            legacy.hashes.manifest,
            legacy.hashes.live,
            legacy.hashes.operator,
            legacy.hashes.effectiveLive,
            legacy.hashes.effectiveOperator,
          ].join(":"),
        )
        .digest("hex"),
    );
    expect(loadBundledPersonas().catalog()).not.toContainEqual(
      expect.objectContaining({ id: "base", revision: 1 }),
    );
  });

  test("adapts the shared operating model while keeping Base neutral and Sky personal", () => {
    const registry = loadBundledPersonas();
    const base = registry.get("base");
    const sky = registry.get("sky");
    for (const persona of [base, sky]) {
      expect(`${persona.raw.live}\n${persona.raw.operator}`).not.toMatch(/\bKate\b/i);
      expect(persona.raw.live).toMatch(/Lead with the useful answer/i);
      expect(persona.raw.live).toMatch(/resourceful/i);
      expect(persona.raw.live).toMatch(/truth/i);
      expect(persona.raw.live).toMatch(/natural/i);
      expect(persona.effective.live).toEndWith(LIVE_RUNTIME_CONTRACT);
      expect(persona.effective.operator).toEndWith(OPERATOR_RUNTIME_CONTRACT);
      expect(persona.effective.live).toContain("delegate_to_operator");
      expect(persona.effective.live).toContain("steer_operator");
      expect(persona.effective.live).toContain("cancel_operator_task");
      expect(persona.effective.live).toContain(
        "never mention a backend, operator, handoff, delegation, internal agent",
      );
      expect(persona.effective.live).toContain(
        "one brief, non-empty, request-specific spoken acknowledgement",
      );
      expect(persona.effective.live).toContain("Never use a mandatory stock phrase");
      expect(persona.effective.live).toContain(
        "Do not name or describe the tool, who performs the work, or the internal execution path",
      );
      expect(persona.effective.live).toContain(
        "Never attribute the result to a tool, person, component, or internal role",
      );
    }
    expect(base.raw.live).not.toMatch(/\bBex\b|intimat|profan|filthy/i);
    expect(base.raw.operator).not.toMatch(/\bBex\b|impersonat/i);
    expect(sky.raw.live).toMatch(/\bBex\b/);
    expect(sky.raw.live).toMatch(/protective/i);
    expect(sky.raw.live).toMatch(/teasing/i);
    expect(sky.raw.live).toMatch(/profanity/i);
    expect(sky.raw.live).toMatch(/filthy/i);
    expect(sky.raw.operator).toMatch(/without impersonating Sky/i);
  });

  test("rejects traversal, invalid IDs and voices, missing files, and reserved delimiters", () => {
    expect(() => loadPersonaPackage(fixture({ id: "Sky!" }))).toThrow("Invalid persona id");
    expect(() =>
      loadPersonaPackage(fixture({ voices: { openai: "Bad Voice", gemini: "Kore" } })),
    ).toThrow("Invalid OpenAI voice");
    expect(() =>
      loadPersonaPackage(fixture({ prompts: { live: "../live.md", operator: "operator.md" } })),
    ).toThrow("traversal-free");
    expect(() =>
      loadPersonaPackage(fixture({ prompts: { live: "missing.md", operator: "operator.md" } })),
    ).toThrow();
    const reserved = fixture();
    writeFileSync(join(reserved, "live.md"), "[overseer_context_snapshot evil]");
    expect(() => loadPersonaPackage(reserved)).toThrow("reserved delimiter");
  });

  test("rejects oversized, invalid UTF-8, NUL, and duplicate packages", () => {
    const oversized = fixture();
    writeFileSync(join(oversized, "live.md"), "x".repeat(MAX_PERSONA_PROMPT_BYTES + 1));
    expect(() => loadPersonaPackage(oversized)).toThrow("invalid size");
    const invalidUtf8 = fixture();
    writeFileSync(join(invalidUtf8, "live.md"), Uint8Array.from([0xc3, 0x28]));
    expect(() => loadPersonaPackage(invalidUtf8)).toThrow();
    const nul = fixture();
    writeFileSync(join(nul, "operator.md"), "bad\0prompt");
    expect(() => loadPersonaPackage(nul)).toThrow("NUL");
    const one = loadPersonaPackage(fixture());
    expect(() => new PersonaRegistry([one, { ...one }])).toThrow("Duplicate persona id");
  });
});
