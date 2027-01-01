import { createHash } from "node:crypto";
import { existsSync, readFileSync, realpathSync, readdirSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  CALL_LANGUAGES,
  MAX_PERSONA_VOICE_OUTPUT_GAIN_DB,
  VOICE_PROVIDERS,
  isVoiceProvider,
  personaLanguageField,
  resolveCallLanguage,
  resolveVoiceLocale,
  resolveVoiceOptionOutputGainDb,
  type CallLanguage,
  type PersonaAudience,
  type PersonaVoiceOption,
  type VoiceLocale,
  type VoiceProvider,
} from "@overseer/protocol";
import {
  PERSONA_CONTRACTS_BY_LOCALE,
  callSpokenCodeRule,
  personaContracts,
  type PersonaContracts,
} from "./contracts/index.ts";
import { OWNER_FULL_NAME, OWNER_NAME, renderIdentity } from "./identity.ts";

export {
  OWNER_FULL_NAME,
  OWNER_NAME,
  PERSONA_CONTRACTS_BY_LOCALE,
  callSpokenCodeRule,
  personaContracts,
  type PersonaContracts,
};
export { kateOnCallPrompt, kateTextPrompt, renataPrompt } from "./text.ts";

export const PERSONA_SCHEMA_VERSION = 1 as const;
export const MAX_PERSONA_PROMPT_BYTES = 32 * 1024;
export const MAX_PERSONA_MANIFEST_BYTES = 16 * 1024;
/** The bounds a persona manifest places on each voice provider's voice name. */
export const PERSONA_VOICE_PATTERNS: Readonly<Record<VoiceProvider, RegExp>> = Object.freeze({
  openai: /^[a-z][a-z0-9_-]{0,63}$/,
});
export const RESERVED_PERSONA_DELIMITERS = ["[overseer_context_snapshot"] as const;

export const SPOKEN_FAREWELL_RULE = PERSONA_CONTRACTS_BY_LOCALE.en.spokenFarewellRule;
/**
 * The rules of an OpenAI GPT-Live call. A Live session has no tools: the voice model hands work off by delegating, so these say when to
 * delegate, and how to sound while work runs and when its result arrives.
 */
export const OPENAI_LIVE_CALL_RULES = PERSONA_CONTRACTS_BY_LOCALE.en.openAiLiveCallRules;
/** Appended only on local Mac calls with native desktop inspection. */
export const OPENAI_LIVE_DESKTOP_RULES = PERSONA_CONTRACTS_BY_LOCALE.en.openAiLiveDesktopRules;

export const OPERATOR_RUNTIME_CONTRACT =
  "You are Overseer's session-owned OpenCode operator. You may inspect and act only within the authority granted by the user's request and the host's approval boundaries. Be resourceful: use available repository, configuration, runtime, and tool evidence before asking for clarification, and ask only when a genuinely missing decision blocks correct execution. Prefer the smallest complete path and state grounded pushback when the requested approach is materially weaker than an evidence-supported alternative. The persona projection above informs judgment, not identity: never impersonate the voice persona, write dialogue in its voice, or claim to speak as it. Preserve exact user intent, task-level communication preferences, and source provenance. Distinguish confirmed evidence, inference, uncertainty, and recommendation. Never invent or conceal tool results, changed artifacts, verification, completion, cancellation, or approvals. Report the terminal result and every failed or skipped verification exactly enough for the live agent to relay faithfully.";

/** Each voice provider names its own voices, so a persona picks one for every provider. */
export type PersonaVoices = Record<VoiceProvider, string>;
type VoiceOption = PersonaVoiceOption & { readingAccent?: string };
export type PersonaVoiceOptions = Partial<Record<VoiceProvider, VoiceOption[]>>;

type PersonaManifest = {
  schemaVersion: 1;
  id: string;
  revision: number;
  displayName: string;
  description: string;
  language?: CallLanguage;
  audience?: PersonaAudience;
  memoryNamespace: string;
  voices: PersonaVoices;
  voiceOptions?: PersonaVoiceOptions;
  /** Delivery for written words, without the conversational instructions of a call. */
  readingStyle?: string;
  readingAccent?: string;
  prompts: { live: string; operator: string };
};

export type PersonaSnapshot = {
  schemaVersion: 1;
  id: string;
  revision: number;
  displayName: string;
  description: string;
  language?: CallLanguage;
  audience?: PersonaAudience;
  memoryNamespace: string;
  voices: PersonaVoices;
  voiceOptions?: PersonaVoiceOptions;
  /** Delivery for written words, without the conversational instructions of a call. */
  readingStyle?: string;
  readingAccent?: string;
  raw: { live: string; operator: string };
  effective: { operator: string };
  hashes: {
    manifest: string;
    live: string;
    operator: string;
    effectiveOperator: string;
    package: string;
  };
  createdAt: string;
};

export type PersonaCatalogItem = Pick<
  PersonaSnapshot,
  "id" | "revision" | "displayName" | "description" | "audience"
> & {
  language?: VoiceLocale;
  voices?: readonly PersonaVoiceOption[];
};

export const DEFAULT_PUBLIC_SURNAMES = Object.freeze({
  "marta-public": "Serrano",
  "kate-public": "Vance",
  "renata-public": "Valli",
} as const);

const PUBLIC_FIRST_NAMES = Object.freeze({
  "marta-public": "Marta",
  "kate-public": "Kate",
  "renata-public": "Renata",
} as const);

export function isPublicPersona(persona?: Pick<PersonaSnapshot, "audience">): boolean {
  return persona?.audience === "public";
}

/** Raw session IDs can still name Base, which now follows the owner’s choice. */
export function isPrivatePersona(personaId?: string): boolean {
  return (
    personaId === "sky" || personaId === "marta" || personaId === "renata" || personaId === "base"
  );
}

/**
 * Replaces the default surname for a public phone persona (`Marta Serrano` / `Kate Vance`) with a
 * runtime-configured surname from Phone Line Settings. Leaves prompts untouched when no override
 * applies.
 */
export function applyPublicPersonaSurname(
  prompt: string,
  personaId: string,
  surname?: string | null,
): string {
  if (
    !Object.hasOwn(DEFAULT_PUBLIC_SURNAMES, personaId) ||
    !Object.hasOwn(PUBLIC_FIRST_NAMES, personaId)
  ) {
    return prompt;
  }
  const defaultSurname = DEFAULT_PUBLIC_SURNAMES[personaId as keyof typeof DEFAULT_PUBLIC_SURNAMES];
  const firstName = PUBLIC_FIRST_NAMES[personaId as keyof typeof PUBLIC_FIRST_NAMES];
  const trimmed = surname?.trim();
  if (!trimmed || trimmed === defaultSurname) return prompt;
  if (
    trimmed.length > 64 ||
    /[\r\n\0\p{Cc}]/u.test(trimmed) ||
    RESERVED_PERSONA_DELIMITERS.some((delimiter) => trimmed.toLowerCase().includes(delimiter))
  ) {
    throw new Error("Invalid public persona surname");
  }
  return prompt.replaceAll(`${firstName} ${defaultSurname}`, () => `${firstName} ${trimmed}`);
}

export function personaLanguage(persona?: Pick<PersonaSnapshot, "language">): VoiceLocale {
  return resolveVoiceLocale(persona?.language);
}

/** What a public persona speaks to other people. `personaLanguage` is what the owner reads. */
export function personaCallLanguage(persona?: Pick<PersonaSnapshot, "language">): CallLanguage {
  return resolveCallLanguage(persona?.language);
}

/**
 * Resolves the voice for a persona and provider, validating an optional requested override against
 * the persona's default voice and declared `voiceOptions`.
 */
export function resolvePersonaVoice(
  persona: Pick<PersonaSnapshot, "id" | "voices" | "voiceOptions">,
  provider: VoiceProvider,
  requestedVoice?: string,
  { fallbackToDefault = false }: { fallbackToDefault?: boolean } = {},
): string {
  const defaultVoice = persona.voices[provider];
  if (!requestedVoice || requestedVoice === defaultVoice) return defaultVoice;
  const allowed = persona.voiceOptions?.[provider] ?? [];
  if (allowed.some((option) => option.id === requestedVoice)) return requestedVoice;
  if (fallbackToDefault) return defaultVoice;
  throw new Error(`Voice ${requestedVoice} is not allowed for persona ${persona.id}`);
}

/** A chosen voice can have its own accent, even within the same language. */
export function personaAccent(persona: PersonaSnapshot, voice: string): string {
  const option = persona.voiceOptions?.openai?.find(({ id }) => id === voice);
  return option?.readingAccent ?? persona.readingAccent ?? "";
}

export const personaReadingStyle = (persona: PersonaSnapshot, voice: string): string =>
  [persona.readingStyle, personaAccent(persona, voice)].filter(Boolean).join(" ");

/**
 * Resolves the configured playback output gain in dB for a persona's selected voice (defaults to 0).
 */
export function resolvePersonaVoiceOutputGainDb(
  persona: Pick<PersonaSnapshot, "id" | "voices" | "voiceOptions">,
  provider: VoiceProvider,
  requestedVoice?: string,
): number {
  const voiceId = resolvePersonaVoice(persona, provider, requestedVoice, {
    fallbackToDefault: true,
  });
  return resolveVoiceOptionOutputGainDb(persona.voiceOptions?.[provider], voiceId);
}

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

const REQUIRED_MANIFEST_KEYS = [
  "description",
  "displayName",
  "id",
  "memoryNamespace",
  "prompts",
  "revision",
  "schemaVersion",
  "voices",
] as const;
const OPTIONAL_MANIFEST_KEYS = new Set([
  "language",
  "audience",
  "voiceOptions",
  "readingStyle",
  "readingAccent",
]);

function parseVoiceOptionList(
  value: unknown,
  provider: VoiceProvider,
  defaultVoice: string,
): VoiceOption[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > 16)
    throw new Error(`Invalid ${provider} voiceOptions`);
  const seen = new Set<string>();
  const options: VoiceOption[] = [];
  for (const item of value) {
    const entry = object(item, `${provider} voice option`);
    const entryKeys = Object.keys(entry).toSorted();
    if (
      !entryKeys.includes("id") ||
      !entryKeys.includes("label") ||
      entryKeys.some(
        (key) =>
          key !== "id" && key !== "label" && key !== "outputGainDb" && key !== "readingAccent",
      )
    ) {
      throw new Error(`Invalid ${provider} voice option fields`);
    }
    const id = text(entry.id, `${provider} voice option id`, PERSONA_VOICE_PATTERNS[provider]);
    const label = text(entry.label, `${provider} voice option label`, undefined, 128);
    let outputGainDb: number | undefined;
    if (entry.outputGainDb !== undefined) {
      if (
        typeof entry.outputGainDb !== "number" ||
        !Number.isFinite(entry.outputGainDb) ||
        entry.outputGainDb < -MAX_PERSONA_VOICE_OUTPUT_GAIN_DB ||
        entry.outputGainDb > MAX_PERSONA_VOICE_OUTPUT_GAIN_DB
      ) {
        throw new Error(`Invalid ${provider} voice option outputGainDb`);
      }
      outputGainDb = entry.outputGainDb;
    }
    if (seen.has(id)) throw new Error(`Duplicate ${provider} voice option ${id}`);
    seen.add(id);
    options.push({
      id,
      label,
      ...(outputGainDb !== undefined ? { outputGainDb } : {}),
      ...(entry.readingAccent !== undefined
        ? { readingAccent: text(entry.readingAccent, "reading accent") }
        : {}),
    });
  }
  if (!seen.has(defaultVoice))
    throw new Error(`Default ${provider} voice ${defaultVoice} must appear in voiceOptions`);
  if (options[0]?.id !== defaultVoice)
    throw new Error(
      `Default ${provider} voice ${defaultVoice} must be listed first in voiceOptions`,
    );
  return options;
}

const parseManifest = (value: unknown): PersonaManifest => {
  const root = object(value, "persona manifest");
  const voices = object(root.voices, "voices");
  const prompts = object(root.prompts, "prompts");
  const required = new Set<string>(REQUIRED_MANIFEST_KEYS);
  for (const key of REQUIRED_MANIFEST_KEYS) {
    if (!(key in root)) throw new Error("Persona manifest has unknown or missing fields");
  }
  for (const key of Object.keys(root)) {
    if (!required.has(key) && !OPTIONAL_MANIFEST_KEYS.has(key))
      throw new Error("Persona manifest has unknown or missing fields");
  }
  if (root.schemaVersion !== PERSONA_SCHEMA_VERSION)
    throw new Error("Unsupported persona schemaVersion");
  if (!Number.isInteger(root.revision) || (root.revision as number) < 1)
    throw new Error("Invalid persona revision");
  let language: CallLanguage | undefined;
  if (root.language !== undefined) {
    if (
      typeof root.language !== "string" ||
      !(CALL_LANGUAGES as readonly string[]).includes(root.language)
    )
      throw new Error("Invalid persona language");
    language = root.language as CallLanguage;
  }
  let audience: PersonaAudience | undefined;
  if (root.audience !== undefined) {
    if (root.audience !== "private" && root.audience !== "public")
      throw new Error("Invalid persona audience");
    audience = root.audience;
  }
  const parsedVoices = Object.fromEntries(
    VOICE_PROVIDERS.map((provider) => [
      provider,
      text(voices[provider], `${provider} voice`, PERSONA_VOICE_PATTERNS[provider]),
    ]),
  ) as PersonaVoices;
  let voiceOptions: PersonaVoiceOptions | undefined;
  if (root.voiceOptions !== undefined) {
    const rawOptions = object(root.voiceOptions, "voiceOptions");
    const parsedOptions: PersonaVoiceOptions = {};
    for (const [provider, options] of Object.entries(rawOptions)) {
      if (!isVoiceProvider(provider)) throw new Error("Persona voiceOptions has unknown provider");
      parsedOptions[provider] = parseVoiceOptionList(options, provider, parsedVoices[provider]);
    }
    if (Object.keys(parsedOptions).length > 0) voiceOptions = parsedOptions;
  }
  return {
    schemaVersion: PERSONA_SCHEMA_VERSION,
    id: text(root.id, "persona id", /^[a-z][a-z0-9-]{0,63}$/),
    revision: root.revision as number,
    displayName: text(root.displayName, "display name", undefined, 128),
    description: text(root.description, "description"),
    ...(language !== undefined ? { language } : {}),
    ...(audience !== undefined ? { audience } : {}),
    memoryNamespace: text(
      root.memoryNamespace,
      "memory namespace",
      /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/,
    ),
    voices: parsedVoices,
    ...(root.readingStyle !== undefined
      ? { readingStyle: text(root.readingStyle, "reading style") }
      : {}),
    ...(root.readingAccent !== undefined
      ? { readingAccent: text(root.readingAccent, "reading accent") }
      : {}),
    ...(voiceOptions !== undefined ? { voiceOptions } : {}),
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

// Keep optional fields omitted when absent so existing base/sky manifest hashes stay byte-identical.
const stableManifest = (manifest: PersonaManifest) =>
  JSON.stringify({
    schemaVersion: manifest.schemaVersion,
    id: manifest.id,
    revision: manifest.revision,
    displayName: manifest.displayName,
    description: manifest.description,
    ...(manifest.language !== undefined ? { language: manifest.language } : {}),
    ...(manifest.audience !== undefined ? { audience: manifest.audience } : {}),
    memoryNamespace: manifest.memoryNamespace,
    voices: manifest.voices,
    readingStyle: manifest.readingStyle,
    readingAccent: manifest.readingAccent,
    ...(manifest.voiceOptions !== undefined ? { voiceOptions: manifest.voiceOptions } : {}),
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
  const live = renderIdentity(readPrompt(packageDirectory, manifest.prompts.live));
  const operator = renderIdentity(readPrompt(packageDirectory, manifest.prompts.operator));
  const effectiveOperator = `${operator}\n\n${OPERATOR_RUNTIME_CONTRACT}`;
  const hashes = {
    manifest: sha256(stableManifest(manifest)),
    live: sha256(live),
    operator: sha256(operator),
    effectiveOperator: sha256(effectiveOperator),
    package: "",
  };
  hashes.package = sha256(
    [hashes.manifest, hashes.live, hashes.operator, hashes.effectiveOperator].join(":"),
  );
  return {
    ...manifest,
    raw: { live, operator },
    effective: { operator: effectiveOperator },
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
  has(id: string): boolean {
    return this.#byId.has(id);
  }
  get(id: string): PersonaSnapshot {
    const value = this.#byId.get(id);
    if (!value) throw new Error(`Unknown persona ${id}`);
    return value;
  }
  catalog(): PersonaCatalogItem[] {
    return [...this.#byId.values()].map(
      ({ id, revision, displayName, description, language, audience, voiceOptions }) => {
        const item: PersonaCatalogItem = {
          id,
          revision,
          displayName,
          description,
        };
        Object.assign(item, personaLanguageField(language));
        if (audience !== undefined) item.audience = audience;
        if (voiceOptions?.openai)
          item.voices = voiceOptions.openai.map(({ id: voice, label, outputGainDb }) => ({
            id: voice,
            label,
            ...(outputGainDb !== undefined ? { outputGainDb } : {}),
          }));
        return item;
      },
    );
  }
  all(): PersonaSnapshot[] {
    return [...this.#byId.values()];
  }
}

export const loadBundledPersonas = (
  root = (() => {
    const sourceRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "personas");
    if (existsSync(sourceRoot)) return sourceRoot;
    const executableDirectory = dirname(process.execPath);
    const appPersonas = join(executableDirectory, "../Resources/overseerd/personas");
    return existsSync(appPersonas) ? appPersonas : join(executableDirectory, "personas");
  })(),
): PersonaRegistry =>
  new PersonaRegistry(
    readdirSync(root, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .toSorted((left, right) => left.name.localeCompare(right.name))
      .map((entry) => loadPersonaPackage(join(root, entry.name))),
  );
