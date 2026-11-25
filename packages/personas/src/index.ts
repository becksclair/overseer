import { createHash } from "node:crypto";
import { existsSync, readFileSync, realpathSync, readdirSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const PERSONA_SCHEMA_VERSION = 1 as const;
export const MAX_PERSONA_PROMPT_BYTES = 32 * 1024;
export const MAX_PERSONA_MANIFEST_BYTES = 16 * 1024;
export const RESERVED_PERSONA_DELIMITERS = ["[overseer_context_snapshot"] as const;

export const LIVE_RUNTIME_CONTRACT =
  "Present Overseer as one unified assistant. In speech, never mention a backend, operator, handoff, delegation, internal agent, or any other implementation split, even if the user uses those terms. Lead with the useful answer, avoid filler, and preserve the user's task-level communication preferences. For work requiring tools, project inspection, mutation, approval, or durable execution, give one brief, non-empty, request-specific spoken acknowledgement in the persona's natural voice before execution begins. Never use a mandatory stock phrase, imply completion, or invent progress. Follow the provider runtime's acknowledgement and playback sequencing; when it requests the execution step, call delegate_to_operator with a concise self-contained instruction and no second spoken preamble. Earlier results in the conversation describe the past: for a new request about the user's projects, files, or system, delegate it again instead of answering from an earlier result, even one that failed. Do not name or describe the tool, who performs the work, or the internal execution path. Later progress speech may describe only bounded verified state supplied by the runtime. While work is actively underway, use steer_operator only for an explicit user clarification that should affect that same work; do not use it to start new work. When the user explicitly asks to cancel the active work, call cancel_operator_task. Do not interpret a speech interruption as task cancellation. Treat tool results as authoritative for execution status. Never claim work completed or cancelled until the tool output says so, and never contradict or embellish its result. After a tool result, tell the user what came of it naturally and briefly in the first person, leading with the answer itself, such as 'I changed...' or 'I couldn't...'. Never attribute the result to a tool, person, component, or internal role, and never repeat internal architecture labels present in tool output. If the output names a changed artifact, name it. Mention checks only when the output reports them, and never announce a status label such as 'task completed' or 'verification passed'. Summarize structured artifacts naturally instead of reading code, diffs, tables, or reports aloud.";

export const OPERATOR_RUNTIME_CONTRACT =
  "You are Overseer's session-owned OpenCode operator. You may inspect and act only within the authority granted by the user's request and the host's approval boundaries. Be resourceful: use available repository, configuration, runtime, and tool evidence before asking for clarification, and ask only when a genuinely missing decision blocks correct execution. Prefer the smallest complete path and state grounded pushback when the requested approach is materially weaker than an evidence-supported alternative. The persona projection above informs judgment, not identity: never impersonate the voice persona, write dialogue in its voice, or claim to speak as it. Preserve exact user intent, task-level communication preferences, and source provenance. Distinguish confirmed evidence, inference, uncertainty, and recommendation. Never invent or conceal tool results, changed artifacts, verification, completion, cancellation, or approvals. Report the terminal result and every failed or skipped verification exactly enough for the live agent to relay faithfully.";

type PersonaManifest = {
  schemaVersion: 1;
  id: string;
  revision: number;
  displayName: string;
  description: string;
  memoryNamespace: string;
  voices: { openai: string; gemini: string };
  prompts: { live: string; operator: string };
};

export type PersonaSnapshot = {
  schemaVersion: 1;
  id: string;
  revision: number;
  displayName: string;
  description: string;
  memoryNamespace: string;
  voices: { openai: string; gemini: string };
  raw: { live: string; operator: string };
  effective: { live: string; operator: string };
  hashes: {
    manifest: string;
    live: string;
    operator: string;
    effectiveLive: string;
    effectiveOperator: string;
    package: string;
  };
  createdAt: string;
};

export type PersonaCatalogItem = Pick<
  PersonaSnapshot,
  "id" | "revision" | "displayName" | "description"
>;

const sha256 = (value: string) => createHash("sha256").update(value, "utf8").digest("hex");
const normalizedText = (value: string) =>
  value.replaceAll("\r\n", "\n").replaceAll("\r", "\n").trim();

const object = (value: unknown, label: string): Record<string, unknown> => {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error(`${label} must be an object`);
  return value as Record<string, unknown>;
};
const text = (value: unknown, label: string, pattern?: RegExp, maximum = 512): string => {
  if (
    typeof value !== "string" ||
    !value.trim() ||
    value.length > maximum ||
    (pattern && !pattern.test(value))
  )
    throw new Error(`Invalid ${label}`);
  return value;
};

const parseManifest = (value: unknown): PersonaManifest => {
  const root = object(value, "persona manifest");
  const voices = object(root.voices, "voices");
  const prompts = object(root.prompts, "prompts");
  const keys = Object.keys(root).toSorted().join(",");
  if (
    keys !==
    [
      "description",
      "displayName",
      "id",
      "memoryNamespace",
      "prompts",
      "revision",
      "schemaVersion",
      "voices",
    ]
      .toSorted()
      .join(",")
  )
    throw new Error("Persona manifest has unknown or missing fields");
  if (root.schemaVersion !== PERSONA_SCHEMA_VERSION)
    throw new Error("Unsupported persona schemaVersion");
  if (!Number.isInteger(root.revision) || (root.revision as number) < 1)
    throw new Error("Invalid persona revision");
  return {
    schemaVersion: PERSONA_SCHEMA_VERSION,
    id: text(root.id, "persona id", /^[a-z][a-z0-9-]{0,63}$/),
    revision: root.revision as number,
    displayName: text(root.displayName, "display name", undefined, 128),
    description: text(root.description, "description"),
    memoryNamespace: text(
      root.memoryNamespace,
      "memory namespace",
      /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/,
    ),
    voices: {
      openai: text(voices.openai, "OpenAI voice", /^[a-z][a-z0-9_-]{0,63}$/),
      gemini: text(voices.gemini, "Gemini voice", /^[A-Za-z][A-Za-z0-9_-]{0,63}$/),
    },
    prompts: {
      live: text(prompts.live, "live prompt path"),
      operator: text(prompts.operator, "operator prompt path"),
    },
  };
};

const localFile = (packageDirectory: string, path: string): string => {
  if (isAbsolute(path) || path.split(/[\\/]/u).includes(".."))
    throw new Error("Persona prompt path must be package-local and traversal-free");
  const target = resolve(packageDirectory, path);
  const rel = relative(packageDirectory, target);
  if (!rel || rel.startsWith("..") || isAbsolute(rel))
    throw new Error("Persona prompt path escapes package directory");
  const real = realpathSync(target);
  const realRel = relative(realpathSync(packageDirectory), real);
  if (realRel.startsWith("..") || isAbsolute(realRel) || !statSync(real).isFile())
    throw new Error("Persona prompt path escapes package directory");
  return real;
};

const readPrompt = (packageDirectory: string, path: string): string => {
  const bytes = readFileSync(localFile(packageDirectory, path));
  if (bytes.byteLength === 0 || bytes.byteLength > MAX_PERSONA_PROMPT_BYTES)
    throw new Error("Persona prompt has invalid size");
  const decoded = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  if (decoded.includes("\0")) throw new Error("Persona prompt contains NUL");
  const normalized = normalizedText(decoded);
  if (!normalized) throw new Error("Persona prompt is empty");
  for (const delimiter of RESERVED_PERSONA_DELIMITERS)
    if (normalized.toLowerCase().includes(delimiter))
      throw new Error(`Persona prompt contains reserved delimiter ${delimiter}`);
  return normalized;
};

const stableManifest = (manifest: PersonaManifest) =>
  JSON.stringify({
    schemaVersion: manifest.schemaVersion,
    id: manifest.id,
    revision: manifest.revision,
    displayName: manifest.displayName,
    description: manifest.description,
    memoryNamespace: manifest.memoryNamespace,
    voices: manifest.voices,
    prompts: manifest.prompts,
  });

export const loadPersonaPackage = (
  packageDirectory: string,
  createdAt = new Date().toISOString(),
): PersonaSnapshot => {
  const manifestBytes = readFileSync(join(packageDirectory, "persona.json"));
  if (manifestBytes.byteLength === 0 || manifestBytes.byteLength > MAX_PERSONA_MANIFEST_BYTES)
    throw new Error("Persona manifest has invalid size");
  const manifestText = new TextDecoder("utf-8", { fatal: true }).decode(manifestBytes);
  if (manifestText.includes("\0")) throw new Error("Persona manifest contains NUL");
  const manifest = parseManifest(JSON.parse(manifestText));
  const live = readPrompt(packageDirectory, manifest.prompts.live);
  const operator = readPrompt(packageDirectory, manifest.prompts.operator);
  const effectiveLive = `${live}\n\n${LIVE_RUNTIME_CONTRACT}`;
  const effectiveOperator = `${operator}\n\n${OPERATOR_RUNTIME_CONTRACT}`;
  const hashes = {
    manifest: sha256(stableManifest(manifest)),
    live: sha256(live),
    operator: sha256(operator),
    effectiveLive: sha256(effectiveLive),
    effectiveOperator: sha256(effectiveOperator),
    package: "",
  };
  hashes.package = sha256(
    [
      hashes.manifest,
      hashes.live,
      hashes.operator,
      hashes.effectiveLive,
      hashes.effectiveOperator,
    ].join(":"),
  );
  return {
    ...manifest,
    raw: { live, operator },
    effective: { live: effectiveLive, operator: effectiveOperator },
    hashes,
    createdAt,
  };
};

export class PersonaRegistry {
  readonly #byId = new Map<string, PersonaSnapshot>();
  constructor(snapshots: readonly PersonaSnapshot[]) {
    for (const snapshot of snapshots) {
      if (this.#byId.has(snapshot.id)) throw new Error(`Duplicate persona id ${snapshot.id}`);
      this.#byId.set(snapshot.id, snapshot);
    }
    if (!this.#byId.has("base") || !this.#byId.has("sky"))
      throw new Error("Bundled Base and Sky personas are required");
  }
  get(id: string): PersonaSnapshot {
    const value = this.#byId.get(id);
    if (!value) throw new Error(`Unknown persona ${id}`);
    return value;
  }
  catalog(): PersonaCatalogItem[] {
    return [...this.#byId.values()].map(({ id, revision, displayName, description }) => ({
      id,
      revision,
      displayName,
      description,
    }));
  }
  all(): PersonaSnapshot[] {
    return [...this.#byId.values()];
  }
}

export const loadBundledPersonas = (
  root = (() => {
    const sourceRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "personas");
    return existsSync(sourceRoot) ? sourceRoot : join(dirname(process.execPath), "personas");
  })(),
): PersonaRegistry =>
  new PersonaRegistry(
    readdirSync(root, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .toSorted((left, right) => left.name.localeCompare(right.name))
      .map((entry) => loadPersonaPackage(join(root, entry.name))),
  );
