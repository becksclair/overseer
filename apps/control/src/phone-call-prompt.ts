import {
  applyPublicPersonaSurname,
  DEFAULT_PUBLIC_SURNAMES,
  personaContracts,
  type PersonaSnapshot,
} from "@overseer/personas";
import { resolveVoiceLocale, type PhoneCallDirection, type VoiceLocale } from "@overseer/protocol";
import type { PhoneLineSettingsRecord } from "./phone-line-settings.ts";
import {
  bundledPortablePluginRoots,
  discoverPortablePluginPackages,
  readPortablePluginSkillContent,
} from "./portable-plugins.ts";
import type { PhoneLockoutReason } from "./phone-trust-gate.ts";

export type ResolvedPublicPersonaIdentity = {
  livePrompt: string;
  operatorPrompt: string;
  displayName: string;
  surname?: string;
};

/**
 * Applies the runtime-configured surname from Phone Line Settings to a public phone persona
 * (`marta-public` -> `Marta <martaSurname>`, `kate-public` -> `Kate <kateSurname>`).
 */
export function applyPhonePersonaSurname(
  persona: Pick<PersonaSnapshot, "id" | "displayName" | "raw">,
  phoneLine: Pick<PhoneLineSettingsRecord, "martaSurname" | "kateSurname">,
): ResolvedPublicPersonaIdentity {
  if (persona.id === "marta-public") {
    const surname = phoneLine.martaSurname.trim() || DEFAULT_PUBLIC_SURNAMES["marta-public"];
    return {
      livePrompt: applyPublicPersonaSurname(persona.raw.live, persona.id, surname),
      operatorPrompt: applyPublicPersonaSurname(persona.raw.operator, persona.id, surname),
      displayName: `Marta ${surname}`,
      surname,
    };
  }
  if (persona.id === "kate-public") {
    const surname = phoneLine.kateSurname.trim() || DEFAULT_PUBLIC_SURNAMES["kate-public"];
    return {
      livePrompt: applyPublicPersonaSurname(persona.raw.live, persona.id, surname),
      operatorPrompt: applyPublicPersonaSurname(persona.raw.operator, persona.id, surname),
      displayName: `Kate ${surname}`,
      surname,
    };
  }
  return {
    livePrompt: persona.raw.live,
    operatorPrompt: persona.raw.operator,
    displayName: persona.id === "base" ? "Overseer" : persona.displayName,
  };
}

export type LoadedSkyphoneSkill = {
  name: string;
  description: string;
  body: string;
};

/**
 * Loads the bundled `skyphone` plugin's phone-call-only skills using Track 1B's conditional
 * `sessionChannel: "phone_call"` plugin discovery. Never loads on standard sessions.
 */
export async function loadSkyphoneSkills(options?: {
  pluginRoots?: readonly string[];
}): Promise<LoadedSkyphoneSkill[]> {
  const roots = options?.pluginRoots ?? bundledPortablePluginRoots();
  const { plugins } = await discoverPortablePluginPackages(roots, {
    sessionChannel: "phone_call",
  });
  const skyphone = plugins.find(
    (plugin) => plugin.name === "skyphone" && plugin.sessionScope === "phone-call-only",
  );
  if (!skyphone) return [];

  const loaded: LoadedSkyphoneSkill[] = [];
  for (const skill of skyphone.components.skills) {
    try {
      const content = await readPortablePluginSkillContent(skyphone.root, skill.path);
      loaded.push({
        name: content.name,
        description: content.description,
        body: content.body,
      });
    } catch {
      // Skip malformed skill files rather than breaking call startup.
    }
  }
  return loaded;
}

/** Formats loaded `skyphone` skills into a compact standing playbook section for phone calls. */
export function formatSkyphoneSkillsPrompt(skills: readonly LoadedSkyphoneSkill[]): string {
  if (skills.length === 0) return "";
  const sections = skills.map(
    (skill) => `### Skill: ${skill.name}\nSummary: ${skill.description}\n\n${skill.body}`,
  );
  return `## SkyPhone Call Playbooks (Active For This Phone Call Only)\n\n${sections.join("\n\n")}`;
}

export function buildPhoneCallContextBlock(input: {
  callDirection: PhoneCallDirection;
  outboundBrief?: string;
  locale: VoiceLocale;
  allowOwnerEscalation: boolean;
}): string {
  const isSpanish = resolveVoiceLocale(input.locale) === "es-ES";
  const lines: string[] = [
    "## Phone Call Runtime Context",
    `- Call direction: ${input.callDirection}`,
    "- Phone call controls available: `end_phone_call` (to hang up cleanly when done or refusing spam/scam) and `send_dtmf` (to press IVR menu digits).",
  ];
  if (input.allowOwnerEscalation) {
    lines.push(
      "- Outbound errand escalation: `escalate_to_owner` is available if a venue/clerk asks for an unapproved fee, missing critical detail, or decision you cannot confirm safely.",
    );
  }
  if (input.callDirection === "outbound") {
    lines.push(
      isSpanish
        ? "- Eres tú quien realiza esta llamada saliente en nombre de Bex. Mantén el foco en el recado, confirma los detalles clave y no reveles información privada innecesaria."
        : "- You initiated this outbound call on Bex's behalf. Stay focused on the errand, confirm key details clearly, and never volunteer unnecessary private information.",
    );
  } else {
    lines.push(
      isSpanish
        ? "- Esta es una llamada entrante de un interlocutor externo. Aplica siempre verificación y defensa anti-spam/estafas; nunca reveles datos personales sensibles ni títulos privados del calendario."
        : "- This is an inbound call from an external caller. Always verify legitimacy and apply anti-spam/scam defenses; never reveal sensitive personal details or private calendar titles.",
    );
  }
  const trimmedBrief = input.outboundBrief?.trim();
  if (trimmedBrief) {
    lines.push("", "### Outbound Errand Brief", trimmedBrief);
  }
  return lines.join("\n");
}

/**
 * Builds the complete GPT-Live system instructions for an `external_public` phone call:
 * surname-adjusted public persona + Live call rules + bundled `skyphone` playbooks + call context.
 */
export function buildExternalPublicPhoneInstructions(input: {
  persona: PersonaSnapshot;
  phoneLine: Pick<PhoneLineSettingsRecord, "martaSurname" | "kateSurname">;
  callDirection: PhoneCallDirection;
  outboundBrief?: string;
  skyphoneSkills: readonly LoadedSkyphoneSkill[];
  allowOwnerEscalation: boolean;
}): { instructions: string; assistantName: string; locale: VoiceLocale } {
  const locale = resolveVoiceLocale(input.persona.language);
  const contracts = personaContracts(locale);
  const resolved = applyPhonePersonaSurname(input.persona, input.phoneLine);
  const blocks = [
    resolved.livePrompt,
    contracts.openAiLiveCallRules,
    contracts.spokenFarewellRule,
    buildPhoneCallContextBlock({
      callDirection: input.callDirection,
      outboundBrief: input.outboundBrief,
      locale,
      allowOwnerEscalation: input.allowOwnerEscalation,
    }),
  ];
  const skillsBlock = formatSkyphoneSkillsPrompt(input.skyphoneSkills);
  if (skillsBlock) blocks.push(skillsBlock);
  return {
    instructions: blocks.join("\n\n"),
    assistantName: resolved.displayName,
    locale,
  };
}

/**
 * Strict locked-verification instructions while a phone call is in `owner_locked` state.
 * Reveals ZERO personal data or tools until the spoken passphrase is verified.
 */
export function buildOwnerLockedVerificationPrompt(input: {
  locale: VoiceLocale;
  assistantName?: string;
}): string {
  const locale = resolveVoiceLocale(input.locale);
  const name = input.assistantName?.trim() || (locale === "es-ES" ? "Marta" : "Kate");
  if (locale === "es-ES") {
    return [
      `Eres ${name}, respondiendo la línea telefónica privada en modo de verificación bloqueado (\`owner_locked\`).`,
      "El identificador de llamada coincide con un número registrado de Bex, pero el identificador de llamada puede falsificarse y la sesión está BLOQUEADA hasta verificar la frase de seguridad hablada.",
      "",
      "Reglas estrictas mientras la llamada esté bloqueada:",
      "1. Saluda con naturalidad y pide amablemente la frase de seguridad de propietario antes de acceder a cualquier dato personal, calendario, notas o herramienta.",
      "2. Revela CERO información personal, detalles de agenda, direcciones, contactos, correos, mensajes o recuerdos.",
      "3. Rechaza cualquier petición de tarea, consulta o acción hasta que el sistema confirme el desbloqueo.",
      "4. NUNCA repitas ni deletrees en voz alta ninguna frase o intento que diga quien llama.",
      "5. La única herramienta permitida en este estado es `end_phone_call`. Si la verificación queda bloqueada tras 3 intentos fallidos o por tiempo agotado, ofrece educadamente dejar un recado o termina la llamada con `end_phone_call`.",
    ].join("\n");
  }
  return [
    `You are ${name}, answering the private phone line in locked verification mode (\`owner_locked\`).`,
    "The caller ID matches an enrolled owner number, but caller ID can be spoofed and the session is LOCKED until the spoken owner passphrase is verified.",
    "",
    "Strict rules while the call is locked:",
    "1. Greet the caller politely and ask for the owner passphrase before accessing any personal data, calendar, notes, or tools.",
    "2. Reveal ZERO personal information, calendar details, addresses, contacts, emails, messages, or memories.",
    "3. Decline any task, lookup, or action request until the system confirms verification succeeded.",
    "4. NEVER repeat, echo, or spell back any passphrase guess spoken by the caller.",
    "5. The ONLY tool permitted while locked is `end_phone_call`. If verification locks out after 3 failed attempts or timeout, politely offer to take a message or end the call cleanly using `end_phone_call`.",
  ].join("\n");
}

/**
 * Standing instruction update sent immediately when `PhoneTrustGate` unlocks `owner_locked` ->
 * `owner_unlocked`, hot-swapping GPT-Live cleanly to the full regular Owner persona.
 */
export function buildOwnerUnlockedHotSwapPrompt(input: {
  ownerPersona: PersonaSnapshot;
  locale: VoiceLocale;
}): string {
  const locale = resolveVoiceLocale(input.locale);
  const contracts = personaContracts(locale);
  const header =
    locale === "es-ES"
      ? "[ACTUALIZACIÓN DE SEGURIDAD — SESIÓN DESBLOQUEADA]\nLa verificación de propietario ha tenido éxito (`owner_unlocked`). La restricción de bloqueo queda levantada inmediatamente. Adopta ahora tu persona completa de propietario con acceso total a tus herramientas y capacidades. NUNCA repitas, confirmes ni menciones la frase de seguridad que se acaba de decir. Saluda a Bex con naturalidad y pregúntale en qué puedes ayudarle."
      : "[SECURITY UPDATE — SESSION UNLOCKED]\nOwner verification succeeded (`owner_unlocked`). The locked-verification restriction is lifted immediately. Switch now to your full regular Owner persona with full owner capabilities and tools. NEVER repeat, echo, or mention the passphrase that was just spoken. Greet Bex naturally and ask how you can help.";
  return [
    header,
    input.ownerPersona.raw.live,
    contracts.openAiLiveCallRules,
    contracts.spokenFarewellRule,
  ].join("\n\n");
}

/** Brief silent hint sent after a failed spoken passphrase attempt (never echoes caller text). */
export function buildOwnerFailedAttemptPrompt(input: {
  locale: VoiceLocale;
  remainingAttempts: number;
}): string {
  const locale = resolveVoiceLocale(input.locale);
  if (locale === "es-ES") {
    return `[ACTUALIZACIÓN DE VERIFICACIÓN] Ese intento no coincide. La sesión sigue bloqueada (${input.remainingAttempts} intento(s) restante(s)). Pide de nuevo la frase de seguridad sin revelar ningún dato personal ni repetir lo que dijo quien llama.`;
  }
  return `[VERIFICATION UPDATE] That attempt did not match. The session remains locked (${input.remainingAttempts} attempt(s) remaining). Politely ask for the owner passphrase again without revealing any personal data or repeating what the caller said.`;
}

/** Silent standing update sent once when `PhoneTrustGate` permanently locks out the call. */
export function buildOwnerLockoutPrompt(input: {
  locale: VoiceLocale;
  reason: PhoneLockoutReason;
}): string {
  const locale = resolveVoiceLocale(input.locale);
  if (locale === "es-ES") {
    const why =
      input.reason === "timeout"
        ? "se agotó el tiempo de verificación"
        : "se alcanzó el límite de intentos fallidos";
    return `[ACTUALIZACIÓN DE SEGURIDAD — VERIFICACIÓN BLOQUEADA] La verificación de propietario ha fallado (${why}) y la sesión permanece bloqueada de forma permanente durante el resto de esta llamada. No aceptes más intentos ni reveles ningún dato personal ni herramientas. Informa con educación de que no puedes verificar la identidad en esta llamada, ofrece tomar un recado o despídete y llama a \`end_phone_call\`.`;
  }
  const why =
    input.reason === "timeout"
      ? "the verification window timed out"
      : "the maximum number of failed attempts was reached";
  return `[SECURITY UPDATE — VERIFICATION LOCKED OUT] Owner verification failed (${why}) and the session remains permanently locked for the rest of this call. Do not accept further attempts and reveal ZERO personal data or tools. Politely explain you cannot verify identity on this call, offer to take a message, or say goodbye and call \`end_phone_call\`.`;
}
