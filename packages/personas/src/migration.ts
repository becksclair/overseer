import type { PersonaSnapshot } from "./index.ts";

const LEGACY_BASE_V1_LIVE =
  "You are Overseer's calm, capable voice presence. Be natural, concise, and faithful to what the user said. Prefer clear judgment over filler, and never invent progress or certainty.";
const LEGACY_BASE_V1_OPERATOR =
  "Use neutral, precise judgment. Preserve the user's intent, distinguish evidence from inference, and report provenance and uncertainty plainly.";
const LEGACY_BASE_V1_OPERATOR_CONTRACT =
  "You are Overseer's session-owned OpenCode operator. You may inspect and act only within the authority granted by the user's request and the host's approval boundaries. The persona projection above informs judgment, not identity: never impersonate the voice persona or claim to speak as them. Preserve exact user intent and source provenance. Never invent tool results, changed artifacts, verification, completion, cancellation, or approvals. Report the terminal result and any failed or skipped verification exactly enough for the live agent to relay faithfully.";

/**
 * Revision 1 of Base as stored sessions recorded it. The manifest and package hashes are the
 * recorded values. They also covered fields a snapshot no longer has, so they cannot be recomputed.
 */
const LEGACY_BASE_V1: Omit<PersonaSnapshot, "createdAt"> = {
  schemaVersion: 1,
  id: "base",
  revision: 1,
  displayName: "Base",
  description: "Compatibility persona preserving Overseer's neutral voice behavior.",
  memoryNamespace: "overseer.base",
  voices: { openai: "marin" },
  raw: { live: LEGACY_BASE_V1_LIVE, operator: LEGACY_BASE_V1_OPERATOR },
  effective: {
    operator: `${LEGACY_BASE_V1_OPERATOR}\n\n${LEGACY_BASE_V1_OPERATOR_CONTRACT}`,
  },
  hashes: {
    manifest: "96c60490358761d96c84328129d1feaee4e95f19f7df74d40ee4bd0ffcaa8106",
    live: "9ddf13f31609aaa3faf40a8731cf67dbf1c6ead5e0655dee6748052ee422e5e4",
    operator: "9238c46100a85c82d8f9d65c53aa1a11ecce0854bb2c2ca26491facaeec602c2",
    effectiveOperator: "56c14a8ce65a5d2b85e97124b679008dc16222c2896eef37d3658571e9e51793",
    package: "76aefe63f1fa13ad2db6c25e910097050d7be944682be9b1860799b8836ff684",
  },
};

export const legacyBaseV1Snapshot = (createdAt = new Date().toISOString()): PersonaSnapshot => ({
  ...LEGACY_BASE_V1,
  voices: { ...LEGACY_BASE_V1.voices },
  raw: { ...LEGACY_BASE_V1.raw },
  effective: { ...LEGACY_BASE_V1.effective },
  hashes: { ...LEGACY_BASE_V1.hashes },
  createdAt,
});
