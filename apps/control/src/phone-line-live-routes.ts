import { DEFAULT_PUBLIC_SURNAMES } from "@overseer/personas";
import {
  activePhoneCallSnapshotSchema,
  phoneLineHangupRequestSchema,
  phoneLineHangupResponseSchema,
  phoneLineLiveWsGetCommandSchema,
  phoneLineLiveWsHangupCommandSchema,
  phoneLineLiveWsResponseEventSchema,
  phoneLineLiveWsTakeOverCommandSchema,
  phoneLineLiveWsWhisperCommandSchema,
  phoneLineTakeOverRequestSchema,
  phoneLineTakeOverResponseSchema,
  phoneLineWhisperRequestSchema,
  phoneLineWhisperResponseSchema,
  vocalisHealthSummarySchema,
  type ActivePhoneCallSnapshot,
  type EventEnvelope,
  type PhoneLineAudioBackend,
  type PhoneLineAuthState,
  type PhoneLineCallDirection,
  type PhoneLineCallPhase,
  type PhoneLineHangupResponse,
  type PhoneLineLiveWsResponseEvent,
  type PhoneLineNativeAudioStatus,
  type PhoneLineTakeOverResponse,
  type PhoneLineTranscriptEntry,
  type PhoneLineWhisperResponse,
  type VocalisHealthSummary,
} from "@overseer/protocol";

export const PHONE_LINE_LIVE_HTTP_BODY_MAX_BYTES = 16 * 1024;
export const DEFAULT_OWNER_HANGUP_REASON = "Ended by owner from live call monitor";
export const DEFAULT_OWNER_TAKE_OVER_REASON = "Owner took over live call";

export const PHONE_LINE_LIVE_WS_MESSAGE_TYPES = [
  "phone_line.active_call.get",
  "phone_line.active_call.whisper",
  "phone_line.active_call.hangup",
  "phone_line.active_call.take_over",
] as const;

export type PhoneLineLiveEndpoint = {
  getActiveCall(): ActivePhoneCallSnapshot | Promise<ActivePhoneCallSnapshot>;
  whisper(input: {
    instruction: string;
    sessionId?: string;
  }): PhoneLineWhisperResponse | Promise<PhoneLineWhisperResponse>;
  hangup(input: {
    reason: string;
    sessionId?: string;
  }): PhoneLineHangupResponse | Promise<PhoneLineHangupResponse>;
  takeOver?(input: {
    reason: string;
    sessionId?: string;
  }): PhoneLineTakeOverResponse | Promise<PhoneLineTakeOverResponse>;
  updateVocalisHealth?(health: VocalisHealthSummary): void;
};

export function createIdleActivePhoneCallSnapshot(
  vocalis?: VocalisHealthSummary,
  options: {
    nativeAudio?: PhoneLineNativeAudioStatus | null;
    audioBackend?: PhoneLineAudioBackend;
  } = {},
): ActivePhoneCallSnapshot {
  return {
    active: false,
    sessionId: null,
    phase: "idle",
    callerNumber: null,
    callDirection: null,
    personaId: null,
    personaDisplayName: null,
    authState: null,
    startedAt: null,
    transcript: [],
    vocalis: vocalis ?? { status: "disconnected" },
    ...(options.nativeAudio !== undefined ? { nativeAudio: options.nativeAudio } : {}),
    ...(options.audioBackend !== undefined ? { audioBackend: options.audioBackend } : {}),
    recordCalls: false,
  };
}

const json = (value: unknown, status = 200) => Response.json(value, { status });
const errorResponse = (code: string, message: string, status = 400) =>
  json({ error: { code, message } }, status);

async function readBoundedText(request: Request, maxBytes: number): Promise<string> {
  const contentLength = request.headers.get("content-length");
  if (contentLength !== null) {
    const declared = Number(contentLength);
    if (Number.isFinite(declared) && declared > maxBytes) {
      throw Object.assign(new Error("Request body too large"), { code: "body_too_large" });
    }
  }
  const stream = request.body;
  if (!stream) return "";
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw Object.assign(new Error("Request body too large"), { code: "body_too_large" });
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const combined = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder("utf-8", { fatal: true }).decode(combined);
}

/**
 * Handles the additive live phone-call monitoring, whisper-steer, and one-tap hangup HTTP routes:
 * - `GET /v1/phone-line/active-call`
 * - `POST /v1/phone-line/active-call/whisper`
 * - `POST /v1/phone-line/active-call/hangup`
 *
 * Returns `null` for any other path so `service.ts` continues normal routing.
 */
export async function handlePhoneLineLiveHttpRequest(input: {
  url: URL;
  request: Request;
  endpoint?: PhoneLineLiveEndpoint;
  onVocalisHealthUpdated?: (health: VocalisHealthSummary) => void;
  readBody?: (request: Request, maxBytes: number) => Promise<string>;
}): Promise<Response | null> {
  const { pathname } = input.url;
  if (
    pathname !== "/v1/phone-line/active-call" &&
    pathname !== "/v1/phone-line/active-call/whisper" &&
    pathname !== "/v1/phone-line/active-call/hangup" &&
    pathname !== "/v1/phone-line/active-call/take-over" &&
    pathname !== "/v1/phone-line/bridge-health"
  ) {
    return null;
  }

  if (pathname === "/v1/phone-line/bridge-health") {
    if (input.request.method !== "POST") {
      return errorResponse("method_not_allowed", "Use POST for /v1/phone-line/bridge-health", 405);
    }
    if (!input.endpoint) {
      return errorResponse("unavailable", "Live phone-call health monitor is unavailable", 503);
    }
    let rawBody: string;
    try {
      rawBody = await (input.readBody ?? readBoundedText)(
        input.request,
        PHONE_LINE_LIVE_HTTP_BODY_MAX_BYTES,
      );
    } catch (error) {
      if (
        (error instanceof Error && error.name === "RequestBodyTooLarge") ||
        (typeof error === "object" &&
          error !== null &&
          (error as { code?: unknown }).code === "body_too_large")
      ) {
        return errorResponse("invalid_request", "Bridge health request is too large", 413);
      }
      return errorResponse("invalid_request", "Could not read bridge health request body", 400);
    }
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(rawBody);
    } catch {
      return errorResponse("invalid_request", "Invalid bridge health JSON", 400);
    }
    const parsed = vocalisHealthSummarySchema.safeParse(parsedJson);
    if (!parsed.success) {
      return errorResponse(
        "invalid_request",
        parsed.error.issues[0]?.message ?? "Invalid Vocalis bridge health payload",
        400,
      );
    }
    input.endpoint.updateVocalisHealth?.(parsed.data);
    input.onVocalisHealthUpdated?.(parsed.data);
    return json({ ok: true, vocalis: parsed.data }, 200);
  }

  if (pathname === "/v1/phone-line/active-call") {
    if (input.request.method !== "GET") {
      return errorResponse("method_not_allowed", "Use GET for /v1/phone-line/active-call", 405);
    }
    if (!input.endpoint) {
      return json(createIdleActivePhoneCallSnapshot(), 200);
    }
    try {
      const snapshot = activePhoneCallSnapshotSchema.parse(await input.endpoint.getActiveCall());
      return json(snapshot, 200);
    } catch (error) {
      return errorResponse(
        "internal_error",
        error instanceof Error && error.message
          ? error.message
          : "Could not read active phone call snapshot",
        500,
      );
    }
  }

  if (pathname === "/v1/phone-line/active-call/whisper") {
    if (input.request.method !== "POST") {
      return errorResponse(
        "method_not_allowed",
        "Use POST for /v1/phone-line/active-call/whisper",
        405,
      );
    }
    if (!input.endpoint) {
      return errorResponse("unavailable", "Live phone-call whisper is unavailable", 503);
    }
    let rawBody: string;
    try {
      rawBody = await (input.readBody ?? readBoundedText)(
        input.request,
        PHONE_LINE_LIVE_HTTP_BODY_MAX_BYTES,
      );
    } catch (error) {
      if (
        (error instanceof Error && error.name === "RequestBodyTooLarge") ||
        (typeof error === "object" &&
          error !== null &&
          (error as { code?: unknown }).code === "body_too_large")
      ) {
        return errorResponse("invalid_request", "Whisper request is too large", 413);
      }
      return errorResponse("invalid_request", "Could not read whisper request body", 400);
    }
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(rawBody);
    } catch {
      return errorResponse("invalid_request", "Invalid whisper JSON", 400);
    }
    const parsed = phoneLineWhisperRequestSchema.safeParse(parsedJson);
    if (!parsed.success) {
      return errorResponse(
        "invalid_request",
        parsed.error.issues[0]?.message ?? "Invalid whisper request",
        400,
      );
    }
    try {
      const result = phoneLineWhisperResponseSchema.parse(
        await input.endpoint.whisper({
          instruction: parsed.data.instruction,
          ...(parsed.data.sessionId ? { sessionId: parsed.data.sessionId } : {}),
        }),
      );
      return json(result, result.ok ? 200 : 409);
    } catch (error) {
      return errorResponse(
        "internal_error",
        error instanceof Error && error.message ? error.message : "Could not deliver whisper",
        500,
      );
    }
  }

  if (pathname === "/v1/phone-line/active-call/take-over") {
    if (input.request.method !== "POST") {
      return errorResponse(
        "method_not_allowed",
        "Use POST for /v1/phone-line/active-call/take-over",
        405,
      );
    }
    if (!input.endpoint?.takeOver) {
      return errorResponse("unavailable", "Live phone-call take over is unavailable", 503);
    }
    let rawBody = "";
    try {
      rawBody = await (input.readBody ?? readBoundedText)(
        input.request,
        PHONE_LINE_LIVE_HTTP_BODY_MAX_BYTES,
      );
    } catch (error) {
      if (
        (error instanceof Error && error.name === "RequestBodyTooLarge") ||
        (typeof error === "object" &&
          error !== null &&
          (error as { code?: unknown }).code === "body_too_large")
      ) {
        return errorResponse("invalid_request", "Take over request is too large", 413);
      }
      return errorResponse("invalid_request", "Could not read take over request body", 400);
    }
    let parsedJson: unknown = {};
    if (rawBody.trim().length > 0) {
      try {
        parsedJson = JSON.parse(rawBody);
      } catch {
        return errorResponse("invalid_request", "Invalid take over JSON", 400);
      }
    }
    const parsed = phoneLineTakeOverRequestSchema.safeParse(parsedJson);
    if (!parsed.success) {
      return errorResponse(
        "invalid_request",
        parsed.error.issues[0]?.message ?? "Invalid take over request",
        400,
      );
    }
    try {
      const result = phoneLineTakeOverResponseSchema.parse(
        await input.endpoint.takeOver({
          reason: parsed.data.reason ?? DEFAULT_OWNER_TAKE_OVER_REASON,
          ...(parsed.data.sessionId ? { sessionId: parsed.data.sessionId } : {}),
        }),
      );
      return json(result, result.ok ? 200 : 409);
    } catch (error) {
      return errorResponse(
        "internal_error",
        error instanceof Error && error.message ? error.message : "Could not take over phone call",
        500,
      );
    }
  }

  // POST /v1/phone-line/active-call/hangup
  if (input.request.method !== "POST") {
    return errorResponse(
      "method_not_allowed",
      "Use POST for /v1/phone-line/active-call/hangup",
      405,
    );
  }
  if (!input.endpoint) {
    return errorResponse("unavailable", "Live phone-call hangup is unavailable", 503);
  }
  let rawBody = "";
  try {
    rawBody = await (input.readBody ?? readBoundedText)(
      input.request,
      PHONE_LINE_LIVE_HTTP_BODY_MAX_BYTES,
    );
  } catch (error) {
    if (
      (error instanceof Error && error.name === "RequestBodyTooLarge") ||
      (typeof error === "object" &&
        error !== null &&
        (error as { code?: unknown }).code === "body_too_large")
    ) {
      return errorResponse("invalid_request", "Hangup request is too large", 413);
    }
    return errorResponse("invalid_request", "Could not read hangup request body", 400);
  }
  let parsedJson: unknown = {};
  if (rawBody.trim().length > 0) {
    try {
      parsedJson = JSON.parse(rawBody);
    } catch {
      return errorResponse("invalid_request", "Invalid hangup JSON", 400);
    }
  }
  const parsed = phoneLineHangupRequestSchema.safeParse(parsedJson);
  if (!parsed.success) {
    return errorResponse(
      "invalid_request",
      parsed.error.issues[0]?.message ?? "Invalid hangup request",
      400,
    );
  }
  try {
    const result = phoneLineHangupResponseSchema.parse(
      await input.endpoint.hangup({
        reason: parsed.data.reason ?? DEFAULT_OWNER_HANGUP_REASON,
        ...(parsed.data.sessionId ? { sessionId: parsed.data.sessionId } : {}),
      }),
    );
    return json(result, result.ok ? 200 : 409);
  } catch (error) {
    return errorResponse(
      "internal_error",
      error instanceof Error && error.message ? error.message : "Could not hang up phone call",
      500,
    );
  }
}

export function isPhoneLineLiveWsMessage(value: unknown): boolean {
  if (typeof value !== "object" || value === null) return false;
  const type = (value as { type?: unknown }).type;
  return (
    type === "phone_line.active_call.get" ||
    type === "phone_line.active_call.whisper" ||
    type === "phone_line.active_call.hangup" ||
    type === "phone_line.active_call.take_over"
  );
}

/**
 * Handles control-WebSocket RPC frames for live phone-call monitoring, whisper-steer, and one-tap
 * hangup so enrolled Android clients work over the existing authenticated control socket without
 * requiring native Java route changes.
 */
export async function handlePhoneLineLiveWsMessage(input: {
  endpoint?: PhoneLineLiveEndpoint;
  value: unknown;
  authorize?: () => void;
  send: (event: PhoneLineLiveWsResponseEvent) => void | boolean;
}): Promise<boolean> {
  if (!isPhoneLineLiveWsMessage(input.value)) return false;
  const raw = input.value as Record<string, unknown>;
  const type = raw.type as (typeof PHONE_LINE_LIVE_WS_MESSAGE_TYPES)[number];
  const requestId =
    typeof raw.requestId === "string" && raw.requestId.trim().length > 0
      ? raw.requestId.trim().slice(0, 128)
      : "invalid";
  const action: PhoneLineLiveWsResponseEvent["action"] =
    type === "phone_line.active_call.get"
      ? "get"
      : type === "phone_line.active_call.whisper"
        ? "whisper"
        : type === "phone_line.active_call.take_over"
          ? "take_over"
          : "hangup";

  const sendResponse = (payload: PhoneLineLiveWsResponseEvent) => {
    input.send(phoneLineLiveWsResponseEventSchema.parse(payload));
  };

  try {
    input.authorize?.();
    if (type === "phone_line.active_call.get") {
      const parsed = phoneLineLiveWsGetCommandSchema.safeParse(input.value);
      if (!parsed.success) throw new Error("Invalid active-call snapshot request");
      const snapshot = input.endpoint
        ? activePhoneCallSnapshotSchema.parse(await input.endpoint.getActiveCall())
        : createIdleActivePhoneCallSnapshot();
      sendResponse({
        type: "phone_line.active_call.response",
        requestId: parsed.data.requestId,
        action: "get",
        ok: true,
        snapshot,
      });
      return true;
    }

    if (!input.endpoint) {
      throw new Error("Live phone-call controls are unavailable on this daemon");
    }

    if (type === "phone_line.active_call.whisper") {
      const parsed = phoneLineLiveWsWhisperCommandSchema.safeParse(input.value);
      if (!parsed.success) {
        throw new Error(parsed.error.issues[0]?.message ?? "Invalid whisper request");
      }
      const result = phoneLineWhisperResponseSchema.parse(
        await input.endpoint.whisper({
          instruction: parsed.data.instruction,
          ...(parsed.data.sessionId ? { sessionId: parsed.data.sessionId } : {}),
        }),
      );
      sendResponse({
        type: "phone_line.active_call.response",
        requestId: parsed.data.requestId,
        action: "whisper",
        ok: result.ok,
        whisper: result,
        ...(result.reason ? { reason: result.reason } : {}),
      });
      return true;
    }

    if (type === "phone_line.active_call.take_over") {
      if (!input.endpoint.takeOver) {
        throw new Error("Live phone-call take over is unavailable on this daemon");
      }
      const parsed = phoneLineLiveWsTakeOverCommandSchema.safeParse(input.value);
      if (!parsed.success) {
        throw new Error(parsed.error.issues[0]?.message ?? "Invalid take over request");
      }
      const result = phoneLineTakeOverResponseSchema.parse(
        await input.endpoint.takeOver({
          reason: parsed.data.reason ?? DEFAULT_OWNER_TAKE_OVER_REASON,
          ...(parsed.data.sessionId ? { sessionId: parsed.data.sessionId } : {}),
        }),
      );
      sendResponse({
        type: "phone_line.active_call.response",
        requestId: parsed.data.requestId,
        action: "take_over",
        ok: result.ok,
        takeOver: result,
        ...(result.reason ? { reason: result.reason } : {}),
      });
      return true;
    }

    const parsed = phoneLineLiveWsHangupCommandSchema.safeParse(input.value);
    if (!parsed.success) {
      throw new Error(parsed.error.issues[0]?.message ?? "Invalid hangup request");
    }
    const result = phoneLineHangupResponseSchema.parse(
      await input.endpoint.hangup({
        reason: parsed.data.reason ?? DEFAULT_OWNER_HANGUP_REASON,
        ...(parsed.data.sessionId ? { sessionId: parsed.data.sessionId } : {}),
      }),
    );
    sendResponse({
      type: "phone_line.active_call.response",
      requestId: parsed.data.requestId,
      action: "hangup",
      ok: result.ok,
      hangup: result,
      ...(result.reason ? { reason: result.reason } : {}),
    });
    return true;
  } catch (error) {
    sendResponse({
      type: "phone_line.active_call.response",
      requestId,
      action,
      ok: false,
      reason:
        error instanceof Error && error.message
          ? error.message.slice(0, 500)
          : "Phone-line request failed",
    });
    return true;
  }
}

export type ActivePhoneCallRuntimeRecord = {
  sessionId: string;
  phase: PhoneLineCallPhase;
  callerNumber: string | null;
  callDirection: PhoneLineCallDirection;
  startedAt: string;
  whispers: PhoneLineTranscriptEntry[];
};

export function resolvePhonePersonaDisplayName(input: {
  personaId: string | null;
  displayName: string | null;
  martaSurname: string;
  kateSurname: string;
}): string | null {
  const id = (input.personaId ?? "").toLowerCase();
  if (id === "renata-public") return `Renata ${DEFAULT_PUBLIC_SURNAMES[id]}`;
  const base = (input.displayName ?? "").trim();
  if (id.includes("marta") || base.toLowerCase() === "marta") {
    return `Marta ${input.martaSurname}`.trim();
  }
  if (id.includes("kate") || base.toLowerCase() === "kate") {
    return `Kate ${input.kateSurname}`.trim();
  }
  return base || input.personaId;
}

const MAX_TRANSCRIPT_TEXT_CHARS = 8000;

function clampTranscriptText(text: string): string {
  return text.length > MAX_TRANSCRIPT_TEXT_CHARS ? text.slice(0, MAX_TRANSCRIPT_TEXT_CHARS) : text;
}

export function extractPhoneCallTranscript(
  events: readonly EventEnvelope[],
  whispers: readonly PhoneLineTranscriptEntry[] = [],
  maxEntries = 100,
): PhoneLineTranscriptEntry[] {
  const entries: PhoneLineTranscriptEntry[] = [];
  for (const event of events) {
    if (event.type === "UserTurnFinal") {
      const text = clampTranscriptText(event.payload.text.trim());
      if (!text) continue;
      entries.push({
        id: event.eventId,
        role: "caller",
        text,
        createdAt: event.createdAt,
        sequence: event.sequence,
      });
    } else if (event.type === "AssistantTurnFinal") {
      const text = clampTranscriptText(event.payload.text.trim());
      if (!text) continue;
      entries.push({
        id: event.eventId,
        role: "assistant",
        text,
        createdAt: event.createdAt,
        sequence: event.sequence,
      });
    }
  }
  const merged = [...entries, ...whispers].toSorted((a, b) => {
    const timeDiff = Date.parse(a.createdAt) - Date.parse(b.createdAt);
    if (Number.isFinite(timeDiff) && timeDiff !== 0) return timeDiff;
    return (a.sequence ?? Number.MAX_SAFE_INTEGER) - (b.sequence ?? Number.MAX_SAFE_INTEGER);
  });
  return merged.length > maxEntries ? merged.slice(merged.length - maxEntries) : merged;
}

export type RuntimePhoneLineLiveDeps = {
  getActiveRecord: () => ActivePhoneCallRuntimeRecord | undefined;
  getAuthState: (sessionId: string) => PhoneLineAuthState | undefined;
  getPersona: (sessionId: string) => { id: string; displayName: string } | undefined;
  recording?: (sessionId: string) => boolean;
  getPhoneLineSettings: () => {
    martaSurname: string;
    kateSurname: string;
    audioBackend?: PhoneLineAudioBackend;
  };
  getNativeAudio?: () => PhoneLineNativeAudioStatus | null | undefined;
  readSessionEvents: (sessionId: string) => readonly EventEnvelope[];
  deliverWhisper: (sessionId: string, instruction: string) => boolean | Promise<boolean>;
  hangupCall: (
    sessionId: string,
    reason: string,
  ) => Promise<{ ok: boolean; ended?: boolean; reason?: string }>;
  takeOverCall?: (
    sessionId: string,
    reason: string,
  ) => Promise<{ ok: boolean; takenOver?: boolean; reason?: string }>;
  onVocalisHealthUpdated?: (health: VocalisHealthSummary) => void;
  now?: () => Date;
};

/**
 * Builds the runtime-backed `PhoneLineLiveEndpoint` used by `GET /v1/phone-line/active-call`,
 * `POST /v1/phone-line/active-call/whisper`, `POST /v1/phone-line/active-call/hangup`, and the
 * control-WebSocket RPC bridge.
 */
export function createRuntimePhoneLineLiveEndpoint(
  deps: RuntimePhoneLineLiveDeps,
): PhoneLineLiveEndpoint {
  const now = deps.now ?? (() => new Date());
  let vocalisHealth: VocalisHealthSummary = { status: "disconnected" };

  return {
    updateVocalisHealth(health: VocalisHealthSummary) {
      vocalisHealth = { ...health };
      deps.onVocalisHealthUpdated?.({ ...health });
    },

    getActiveCall(): ActivePhoneCallSnapshot {
      const settings = deps.getPhoneLineSettings();
      const nativeAudio = deps.getNativeAudio?.();
      const active = deps.getActiveRecord();
      if (!active) {
        return createIdleActivePhoneCallSnapshot(vocalisHealth, {
          ...(nativeAudio !== undefined ? { nativeAudio } : {}),
          ...(settings.audioBackend !== undefined ? { audioBackend: settings.audioBackend } : {}),
        });
      }
      const persona = deps.getPersona(active.sessionId);
      const events = deps.readSessionEvents(active.sessionId);
      return activePhoneCallSnapshotSchema.parse({
        active: active.phase !== "idle",
        sessionId: active.sessionId,
        phase: active.phase,
        callerNumber: active.callerNumber,
        callDirection: active.callDirection,
        personaId: persona?.id ?? null,
        personaDisplayName: resolvePhonePersonaDisplayName({
          personaId: persona?.id ?? null,
          displayName: persona?.displayName ?? null,
          martaSurname: settings.martaSurname,
          kateSurname: settings.kateSurname,
        }),
        authState: deps.getAuthState(active.sessionId) ?? "external_public",
        startedAt: active.startedAt,
        transcript: extractPhoneCallTranscript(events, active.whispers),
        vocalis: vocalisHealth,
        ...(nativeAudio !== undefined ? { nativeAudio } : {}),
        ...(settings.audioBackend !== undefined ? { audioBackend: settings.audioBackend } : {}),
        recordCalls: deps.recording?.(active.sessionId) ?? false,
      });
    },

    async whisper(input): Promise<PhoneLineWhisperResponse> {
      const active = deps.getActiveRecord();
      if (!active || active.phase === "idle" || active.phase === "ending") {
        return { ok: false, delivered: false, reason: "No active phone call to steer." };
      }
      if (input.sessionId && input.sessionId !== active.sessionId) {
        return {
          ok: false,
          sessionId: active.sessionId,
          delivered: false,
          reason: "Requested session does not match the active phone call.",
        };
      }
      const delivered = await deps.deliverWhisper(active.sessionId, input.instruction);
      if (!delivered) {
        return {
          ok: false,
          sessionId: active.sessionId,
          delivered: false,
          reason: "Could not deliver whisper to the active voice call.",
        };
      }
      active.whispers.push({
        id: `whisper:${crypto.randomUUID()}`,
        role: "whisper",
        text: input.instruction,
        createdAt: now().toISOString(),
      });
      if (active.whispers.length > 50) {
        active.whispers.splice(0, active.whispers.length - 50);
      }
      return {
        ok: true,
        sessionId: active.sessionId,
        delivered: true,
      };
    },

    async hangup(input): Promise<PhoneLineHangupResponse> {
      const active = deps.getActiveRecord();
      if (!active || active.phase === "idle") {
        return { ok: false, ended: false, reason: "No active phone call to hang up." };
      }
      if (input.sessionId && input.sessionId !== active.sessionId) {
        return {
          ok: false,
          sessionId: active.sessionId,
          ended: false,
          reason: "Requested session does not match the active phone call.",
        };
      }
      const previousPhase = active.phase;
      active.phase = "ending";
      try {
        const outcome = await deps.hangupCall(active.sessionId, input.reason);
        if (!outcome.ok && deps.getActiveRecord()?.sessionId === active.sessionId) {
          active.phase = previousPhase;
        }
        return {
          ok: outcome.ok,
          sessionId: active.sessionId,
          ended: outcome.ended ?? outcome.ok,
          ...(outcome.reason ? { reason: outcome.reason } : {}),
        };
      } catch (error) {
        if (deps.getActiveRecord()?.sessionId === active.sessionId) {
          active.phase = previousPhase;
        }
        throw error;
      }
    },

    async takeOver(input): Promise<PhoneLineTakeOverResponse> {
      const active = deps.getActiveRecord();
      if (!active || active.phase === "idle") {
        return { ok: false, takenOver: false, reason: "No active phone call to take over." };
      }
      if (input.sessionId && input.sessionId !== active.sessionId) {
        return {
          ok: false,
          sessionId: active.sessionId,
          takenOver: false,
          reason: "Requested session does not match the active phone call.",
        };
      }
      if (!deps.takeOverCall) {
        return {
          ok: false,
          sessionId: active.sessionId,
          takenOver: false,
          reason: "Take over is not configured on this daemon.",
        };
      }
      const previousPhase = active.phase;
      active.phase = "ending";
      try {
        const outcome = await deps.takeOverCall(active.sessionId, input.reason);
        if (!outcome.ok && deps.getActiveRecord()?.sessionId === active.sessionId) {
          active.phase = previousPhase;
        }
        return {
          ok: outcome.ok,
          sessionId: active.sessionId,
          takenOver: outcome.takenOver ?? outcome.ok,
          ...(outcome.reason ? { reason: outcome.reason } : {}),
        };
      } catch (error) {
        if (deps.getActiveRecord()?.sessionId === active.sessionId) {
          active.phase = previousPhase;
        }
        throw error;
      }
    },
  };
}
