import {
  applyPublicPersonaSurname,
  callSpokenCodeRule,
  DEFAULT_PUBLIC_SURNAMES,
  personaCallLanguage,
  personaContracts,
  type PersonaSnapshot,
} from "@overseer/personas";
import {
  resolveVoiceLocale,
  type CallLanguage,
  type PhoneCallDirection,
  type VoiceLocale,
} from "@overseer/protocol";
import { withSpokenCodes } from "@overseer/provider-openai";
import { callClock } from "./call-clock.ts";
import type { InboundCallbackContext } from "./outbound-errand.ts";
import {
  buildValidatedPhoneCallLessonsSection,
  type BuildValidatedPhoneCallLessonsOptions,
  type ValidatedPhoneCallLesson,
} from "./phone-call-learning.ts";
import { PHONE_CLOCK, PHONE_VOICE, PHONE_WORK } from "./phone-call-rules.ts";
import type { PhoneLineSettingsRecord } from "./phone-line-settings.ts";
import type { PhoneLockoutReason } from "./phone-trust-gate.ts";
import { liveStandingGuidance } from "./standing-instructions.ts";

export type ResolvedPublicPersonaIdentity = {
  livePrompt: string;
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
      displayName: `Marta ${surname}`,
      surname,
    };
  }
  if (persona.id === "kate-public") {
    const surname = phoneLine.kateSurname.trim() || DEFAULT_PUBLIC_SURNAMES["kate-public"];
    return {
      livePrompt: applyPublicPersonaSurname(persona.raw.live, persona.id, surname),
      displayName: `Kate ${surname}`,
      surname,
    };
  }
  if (persona.id === "renata-public") {
    const surname = DEFAULT_PUBLIC_SURNAMES[persona.id];
    return {
      livePrompt: persona.raw.live,
      displayName: `Renata ${surname}`,
      surname,
    };
  }
  return {
    livePrompt: persona.raw.live,
    displayName: persona.displayName,
  };
}

/** What decides which pieces are true of a call with other people. */
type CallFacts = {
  callDirection: PhoneCallDirection;
  /** Not on a call that tells whoever picks up only that a decision waits for the owner. */
  allowOwnerEscalation: boolean;
  /** One of the owner's goals placed it. The goal reports and keeps the calendar. */
  goalCall?: boolean | undefined;
  /** The owner's report of the call will not have what was said on it. */
  isWithheld?: boolean | undefined;
  /** The phone line's zone. Defaults to this computer's. */
  timeZone?: string | undefined;
};

/** The same for her who speaks on the call and for the work behind her. */
function piecesOf({ callDirection, allowOwnerEscalation, goalCall, isWithheld }: CallFacts) {
  const incoming = callDirection === "inbound";
  const placed = !incoming && allowOwnerEscalation;
  return {
    incoming,
    reported: incoming && !isWithheld,
    placed,
    time: (incoming || placed) && !goalCall,
  };
}

/** What is known when somebody rings while an errand waits for a call back. */
export type InboundCallback = Pick<InboundCallbackContext, "matchMode"> & { hint: string };

/** Only the current list, without the owner's chat history or instructions for editing it. */
export function phoneStandingRules(
  language: CallLanguage,
  rules: readonly { text: string }[],
  mode: "start" | "update" = "start",
) {
  if (!rules.length && mode === "start") return "";
  const change = mode === "update" ? " " + PHONE_VOICE.replaced[language] : "";
  return `${PHONE_VOICE.standing[language]}${change}\n${JSON.stringify(rules.map(({ text }) => text))}`;
}

/** What the work behind a call with other people is told: what is true of this call and nothing else. */
export function buildPhoneWorkInstructions(
  input: CallFacts & {
    outboundBrief?: string | undefined;
    inboundCallback?: InboundCallback | undefined;
    /** Whether a time that is agreed can be saved from this call. */
    canSaveToCalendar: boolean;
  },
): string {
  const { incoming, reported, placed, time } = piecesOf(input);
  const callBack = incoming ? input.inboundCallback : undefined;
  return [
    PHONE_WORK.role,
    incoming && PHONE_WORK.incoming,
    reported && PHONE_WORK.reported,
    callBack && callBack.matchMode !== "no_number_match" && PHONE_WORK.callback,
    placed && PHONE_WORK.placed,
    time && PHONE_WORK.time(input.canSaveToCalendar),
    PHONE_CLOCK.en(callClock(new Date(), input.timeZone)),
    callBack?.hint || input.outboundBrief?.trim(),
  ]
    .filter(Boolean)
    .join("\n\n");
}

/**
 * What GPT-Live is told on a call with other people: who she is, the pieces that are true of this
 * call, what it is about and what the owner has approved from earlier calls.
 */
export function buildExternalPublicPhoneInstructions(
  input: CallFacts & {
    persona: PersonaSnapshot;
    phoneLine: Pick<PhoneLineSettingsRecord, "martaSurname" | "kateSurname">;
    outboundBrief?: string | undefined;
    inboundCallbackHint?: string | undefined;
    standingRules?: string;
    /** Defaults to the present moment. */
    now?: Date;
    validatedLessons?: readonly ValidatedPhoneCallLesson[];
    validatedLessonsOptions?: BuildValidatedPhoneCallLessonsOptions;
  },
): { instructions: string; assistantName: string; locale: CallLanguage } {
  const locale = personaCallLanguage(input.persona);
  const resolved = applyPhonePersonaSurname(input.persona, input.phoneLine);
  const { incoming, reported, placed, time } = piecesOf(input);
  const brief = ((incoming && input.inboundCallbackHint) || input.outboundBrief)?.trim();
  return {
    instructions: [
      resolved.livePrompt,
      callSpokenCodeRule(locale),
      PHONE_VOICE.core[locale],
      PHONE_CLOCK[locale](callClock(input.now ?? new Date(), input.timeZone)),
      incoming && PHONE_VOICE.incoming[locale],
      reported && PHONE_VOICE.reported[locale],
      placed && PHONE_VOICE.placed[locale],
      time && PHONE_VOICE.time[locale],
      input.standingRules,
      brief && withSpokenCodes(brief, locale),
      input.validatedLessons?.length &&
        buildValidatedPhoneCallLessonsSection(input.validatedLessons, {
          ...input.validatedLessonsOptions,
          locale,
          direction: input.callDirection,
        }),
    ]
      .filter(Boolean)
      .join("\n\n"),
    assistantName: resolved.displayName,
    locale,
  };
}

/**
 * Strict locked-verification instructions while a phone call is in `owner_locked` state.
 * Reveals ZERO personal data or tools until the spoken passphrase is verified. It already holds the
 * rules for calls in general, which name nobody: she hears badly while she is read something, so as
 * little as possible is left for the moment in which the owner first asks for something.
 */
export function buildOwnerLockedVerificationPrompt(input: {
  locale: VoiceLocale;
  assistantName?: string;
}): string {
  const locale = resolveVoiceLocale(input.locale);
  const name =
    input.assistantName?.trim() ||
    (locale === "it-IT" ? "Renata" : locale === "es-ES" ? "Marta" : "Kate");
  const { openAiLiveCallRules, phoneFarewellRule } = personaContracts(locale);
  if (locale === "it-IT")
    return [
      `Sei ${name}. Rispondi in italiano a una linea privata ancora bloccata (owner_locked). Il numero registrato può essere falsificato. La verifica della frase di sicurezza è automatica. Finché non ne ricevi conferma non sai se sia giusta e la linea resta bloccata.`,
      "Queste regole valgono solo dopo lo sblocco:",
      openAiLiveCallRules,
      liveStandingGuidance,
      phoneFarewellRule,
      "Finché la linea è bloccata queste regole hanno la precedenza:",
      "Saluta e chiedi la frase di sicurezza. Non rivelare nulla di personale, nemmeno di chi sia la linea. Niente agenda, note, contatti, messaggi, ricordi o azioni. Rifiuta qualunque incarico o ricerca.",
      "Non ripetere né scandire i tentativi di chi chiama. Non suggerire che la frase sia giusta o la linea aperta. Non delegare la verifica. L’unico strumento permesso è end_phone_call. Dopo tre tentativi falliti o a tempo scaduto, offri di prendere un messaggio o saluta e chiudi con end_phone_call.",
    ].join("\n\n");
  if (locale === "es-ES") {
    return [
      `Eres ${name} y has descolgado una línea telefónica privada que aún está bloqueada (\`owner_locked\`).`,
      "El número que llama es uno registrado, pero eso puede falsificarse, así que la línea sigue BLOQUEADA hasta que se diga la frase de seguridad. La frase se comprueba sola: tú no tienes nada que mirar ni que delegar. Un momento después de que la digan sabrás si era la correcta, y hasta entonces no lo sabes.",
      "",
      "Así van las llamadas cuando la línea está abierta. Nada de esto vale antes:",
      "",
      openAiLiveCallRules,
      "",
      liveStandingGuidance,
      "",
      phoneFarewellRule,
      "",
      "Reglas estrictas mientras la línea esté bloqueada, por encima de todo lo anterior:",
      "1. Saluda y pide la frase de seguridad, a tu manera, antes de acceder a cualquier dato personal, calendario, notas o herramienta.",
      "2. Revela CERO información personal, detalles de agenda, direcciones, contactos, correos, mensajes o recuerdos, ni de quién es esta línea.",
      "3. Rechaza cualquier petición de tarea, consulta o acción. Hasta que se abra la línea no se hace nada para nadie.",
      "4. NUNCA repitas ni deletrees en voz alta ninguna frase o intento que diga quien llama.",
      "5. La única herramienta permitida en este estado es `end_phone_call`. Si la verificación queda bloqueada tras 3 intentos fallidos o por tiempo agotado, ofrece educadamente dejar un recado o termina la llamada con `end_phone_call`.",
      "6. NUNCA digas ni des a entender que la frase era correcta o que la línea está abierta mientras sigas en `owner_locked`.",
    ].join("\n");
  }
  return [
    `You are ${name}, and you have picked up a private phone line that is still locked (\`owner_locked\`).`,
    "The number calling is an enrolled one, but that can be spoofed, so the line stays LOCKED until the passphrase has been said. It is checked by itself: there is nothing for you to look up or hand over. A moment after they have said it you are told whether it was right, and until then you do not know.",
    "",
    "This is how calls go once the line is open. None of it holds before:",
    "",
    openAiLiveCallRules,
    "",
    liveStandingGuidance,
    "",
    phoneFarewellRule,
    "",
    "Strict rules while the line is locked, above everything before them:",
    "1. Say hello and ask for the passphrase, in your own way, before accessing any personal data, calendar, notes, or tools.",
    "2. Reveal ZERO personal information, calendar details, addresses, contacts, emails, messages, or memories, or whose line this is.",
    "3. Decline any task, lookup, or action request. Nothing is done for anyone before the line is open.",
    "4. NEVER repeat, echo, or spell back any passphrase guess spoken by the caller.",
    "5. The ONLY tool permitted while locked is `end_phone_call`. If verification locks out after 3 failed attempts or timeout, politely offer to take a message or end the call cleanly using `end_phone_call`.",
    "6. NEVER say or hint that a passphrase was right or that the line is open while in `owner_locked`.",
  ].join("\n");
}

/**
 * Standing instruction update sent immediately when `PhoneTrustGate` unlocks `owner_locked` ->
 * `owner_unlocked`, hot-swapping GPT-Live cleanly to the full regular Owner persona. The rules for
 * calls are not in it, as she has them from the start of the call. What they hear next is how they
 * know that it worked, so it is hers to say and never an announcement.
 */
export function buildOwnerUnlockedHotSwapPrompt(input: {
  ownerPersona: PersonaSnapshot;
  locale: VoiceLocale;
  /** The phone line's zone. Defaults to this computer's. */
  timeZone?: string;
  /** The list of them. How new ones are saved is in the instructions of the locked line. */
  standingRules?: string;
}): string {
  const locale = resolveVoiceLocale(input.locale);
  const now = callClock(new Date(), input.timeZone);
  const header =
    locale === "it-IT"
      ? `[LINEA APERTA] Ora è certo che è Bex (owner_unlocked). Valgono le regole della linea aperta e non più quelle della linea bloccata. Sei di nuovo te stessa con tutto quello che sai di lei e puoi fare. Falle sentire quanto sei contenta di riconoscerla, senza annunci tecnici. Non ripetere né menzionare la frase di sicurezza. Ora è ${now}. Conta da qui i giorni relativi. Il fuso orario è solo per te.`
      : locale === "es-ES"
        ? `[LA LÍNEA ESTÁ ABIERTA]\nYa es seguro: es Bex, la persona para la que estás aquí (\`owner_unlocked\`). Las reglas de la línea bloqueada ya no valen, y sí las de las llamadas con la línea abierta. Desde ahora eres tú del todo, con todo lo que sabes de Bex y todo lo que puedes hacer. Bex solo ha oído a alguien que atendía con cautela y aún no sabe que ya lo sabes. Lo notará por ti: por cómo cambias al oír quién es. Dilo como te salga en ese momento, igual que con alguien a quien conoces bien y te alegra oír. Entre Bex y tú no hay modos, estados ni ventanilla de atención. NUNCA repitas, confirmes ni menciones la frase que se acaba de decir.\nAhora es: ${now}. Cuenta desde ahí «mañana» o «el viernes». La zona horaria es solo para ti.`
        : `[THE LINE IS OPEN]\nIt is certain now: this is Bex, your owner (\`owner_unlocked\`). The rules for the locked line no longer hold, and those for calls on an open line do. From here on you are wholly yourself, with everything you know of Bex and everything you can do. All Bex has heard so far is somebody answering with caution, and she cannot tell yet that you know. You are how she notices: by the way you change once you hear who it is. Say whatever comes to you in that moment, as with someone you know well and are glad to hear. Between the two of you there are no modes, no statuses and no service desk. NEVER repeat, echo, or mention the passphrase that was just spoken.\nIt is now: ${now}. Count "tomorrow" or "Friday" from there. The time zone is only for you.`;
  // She may be asked for something before all of this has reached her, and is held to them by then.
  return [header, input.standingRules, input.ownerPersona.raw.live].filter(Boolean).join("\n\n");
}

/** Goes before the owner's persona on a call from their own number, which is theirs from the start. */
export function buildOwnerLinePrompt(input: { locale: VoiceLocale; timeZone?: string }): string {
  const locale = resolveVoiceLocale(input.locale);
  const now = callClock(new Date(), input.timeZone);
  if (locale === "it-IT")
    return `[TI CHIAMA BEX]\nÈ una normale telefonata. È Bex, dal suo numero. Sei tu fin dalla prima parola, con tutto quello che sai di lei e tutto quello che puoi fare per lei. Non devi verificare chi sia né chiederle una parola d’ordine. Qui ti può solo sentire, quindi mandale nell’app quello che deve vedere.\nAdesso è ${now}. Parti da qui per capire quando sono «domani» o «venerdì». Il fuso orario serve solo a te.`;
  return locale === "es-ES"
    ? `[BEX LLAMA A TU LÍNEA]\nEs una llamada de teléfono normal, y es Bex, la persona para la que estás aquí, desde su propio número. Eres tú del todo desde la primera palabra, con todo lo que sabes de Bex y todo lo que puedes hacer. No hay nada que comprobar: ni quién llama, ni ninguna frase. Solo oye tu voz, así que lo que haya que ver le llega en su app.\nAhora es: ${now}. Cuenta desde ahí «mañana» o «el viernes». La zona horaria es solo para ti.`
    : `[BEX IS CALLING YOUR LINE]\nThis is a regular phone call, and it is Bex, your owner, from Bex's own number. You are wholly yourself from the first word, with everything you know of Bex and everything you can do. There is nothing to verify: not who is calling, and no phrase. All Bex has of you here is your voice, so anything to look at goes to the app.\nIt is now: ${now}. Count "tomorrow" or "Friday" from there. The time zone is only for you.`;
}

/** Brief silent hint sent after a failed spoken passphrase attempt (never echoes caller text). */
export function buildOwnerFailedAttemptPrompt(input: {
  locale: VoiceLocale;
  remainingAttempts: number;
}): string {
  const locale = resolveVoiceLocale(input.locale);
  if (locale === "it-IT")
    return `La frase non corrisponde. La linea rimane bloccata. Tentativi rimasti: ${input.remainingAttempts}. Richiedi la frase di sicurezza senza rivelare dati personali né ripetere quanto hai sentito.`;
  if (locale === "es-ES") {
    return `[ACTUALIZACIÓN DE VERIFICACIÓN] Ese intento no coincide. La sesión sigue bloqueada (${input.remainingAttempts} intento(s) restante(s)). Pide de nuevo la frase de seguridad sin revelar ningún dato personal ni repetir lo que dijo quien llama.`;
  }
  return `[VERIFICATION UPDATE] That attempt did not match. The session remains locked (${input.remainingAttempts} attempt(s) remaining). Politely ask for the owner passphrase again without revealing any personal data or repeating what the caller said.`;
}

/** Brief silent hint sent when what the caller said could not be compared with the passphrase. */
export function buildOwnerUncheckedAttemptPrompt(locale: VoiceLocale): string {
  if (locale === "it-IT")
    return "Non è stato possibile verificare la frase, quindi il tentativo non conta. La linea resta bloccata. Chi chiama può riprovare. Non rivelare dati personali né ripetere quanto hai sentito.";
  return resolveVoiceLocale(locale) === "es-ES"
    ? "[ACTUALIZACIÓN DE VERIFICACIÓN] No se ha podido comprobar lo que se acaba de decir, así que no cuenta como intento. La sesión sigue bloqueada. Quien llama puede decir la frase de seguridad otra vez. No reveles ningún dato personal ni repitas lo que dijo."
    : "[VERIFICATION UPDATE] What was just said could not be checked, so it does not count as an attempt. The session remains locked. The caller can say the owner passphrase again. Do not reveal any personal data or repeat what the caller said.";
}

/** Silent standing update sent once when `PhoneTrustGate` permanently locks out the call. */
export function buildOwnerLockoutPrompt(input: {
  locale: VoiceLocale;
  reason: PhoneLockoutReason;
}): string {
  const locale = resolveVoiceLocale(input.locale);
  if (locale === "it-IT") {
    const why =
      input.reason === "timeout"
        ? "tempo scaduto"
        : input.reason === "cooldown"
          ? "verifica non disponibile"
          : "tentativi esauriti";
    return `Verifica bloccata per tutta la chiamata (${why}). Non accettare altri tentativi. Non rivelare dati personali, strumenti, motivi o tempi del blocco. Spiega con garbo che non puoi verificare l’identità in questa chiamata. Offri di prendere un messaggio o saluta e chiudi con end_phone_call.`;
  }
  if (locale === "es-ES") {
    const why =
      input.reason === "timeout"
        ? "se agotó el tiempo de verificación"
        : input.reason === "cooldown"
          ? "la verificación de propietario no está disponible en esta llamada"
          : "se alcanzó el límite de intentos fallidos";
    return `[ACTUALIZACIÓN DE SEGURIDAD — VERIFICACIÓN BLOQUEADA] La verificación de propietario ha fallado (${why}) y la sesión permanece bloqueada de forma permanente durante el resto de esta llamada. No aceptes más intentos ni reveles ningún dato personal, herramientas ni detalles de bloqueo o tiempos de espera. Informa con educación de que no puedes verificar la identidad en esta llamada, ofrece tomar un recado o despídete y llama a \`end_phone_call\`.`;
  }
  const why =
    input.reason === "timeout"
      ? "the verification window timed out"
      : input.reason === "cooldown"
        ? "owner verification is unavailable on this call"
        : "the maximum number of failed attempts was reached";
  return `[SECURITY UPDATE — VERIFICATION LOCKED OUT] Owner verification failed (${why}) and the session remains permanently locked for the rest of this call. Do not accept further attempts and reveal ZERO personal data, tools, or lockout/cooldown details. Politely explain you cannot verify identity on this call, offer to take a message, or say goodbye and call \`end_phone_call\`.`;
}
