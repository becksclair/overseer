import {
  Ledger,
  type EventDraft,
  type OperatorBinding,
  type SessionSettingsRecord,
} from "./ledger.ts";
import type {
  CommandEnvelope,
  ClientDeliveryEnqueue,
  EventEnvelope,
  GeminiControlClientMessage,
  GeminiControlServerMessage,
  Provider,
  SessionOwner,
  VoiceAudioSettings,
  VoiceSettings,
} from "@overseer/protocol";
import { AttachmentStore } from "./attachments.ts";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { rm } from "node:fs/promises";
import {
  PRODUCTION_CODING_CONFIRMATION,
  PRODUCTION_CODING_RECOVERY_CONFIRMATION,
  PRODUCTION_CODING_LEASE_HEADER,
} from "./production-coding-lease.ts";
import {
  androidEnrollmentExchangeSchema,
  androidEnrollmentQrResponseSchema,
  androidEnrollmentTicketRequestSchema,
  androidDeviceListResponseSchema,
  SESSION_CATALOG_DEFAULT_LIMIT,
  SESSION_CATALOG_MAX_LIMIT,
  sessionCatalogCursorSchema,
  sessionCatalogPageSchema,
  sessionCatalogStatusSchema,
  parseCommandEnvelope,
  parseClientDeliveryControlClientMessage,
  parseClientDeliveryControlServerMessage,
  parseGeminiControlClientMessage,
  sessionDeletionStatusSchema,
  SETTINGS_CAPABILITIES_BASE,
} from "@overseer/protocol";
export { Ledger } from "./ledger.ts";

type SocketData = {
  clientId: string;
  principal: AuthPrincipal;
  sessionId?: string;
  epoch?: number;
  owner?: SessionOwner;
};
export type CommandHandler = (command: CommandEnvelope) => readonly EventDraft[];
export type AuthPrincipal = { kind: "admin" } | { kind: "device"; deviceId: string };
export type AuthPredicate = (
  request: Request,
) => boolean | AuthPrincipal | Promise<boolean | AuthPrincipal>;
export type SessionBootstrap = {
  mode: "start" | "resume";
  sessionId: string;
  provider: Provider;
  owner: SessionOwner;
  afterSequence: number;
  productionCodingLease?: string;
};
export type PreparedSession = {
  binding?: OperatorBinding;
  settings?: VoiceSettings;
  commit(): void | Promise<void>;
  rollback(): void | Promise<void>;
};
export type PreparedReset = {
  binding: OperatorBinding;
  /** Publishes only recoverable in-process state after the ledger commit. */
  commit(): void;
  rollback(): void | Promise<void>;
};
export type OpenAiCallRequest = {
  sessionId: string;
  connectionEpoch: number;
  owner?: Extract<SessionOwner, "desktop" | "android">;
  sdp: string;
};
export type OpenAiCallEndRequest = {
  sessionId: string;
  connectionEpoch: number;
};
export type GeminiEphemeralTokenRequest = {
  sessionId: string;
  connectionEpoch: number;
};
export type OwningClientDeliveryRequest = Omit<ClientDeliveryEnqueue, "recipientId" | "owner">;
export type ControlServiceOptions = {
  port?: number;
  hostname?: string;
  ledger?: Ledger;
  ledgerPath?: string;
  authenticate?: AuthPredicate;
  decide?: CommandHandler;
  afterCommit?: (
    command: CommandEnvelope,
    result: ReturnType<Ledger["commitCommand"]>,
  ) => void | Promise<void>;
  onError?: (error: unknown) => void;
  prepareSession?: (session: SessionBootstrap) => Promise<PreparedSession>;
  prepareReset?: (
    command: Extract<CommandEnvelope, { type: "SessionReset" }>,
  ) => Promise<PreparedReset>;
  executeDeletion?: (
    command: Extract<CommandEnvelope, { type: "HistoryDeleteSession" | "HistoryDeleteAll" }>,
    actorId: string,
    androidDeviceId?: string,
  ) => Promise<ReturnType<Ledger["deletionResult"]>>;
  retryDeletion?: (
    deletionOperationId: string,
    actorId: string,
    androidDeviceId?: string,
  ) => Promise<ReturnType<Ledger["deletionResult"]>>;
  createOpenAiCall?: (request: OpenAiCallRequest) => Promise<{ answerSdp: string }>;
  endOpenAiCall?: (request: OpenAiCallEndRequest) => { closed: boolean };
  createGeminiEphemeralToken?: (request: GeminiEphemeralTokenRequest) => Promise<unknown>;
  applySessionAudioSettings?: (request: {
    sessionId: string;
    connectionEpoch: number;
    expectedRevision: number;
    audio: VoiceAudioSettings;
  }) => Promise<SessionSettingsRecord>;
  onSession?: (session: {
    sessionId: string;
    provider: Provider;
    owner: SessionOwner;
    connectionEpoch: number;
  }) => void;
  handleGeminiMessage?: (input: {
    sessionId: string;
    connectionEpoch: number;
    owner: SessionOwner;
    message: GeminiControlClientMessage;
  }) => void | Promise<void>;
  exchangeAndroidEnrollment?: (
    request: ReturnType<typeof androidEnrollmentExchangeSchema.parse>,
  ) => unknown;
  createAndroidEnrollmentTicket?: (
    request: ReturnType<typeof androidEnrollmentTicketRequestSchema.parse>,
  ) => unknown;
  createAndroidEnrollmentQr?: () => unknown | Promise<unknown>;
  listAndroidDevices?: () => unknown;
  revokeAndroidDevice?: (deviceId: string) => unknown;
  prepareProductionCodingLease?: (runId: string) => Promise<unknown>;
  recoverProductionCodingLease?: (runId: string) => Promise<unknown>;
  productionCodingLeaseStatus?: (credential: string) => Promise<unknown>;
  releaseProductionCodingLease?: (credential: string) => Promise<unknown>;
  attachmentRoot?: string;
};

const json = (value: unknown, status = 200) => Response.json(value, { status });
const errorResponse = (code: string, message: string, status = 400) =>
  json({ error: { code, message } }, status);
const settingsErrorResponse = (code: string, message: string, status: number, current?: unknown) =>
  json({ error: { code, message }, ...(current === undefined ? {} : { current }) }, status);
const safeMessage = (error: unknown) => {
  const message = error instanceof Error ? error.message : "Request rejected";
  return message.length > 200 ? message.slice(0, 200) : message;
};
const errorCode = (error: unknown) =>
  typeof error === "object" && error !== null && "code" in error
    ? String((error as { code: unknown }).code)
    : "invalid_request";

const OPENAI_CALL_BODY_MAX_BYTES = 1_100_000;
class RequestBodyTooLarge extends Error {}

async function readBoundedRequestBody(request: Request, maxBytes: number): Promise<string> {
  const declaredLength = request.headers.get("content-length");
  if (declaredLength !== null && Number(declaredLength) > maxBytes) {
    await request.body?.cancel().catch(() => {});
    throw new RequestBodyTooLarge("Request body is too large");
  }
  const reader = request.body?.getReader();
  if (!reader) return "";
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        try {
          await reader.cancel("Request body is too large");
        } catch {
          /* release the lock below even if cancellation races the producer */
        }
        throw new RequestBodyTooLarge("Request body is too large");
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
}

function sessionCatalogLimit(url: URL): number {
  const values = url.searchParams.getAll("limit");
  if (values.length > 1) throw new Error("limit must be specified at most once");
  const value = values[0];
  if (value === undefined) return SESSION_CATALOG_DEFAULT_LIMIT;
  if (!/^[1-9][0-9]*$/.test(value)) throw new Error("limit must be a strict positive integer");
  const limit = Number(value);
  if (!Number.isSafeInteger(limit) || limit > SESSION_CATALOG_MAX_LIMIT)
    throw new Error(`limit must be between 1 and ${SESSION_CATALOG_MAX_LIMIT}`);
  return limit;
}

function decodeSessionCatalogCursor(
  value: string | null,
): ReturnType<typeof sessionCatalogCursorSchema.parse> | null {
  if (value === null) return null;
  if (
    value.length === 0 ||
    !/^[A-Za-z0-9_-]+$/.test(value) ||
    Buffer.from(value, "base64url").toString("base64url") !== value
  )
    throw new Error("cursor is malformed");
  let decoded: string;
  try {
    decoded = new TextDecoder("utf-8", { fatal: true }).decode(Buffer.from(value, "base64url"));
  } catch {
    throw new Error("cursor is malformed");
  }
  try {
    const candidate = JSON.parse(decoded) as unknown;
    if (
      typeof candidate !== "object" ||
      candidate === null ||
      Object.keys(candidate).join(",") !== "v,updatedAt,sessionId"
    )
      throw new Error("cursor fields are not canonical");
    const parsed = sessionCatalogCursorSchema.parse(candidate);
    if (JSON.stringify(parsed) !== decoded) throw new Error("cursor is not canonical");
    return parsed;
  } catch {
    throw new Error("cursor is malformed");
  }
}

function principal(value: boolean | AuthPrincipal): AuthPrincipal | undefined {
  if (value === true) return { kind: "admin" };
  return value === false ? undefined : value;
}

function handleClientDeliveryMessage(
  ledger: Ledger,
  socket: { send(data: string): unknown },
  data: SocketData,
  input: unknown,
): void {
  if (!data.sessionId || !data.epoch || !data.owner)
    throw new Error("Control session is incomplete");
  const message = parseClientDeliveryControlClientMessage(input);
  const fence = message.type === "client.delivery.ack" ? message.ack : message.request;
  if (
    fence.voiceSessionId !== data.sessionId ||
    fence.recipientId !== data.clientId ||
    fence.owner !== data.owner ||
    fence.connectionEpoch !== data.epoch
  )
    throw new Error("Client delivery identity does not match the authenticated socket");
  const response =
    message.type === "client.delivery.read"
      ? parseClientDeliveryControlServerMessage({
          type: "client.delivery.batch",
          batch: ledger.clientDeliveries(message.request),
        })
      : message.type === "client.delivery.ack"
        ? parseClientDeliveryControlServerMessage({
            type: "client.delivery.receipt",
            receipt: ledger.acknowledgeClientDelivery(message.ack),
          })
        : (() => {
            const recovered = ledger.claimLatestLateOutcomeRecovery(message.request);
            return recovered
              ? parseClientDeliveryControlServerMessage({
                  type: "client.delivery",
                  delivery: recovered.delivery,
                })
              : parseClientDeliveryControlServerMessage({
                  type: "client.late_outcome.empty",
                  result: message.request,
                });
          })();
  socket.send(JSON.stringify(response));
}

function bootstrap(input: unknown): SessionBootstrap {
  if (!input || typeof input !== "object")
    throw new Error("First message must start or resume a session");
  const value = input as Record<string, unknown>;
  const type = value.type;
  const mode =
    type === "start" || type === "SessionStart"
      ? "start"
      : type === "resume" || type === "SessionResume"
        ? "resume"
        : null;
  if (
    !mode ||
    typeof value.sessionId !== "string" ||
    !value.sessionId ||
    (value.provider !== "openai" && value.provider !== "gemini")
  )
    throw new Error("First message must start or resume a session");
  const payload =
    value.payload && typeof value.payload === "object"
      ? (value.payload as Record<string, unknown>)
      : undefined;
  const candidateOwner =
    value.owner ??
    payload?.owner ??
    (value.source === "desktop" || value.source === "android" || value.source === "operator"
      ? value.source
      : undefined);
  const owner =
    candidateOwner === "desktop" || candidateOwner === "android" ? candidateOwner : undefined;
  if (!owner) throw new Error("Control clients must identify as desktop or android");
  const afterSequence: unknown = value.afterSequence ?? payload?.afterSequence ?? 0;
  if (typeof afterSequence !== "number" || !Number.isInteger(afterSequence) || afterSequence < 0)
    throw new Error("Invalid replay cursor");
  const productionCodingLease = value.productionCodingLease;
  if (
    productionCodingLease !== undefined &&
    (mode !== "start" ||
      owner !== "desktop" ||
      typeof productionCodingLease !== "string" ||
      productionCodingLease.length < 32 ||
      productionCodingLease.length > 256)
  )
    throw new Error("Invalid production coding lease bootstrap");
  return {
    mode,
    sessionId: value.sessionId,
    provider: value.provider,
    owner,
    afterSequence: afterSequence as number,
    ...(typeof productionCodingLease === "string" ? { productionCodingLease } : {}),
  };
}

export function createControlService(options: ControlServiceOptions = {}) {
  const traceControl = process.env.OVERSEER_ACCEPTANCE_TRACE_CONTROL === "1";
  let traceBudget = 64;
  const trace = (stage: string, elapsedMs = 0) => {
    if (!traceControl || traceBudget <= 0) return;
    traceBudget -= 1;
    console.log(`overseerd acceptance control ${stage} ${Math.max(0, Math.round(elapsedMs))}ms`);
  };
  const ownsLedger = options.ledger === undefined;
  const ledger = options.ledger ?? new Ledger(options.ledgerPath ?? ":memory:");
  const temporaryAttachmentRoot =
    !options.attachmentRoot && (!options.ledgerPath || options.ledgerPath === ":memory:");
  const attachmentRoot =
    options.attachmentRoot ??
    (options.ledgerPath && options.ledgerPath !== ":memory:"
      ? `${options.ledgerPath}.attachments`
      : join(tmpdir(), `overseer-attachments-${process.pid}-${crypto.randomUUID()}`));
  const attachments = new AttachmentStore(attachmentRoot, ledger);
  const authenticate = options.authenticate ?? (() => true);
  const decide = options.decide ?? (() => []);
  const clients = new Map<unknown, SocketData>();
  let closed = false;

  const deliverVoiceUpdate = (
    socket: unknown,
    data: SocketData,
    batch: ReturnType<Ledger["voiceUpdateProjection"]>,
  ) => {
    if (!data.sessionId || !data.epoch || !data.owner || (socket as any).readyState !== 1) return;
    const result = ledger.enqueueClientDelivery({
      deliveryId: [
        "voice-update",
        batch.voiceSessionId,
        batch.delegationId,
        batch.connectionEpoch,
        batch.throughSourceSequence,
      ].join(":"),
      voiceSessionId: batch.voiceSessionId,
      recipientId: data.clientId,
      owner: data.owner,
      connectionEpoch: batch.connectionEpoch,
      expectedThreadGeneration: batch.threadGeneration,
      expectedContextEpoch: batch.contextEpoch,
      payload: { kind: "voice_update_batch", batch },
    });
    if (!result.duplicate)
      (socket as any).send(
        JSON.stringify(
          parseClientDeliveryControlServerMessage({
            type: "client.delivery",
            delivery: result.delivery,
          }),
        ),
      );
  };

  const publish = (event: EventEnvelope) => {
    for (const [socket, data] of clients) {
      if (
        data.sessionId === event.sessionId &&
        data.epoch === event.connectionEpoch &&
        (socket as any).readyState === 1
      ) {
        try {
          (socket as any).send(JSON.stringify({ type: "event", event }));
        } catch {
          /* closed concurrently */
        }
      }
    }
    try {
      const batch = ledger.voiceUpdateProjectionForEvent(event);
      if (!batch) return;
      const recipients = [...clients.entries()].filter(
        ([socket, data]) =>
          data.sessionId === batch.voiceSessionId &&
          data.epoch === batch.connectionEpoch &&
          data.owner !== undefined &&
          (socket as any).readyState === 1,
      );
      if (recipients.length === 1) {
        const [recipientSocket, recipientData] = recipients[0]!;
        deliverVoiceUpdate(recipientSocket, recipientData, batch);
      } else if (recipients.length > 1) throw new Error("Owning client connection is ambiguous");
    } catch (error) {
      try {
        options.onError?.(error);
      } catch {
        /* diagnostics cannot overturn a durable event */
      }
    }
  };

  const revokeAndroidDevice = (deviceId: string) => {
    if (!options.revokeAndroidDevice)
      return errorResponse("unavailable", "Android revocation is unavailable", 503);
    try {
      const revoked = options.revokeAndroidDevice(deviceId);
      for (const [socket, data] of clients)
        if (data.principal.kind === "device" && data.principal.deviceId === deviceId)
          try {
            (socket as any).close(4003, "Device revoked");
          } catch {
            /* closed concurrently */
          }
      return json(revoked);
    } catch (error) {
      return errorResponse("invalid_request", safeMessage(error));
    }
  };

  const server = Bun.serve<SocketData>({
    hostname: options.hostname ?? "127.0.0.1",
    port: options.port ?? 0,
    fetch: async (request, bunServer) => {
      const url = new URL(request.url);
      if (url.pathname === "/health" && request.method === "GET") return json({ ok: true });
      if (url.pathname === "/v1/android/enroll" && request.method === "POST") {
        if (!options.exchangeAndroidEnrollment)
          return errorResponse("unavailable", "Android enrollment is unavailable", 503);
        try {
          return json(
            options.exchangeAndroidEnrollment(
              androidEnrollmentExchangeSchema.parse(await request.json()),
            ),
            201,
          );
        } catch (error) {
          return errorResponse("invalid_enrollment", safeMessage(error), 400);
        }
      }
      const authenticated = principal(await authenticate(request));
      if (!authenticated) return errorResponse("unauthorized", "Unauthorized", 401);
      const attachmentMatch = url.pathname.match(
        /^\/v1\/sessions\/([^/]+)\/attachments(?:\/([^/]+))?$/,
      );
      if (attachmentMatch && (request.method === "POST" || request.method === "DELETE")) {
        if (authenticated.kind !== "admin")
          return errorResponse("forbidden", "Desktop administrator authorization required", 403);
        const sessionId = decodeURIComponent(attachmentMatch[1] ?? "");
        const clientId = request.headers.get("x-client-id");
        const epoch = Number(request.headers.get("x-connection-epoch"));
        if (!clientId || !Number.isInteger(epoch) || epoch < 1)
          return errorResponse(
            "unauthorized",
            "x-client-id and x-connection-epoch are required",
            401,
          );
        try {
          const live = [...clients.values()].some(
            (data) =>
              data.clientId === clientId &&
              data.sessionId === sessionId &&
              data.epoch === epoch &&
              data.owner === "desktop" &&
              data.principal.kind === "admin",
          );
          if (!live)
            return errorResponse(
              "forbidden",
              "Attachment fence is not an active desktop connection",
              403,
            );
          if (request.method === "DELETE") {
            await attachments.remove(
              decodeURIComponent(attachmentMatch[2] ?? ""),
              sessionId,
              clientId,
              epoch,
            );
            return json({ ok: true });
          }
          const meta = await attachments.upload({
            sessionId,
            ownerId: clientId,
            epoch,
            body: request.body,
            filename: request.headers.get("x-filename") ?? "attachment",
            assertLive: () => {
              const stillLive = [...clients.values()].some(
                (data) =>
                  data.clientId === clientId &&
                  data.sessionId === sessionId &&
                  data.epoch === epoch &&
                  data.owner === "desktop" &&
                  data.principal.kind === "admin",
              );
              if (!stillLive)
                throw new Error("Attachment fence is no longer an active desktop connection");
            },
          });
          return json({ attachment: meta }, 201);
        } catch (error) {
          return errorResponse("invalid_request", safeMessage(error), 400);
        }
      }
      if (url.pathname === "/v1/android/enrollment-tickets" && request.method === "POST") {
        if (authenticated.kind !== "admin")
          return errorResponse("forbidden", "Administrator authorization required", 403);
        if (!options.createAndroidEnrollmentTicket)
          return errorResponse("unavailable", "Android enrollment is unavailable", 503);
        try {
          return json(
            options.createAndroidEnrollmentTicket(
              androidEnrollmentTicketRequestSchema.parse(await request.json()),
            ),
            201,
          );
        } catch (error) {
          return errorResponse("invalid_request", safeMessage(error));
        }
      }
      if (url.pathname === "/v1/android/enrollment-qr" && request.method === "POST") {
        if (authenticated.kind !== "admin")
          return errorResponse("forbidden", "Administrator authorization required", 403);
        if (!options.createAndroidEnrollmentQr)
          return errorResponse("unavailable", "Android enrollment is unavailable", 503);
        try {
          return json(
            androidEnrollmentQrResponseSchema.parse(await options.createAndroidEnrollmentQr()),
            201,
          );
        } catch (error) {
          return errorResponse("invalid_enrollment", safeMessage(error), 400);
        }
      }
      if (url.pathname === "/v1/android/devices" && request.method === "GET") {
        if (authenticated.kind !== "admin")
          return errorResponse("forbidden", "Administrator authorization required", 403);
        return json(
          androidDeviceListResponseSchema.parse({ devices: options.listAndroidDevices?.() ?? [] }),
        );
      }
      if (url.pathname === "/v1/android/devices/self" && request.method === "GET") {
        if (authenticated.kind !== "device")
          return errorResponse("forbidden", "Android device authorization required", 403);
        return json({ deviceId: authenticated.deviceId, status: "active" });
      }
      if (url.pathname === "/v1/android/devices/self" && request.method === "DELETE") {
        if (authenticated.kind !== "device")
          return errorResponse("forbidden", "Android device authorization required", 403);
        return revokeAndroidDevice(authenticated.deviceId);
      }
      const deviceMatch = url.pathname.match(/^\/v1\/android\/devices\/([^/]+)$/);
      if (deviceMatch && request.method === "DELETE") {
        const deviceId = decodeURIComponent(deviceMatch[1] ?? "");
        if (authenticated.kind !== "admin")
          return errorResponse("forbidden", "Administrator authorization required", 403);
        return revokeAndroidDevice(deviceId);
      }
      const catalogDeviceId = authenticated.kind === "device" ? authenticated.deviceId : undefined;
      if (url.pathname === "/v1/sessions/status" && request.method === "GET")
        return json(sessionCatalogStatusSchema.parse(ledger.sessionCatalogStatus(catalogDeviceId)));
      if (url.pathname === "/v1/sessions" && request.method === "GET") {
        try {
          const limit = sessionCatalogLimit(url);
          const cursors = url.searchParams.getAll("cursor");
          if (cursors.length > 1) throw new Error("cursor must be specified at most once");
          const after = decodeSessionCatalogCursor(cursors[0] ?? null);
          return json(
            sessionCatalogPageSchema.parse(
              ledger.sessionCatalogPage(catalogDeviceId, { limit, after }),
            ),
          );
        } catch (error) {
          return errorResponse("invalid_request", safeMessage(error), 400);
        }
      }
      const catalogSessionMatch = url.pathname.match(/^\/v1\/sessions\/([^/]+)$/);
      if (catalogSessionMatch && request.method === "GET") {
        let sessionId: string;
        try {
          sessionId = decodeURIComponent(catalogSessionMatch[1] ?? "");
        } catch {
          return errorResponse("not_found", "Session not found", 404);
        }
        const session = ledger.sessionCatalogSession(catalogDeviceId, sessionId);
        return session ? json(session) : errorResponse("not_found", "Session not found", 404);
      }
      if (url.pathname === "/v1/acceptance/production-coding-leases") {
        if (authenticated.kind !== "admin")
          return errorResponse("forbidden", "Administrator authorization required", 403);
        if (request.method === "POST") {
          if (!options.prepareProductionCodingLease)
            return errorResponse("unavailable", "Production coding acceptance is unavailable", 503);
          try {
            const body = (await request.json()) as Record<string, unknown>;
            if (
              Object.keys(body).toSorted().join(",") !== "confirmation,runId" ||
              body.confirmation !== PRODUCTION_CODING_CONFIRMATION ||
              typeof body.runId !== "string"
            )
              throw new Error("Exact production coding confirmation and runId are required");
            return json(await options.prepareProductionCodingLease(body.runId), 201);
          } catch (error) {
            return errorResponse("invalid_request", safeMessage(error));
          }
        }
      }
      if (url.pathname === "/v1/acceptance/production-coding-leases/current") {
        if (authenticated.kind !== "admin")
          return errorResponse("forbidden", "Administrator authorization required", 403);
        const credential = request.headers.get(PRODUCTION_CODING_LEASE_HEADER) ?? "";
        try {
          if (request.method === "GET") {
            if (!options.productionCodingLeaseStatus)
              return errorResponse(
                "unavailable",
                "Production coding acceptance is unavailable",
                503,
              );
            return json(await options.productionCodingLeaseStatus(credential));
          }
          if (request.method === "DELETE") {
            if (!options.releaseProductionCodingLease)
              return errorResponse(
                "unavailable",
                "Production coding acceptance is unavailable",
                503,
              );
            return json(await options.releaseProductionCodingLease(credential));
          }
        } catch (error) {
          return errorResponse("invalid_request", safeMessage(error));
        }
      }
      if (
        url.pathname === "/v1/acceptance/production-coding-leases/recovery" &&
        request.method === "POST"
      ) {
        if (authenticated.kind !== "admin")
          return errorResponse("forbidden", "Administrator authorization required", 403);
        if (!options.recoverProductionCodingLease)
          return errorResponse("unavailable", "Production coding recovery is unavailable", 503);
        try {
          const body = (await request.json()) as Record<string, unknown>;
          if (
            Object.keys(body).toSorted().join(",") !== "confirmation,runId" ||
            body.confirmation !== PRODUCTION_CODING_RECOVERY_CONFIRMATION ||
            typeof body.runId !== "string"
          )
            throw new Error("Exact production coding recovery confirmation and runId are required");
          return json(await options.recoverProductionCodingLease(body.runId));
        } catch (error) {
          return errorResponse("invalid_request", safeMessage(error));
        }
      }
      if (url.pathname === "/v1/history/deletion-previews" && request.method === "POST") {
        const actorId =
          authenticated.kind === "device"
            ? `android:${authenticated.deviceId}`
            : request.headers.get("x-client-id");
        if (!actorId)
          return errorResponse("invalid_request", "Deletion previews require x-client-id");
        try {
          return json(
            ledger.createDeletionPreview(
              actorId,
              await request.json(),
              authenticated.kind === "device" ? authenticated.deviceId : undefined,
            ),
          );
        } catch (error) {
          return errorResponse("invalid_request", safeMessage(error));
        }
      }
      const deletionRetryMatch = url.pathname.match(
        /^\/v1\/history\/deletion-operations\/([^/]+)\/retry$/,
      );
      if (deletionRetryMatch && request.method === "POST") {
        const actorId =
          authenticated.kind === "device"
            ? `android:${authenticated.deviceId}`
            : request.headers.get("x-client-id");
        if (!actorId)
          return errorResponse("invalid_request", "Deletion retry requires x-client-id");
        if (!options.retryDeletion)
          return errorResponse("unavailable", "History deletion retry is unavailable", 503);
        try {
          const deletionOperationId = decodeURIComponent(deletionRetryMatch[1] ?? "");
          const result = await options.retryDeletion(
            deletionOperationId,
            actorId,
            authenticated.kind === "device" ? authenticated.deviceId : undefined,
          );
          const deletion = result.outcome.deletion;
          if (!deletion) throw new Error("Deletion retry returned no operation");
          return json(
            sessionDeletionStatusSchema.parse({
              deletionOperationId: deletion.deletionOperationId,
              scope: deletion.scope,
              state: deletion.state,
              sessionCount: deletion.sessionCount,
              targetCount: deletion.targetCount,
              counts: deletion.counts,
            }),
          );
        } catch (error) {
          return errorResponse("invalid_request", safeMessage(error));
        }
      }
      if (url.pathname === "/v1/settings/capabilities" && request.method === "GET")
        return json({ ...SETTINGS_CAPABILITIES_BASE, personas: ledger.personaCatalog() });
      if (url.pathname === "/v1/settings/defaults" && request.method === "GET")
        return json(ledger.defaultSettings());
      if (url.pathname === "/v1/settings/defaults" && request.method === "PATCH") {
        try {
          const body = (await request.json()) as Record<string, unknown>;
          if (!Number.isInteger(body.expectedRevision) || !body.settings)
            throw new Error("Expected revision and complete settings are required");
          return json(ledger.updateDefaultSettings(Number(body.expectedRevision), body.settings));
        } catch (error) {
          const code = errorCode(error);
          return settingsErrorResponse(
            code,
            safeMessage(error),
            code === "revision_conflict" ? 409 : 400,
            code === "revision_conflict" ? ledger.defaultSettings() : undefined,
          );
        }
      }
      const sessionSettingsMatch = url.pathname.match(/^\/v1\/sessions\/([^/]+)\/settings$/);
      if (sessionSettingsMatch) {
        let sessionId: string;
        try {
          sessionId = decodeURIComponent(sessionSettingsMatch[1] ?? "");
        } catch {
          return errorResponse("invalid_request", "Invalid session ID");
        }
        if (!sessionId) return errorResponse("invalid_request", "Invalid session ID");
        if (authenticated.kind === "device")
          try {
            ledger.assertSessionAuthorized(sessionId, authenticated.deviceId);
          } catch (error) {
            return errorResponse("forbidden", safeMessage(error), 403);
          }
        if (request.method === "GET") {
          try {
            return json(ledger.sessionSettings(sessionId));
          } catch (error) {
            return errorResponse("not_found", safeMessage(error), 404);
          }
        }
        if (request.method === "PATCH") {
          if (!options.applySessionAudioSettings)
            return errorResponse("unavailable", "Live settings application is unavailable", 503);
          try {
            const body = (await request.json()) as Record<string, unknown>;
            if (
              !Number.isInteger(body.connectionEpoch) ||
              !Number.isInteger(body.expectedRevision) ||
              !body.audio
            )
              throw new Error(
                "Connection epoch, expected revision, and audio settings are required",
              );
            return json(
              await options.applySessionAudioSettings({
                sessionId,
                connectionEpoch: Number(body.connectionEpoch),
                expectedRevision: Number(body.expectedRevision),
                audio: body.audio as VoiceAudioSettings,
              }),
            );
          } catch (error) {
            const code = errorCode(error);
            const status =
              code === "revision_conflict" || code === "apply_pending"
                ? 409
                : code === "unavailable"
                  ? 503
                  : code === "provider_rejected"
                    ? 422
                    : code === "timeout" || code === "apply_failed"
                      ? 502
                      : 400;
            let current: SessionSettingsRecord | undefined;
            try {
              current = ledger.sessionSettings(sessionId);
            } catch {
              current = undefined;
            }
            return settingsErrorResponse(code, safeMessage(error), status, current);
          }
        }
      }
      if (url.pathname === "/v1/openai/calls" && request.method === "POST") {
        if (!options.createOpenAiCall)
          return errorResponse("unavailable", "OpenAI signaling is unavailable", 503);
        try {
          const body = JSON.parse(
            await readBoundedRequestBody(request, OPENAI_CALL_BODY_MAX_BYTES),
          ) as Record<string, unknown>;
          if (
            typeof body.sessionId !== "string" ||
            !body.sessionId ||
            typeof body.connectionEpoch !== "number" ||
            !Number.isInteger(body.connectionEpoch) ||
            body.connectionEpoch < 1 ||
            typeof body.sdp !== "string" ||
            !body.sdp.startsWith("v=0") ||
            body.sdp.length > 1_000_000
          )
            throw new Error("Invalid OpenAI call request");
          if (authenticated.kind === "device")
            ledger.assertSessionAuthorized(body.sessionId, authenticated.deviceId);
          let owner: Extract<SessionOwner, "desktop" | "android"> | undefined;
          try {
            owner = ledger.sessionOwner(body.sessionId);
          } catch {
            // Test doubles may not persist a session timeline; the runtime still rejects
            // any call that cannot resolve an authenticated client owner.
          }
          return json(
            await options.createOpenAiCall({
              sessionId: body.sessionId,
              connectionEpoch: body.connectionEpoch,
              sdp: body.sdp,
              ...(owner ? { owner } : {}),
            }),
          );
        } catch (error) {
          if (error instanceof RequestBodyTooLarge)
            return errorResponse("invalid_request", "OpenAI call request is too large", 413);
          return errorResponse("invalid_request", safeMessage(error));
        }
      }
      if (url.pathname === "/v1/openai/calls" && request.method === "DELETE") {
        if (!options.endOpenAiCall)
          return errorResponse("unavailable", "OpenAI call teardown is unavailable", 503);
        try {
          const body = (await request.json()) as Record<string, unknown>;
          if (
            typeof body.sessionId !== "string" ||
            !body.sessionId ||
            typeof body.connectionEpoch !== "number" ||
            !Number.isInteger(body.connectionEpoch) ||
            body.connectionEpoch < 1
          )
            throw new Error("Invalid OpenAI call teardown request");
          if (authenticated.kind === "device")
            ledger.assertSessionAuthorized(body.sessionId, authenticated.deviceId);
          return json(
            options.endOpenAiCall({
              sessionId: body.sessionId,
              connectionEpoch: body.connectionEpoch,
            }),
          );
        } catch (error) {
          return errorResponse("invalid_request", safeMessage(error));
        }
      }
      if (url.pathname === "/v1/gemini/ephemeral-token" && request.method === "POST") {
        if (authenticated.kind !== "device")
          return errorResponse("forbidden", "Gemini device tokens require an enrolled device", 403);
        if (!options.createGeminiEphemeralToken)
          return errorResponse("unavailable", "Gemini token provisioning is unavailable", 503);
        try {
          const body = (await request.json()) as Record<string, unknown>;
          if (
            typeof body.sessionId !== "string" ||
            !body.sessionId ||
            !Number.isInteger(body.connectionEpoch) ||
            Number(body.connectionEpoch) < 1
          )
            throw new Error("Invalid Gemini token request");
          const tokenRequest = {
            sessionId: body.sessionId,
            connectionEpoch: Number(body.connectionEpoch),
          };
          ledger.assertCurrentAndroidSessionConnection(
            tokenRequest.sessionId,
            "gemini",
            tokenRequest.connectionEpoch,
            authenticated.deviceId,
          );
          const token = await options.createGeminiEphemeralToken(tokenRequest);
          ledger.assertCurrentAndroidSessionConnection(
            tokenRequest.sessionId,
            "gemini",
            tokenRequest.connectionEpoch,
            authenticated.deviceId,
          );
          return json(token);
        } catch (error) {
          return errorResponse("invalid_request", safeMessage(error));
        }
      }
      if (url.pathname !== "/v1/control") return errorResponse("not_found", "Not found", 404);
      const clientId =
        authenticated.kind === "device"
          ? `android:${authenticated.deviceId}`
          : request.headers.get("x-client-id") || crypto.randomUUID();
      if (!bunServer.upgrade(request, { data: { clientId, principal: authenticated } }))
        return errorResponse("upgrade_failed", "WebSocket upgrade failed", 400);
      return undefined;
    },
    websocket: {
      open(socket) {
        clients.set(socket, socket.data);
      },
      close(socket) {
        clients.delete(socket);
      },
      async message(socket, raw) {
        if (closed) return;
        const messageStartedAt = performance.now();
        const mark = (stage: string) => trace(stage, performance.now() - messageStartedAt);
        mark("message-received");
        let commandId: string | undefined;
        try {
          const value = JSON.parse(String(raw));
          const data = socket.data;
          if (!data.sessionId) {
            const init = bootstrap(value);
            mark("start-frame-accepted");
            if (data.principal.kind === "device" && init.owner !== "android")
              throw new Error("Enrolled Android devices must use the Android owner");
            const prepared = options.prepareSession
              ? await (mark("session-prepare-start"), options.prepareSession(init))
              : undefined;
            mark("session-prepare-done");
            if (data.principal.kind === "device" && !prepared)
              throw new Error("Android session preparation is unavailable");
            let epoch: number;
            try {
              if (prepared) {
                epoch =
                  init.mode === "start"
                    ? ledger.startSessionConnection(
                        init.sessionId,
                        init.provider,
                        init.owner,
                        prepared.binding ??
                          (() => {
                            throw new Error("New session preparation did not provide a binding");
                          })(),
                        prepared.settings,
                        data.principal.kind === "device" ? data.principal.deviceId : undefined,
                      )
                    : ledger.resumeSessionConnection(
                        init.sessionId,
                        init.provider,
                        init.owner,
                        data.principal.kind === "device" ? data.principal.deviceId : undefined,
                      );
                await prepared.commit();
                mark("session-commit-done");
              } else {
                epoch = ledger.beginConnection(init.sessionId, init.provider, init.owner);
                mark("session-commit-done");
              }
            } catch (error) {
              await prepared?.rollback();
              throw error;
            }
            data.sessionId = init.sessionId;
            data.epoch = epoch;
            data.owner = init.owner;
            const persona = ledger.personaSnapshot(init.sessionId);
            socket.send(
              JSON.stringify({
                type: "session",
                sessionId: init.sessionId,
                connectionEpoch: epoch,
                provider: init.provider,
                recipientId: data.clientId,
                owner: init.owner,
                threadGeneration: ledger.operatorBinding(init.sessionId)?.threadGeneration,
                contextEpoch: ledger.operatorBinding(init.sessionId)?.contextEpoch,
                persona: {
                  id: persona.id,
                  revision: persona.revision,
                  displayName: persona.displayName,
                },
                livePersona:
                  init.provider === "gemini"
                    ? {
                        provider: "gemini",
                        voice: persona.voices.gemini,
                        systemInstruction: persona.effective.live,
                        promptHash: persona.hashes.effectiveLive,
                      }
                    : { provider: "openai", voice: persona.voices.openai },
              }),
            );
            const binding = ledger.operatorBinding(init.sessionId);
            if (binding)
              for (const delivery of ledger.recoverPendingLateOutcomeDeliveries({
                voiceSessionId: init.sessionId,
                recipientId: data.clientId,
                owner: init.owner,
                connectionEpoch: epoch,
                expectedThreadGeneration: binding.threadGeneration,
                expectedContextEpoch: binding.contextEpoch,
                afterCursor: 0,
              }))
                socket.send(
                  JSON.stringify(
                    parseClientDeliveryControlServerMessage({
                      type: "client.delivery",
                      delivery,
                    }),
                  ),
                );
            options.onSession?.({
              sessionId: init.sessionId,
              provider: init.provider,
              owner: init.owner,
              connectionEpoch: epoch,
            });
            const replay =
              init.mode === "resume" ? ledger.replay(init.sessionId, init.afterSequence) : null;
            const ready = ledger.appendEvent(init.sessionId, epoch, {
              eventId: crypto.randomUUID(),
              source: "system",
              ingestionPolicy: "eligible",
              type: "SessionReady",
              payload: {
                owner: init.owner,
                resumed: init.mode === "resume",
                ...(init.mode === "resume" ? { replayFrom: init.afterSequence } : {}),
              },
            });
            if (replay)
              for (const event of replay.events)
                socket.send(JSON.stringify({ type: "event", event, replay: true }));
            socket.send(JSON.stringify({ type: "event", event: ready }));
            if (init.mode === "resume") {
              const batch = ledger.latestVoiceUpdateProjection(init.sessionId, epoch);
              if (batch) deliverVoiceUpdate(socket, data, batch);
            }
            mark("session-ready-sent");
            return;
          }
          if (
            typeof value === "object" &&
            value !== null &&
            ((value as { type?: unknown }).type === "client.delivery.read" ||
              (value as { type?: unknown }).type === "client.delivery.ack" ||
              (value as { type?: unknown }).type === "client.late_outcome.retrieve")
          ) {
            handleClientDeliveryMessage(ledger, socket, data, value);
            return;
          }
          if (
            typeof value === "object" &&
            value !== null &&
            typeof (value as { type?: unknown }).type === "string" &&
            (value as { type: string }).type.startsWith("gemini.")
          ) {
            if (!data.epoch || !data.owner) throw new Error("Control session is incomplete");
            if (!options.handleGeminiMessage) throw new Error("Gemini control is unavailable");
            const message = parseGeminiControlClientMessage(value);
            await options.handleGeminiMessage({
              sessionId: data.sessionId,
              connectionEpoch: data.epoch,
              owner: data.owner,
              message,
            });
            return;
          }
          const command = parseCommandEnvelope(value);
          commandId = command.commandId;
          if (command.sessionId !== data.sessionId) throw new Error("Session mismatch");
          if (command.source !== data.owner)
            throw new Error("Command source does not match client");
          if (command.type === "ClientAck") {
            const throughSequence = ledger.acknowledge(
              data.clientId,
              data.sessionId,
              command.payload.throughSequence,
            );
            socket.send(JSON.stringify({ type: "ack", throughSequence }));
            return;
          }
          if (command.type === "SessionReset") {
            const existing = ledger.commandResult(command);
            if (existing) {
              socket.send(
                JSON.stringify({
                  type: "command",
                  commandId: command.commandId,
                  duplicate: true,
                  outcome: existing.outcome,
                }),
              );
              return;
            }
            if (!options.prepareReset) throw new Error("Session Reset is unavailable");
            const prepared = await options.prepareReset(command);
            let result: ReturnType<Ledger["commitSessionReset"]>;
            try {
              result = ledger.commitSessionReset(command, prepared.binding);
            } catch (error) {
              await prepared.rollback();
              throw error;
            }
            if (result.duplicate) await prepared.rollback();
            else {
              try {
                await prepared.commit();
              } catch (error) {
                // The durable binding is authoritative; runtime lookup reconciles stale cache state.
                try {
                  options.onError?.(error);
                } catch {
                  // Diagnostics cannot overturn a durable successful Reset receipt.
                }
              }
            }
            socket.send(
              JSON.stringify({
                type: "command",
                commandId: command.commandId,
                duplicate: result.duplicate,
                outcome: result.outcome,
              }),
            );
            return;
          }
          if (command.type === "HistoryDeleteSession" || command.type === "HistoryDeleteAll") {
            if (!options.executeDeletion) throw new Error("History deletion is unavailable");
            const result = await options.executeDeletion(
              command,
              data.clientId,
              data.principal.kind === "device" ? data.principal.deviceId : undefined,
            );
            socket.send(
              JSON.stringify({
                type: "command",
                commandId: command.commandId,
                duplicate: result.duplicate,
                outcome: result.outcome,
              }),
            );
            return;
          }
          const result = ledger.commitCommand(command, decide, publish, undefined, data.clientId);
          socket.send(
            JSON.stringify({
              type: "command",
              commandId: command.commandId,
              duplicate: result.duplicate,
              outcome: result.outcome,
            }),
          );
          if (options.afterCommit)
            Promise.resolve(options.afterCommit(command, result)).catch((error) =>
              options.onError?.(error),
            );
        } catch (error) {
          mark("message-rejected");
          socket.send(
            JSON.stringify({
              type: "error",
              ...(commandId ? { commandId } : {}),
              error: { code: "invalid_message", message: safeMessage(error) },
            }),
          );
        }
      },
    },
  });

  return {
    server,
    ledger,
    get port() {
      return server.port;
    },
    appendEvent(sessionId: string, connectionEpoch: number, draft: EventDraft) {
      return ledger.appendEvent(sessionId, connectionEpoch, draft, publish);
    },
    publish,
    attachments,
    enqueueOwningClientDelivery(input: OwningClientDeliveryRequest) {
      const recipients = [...clients.entries()].filter(
        ([socket, data]) =>
          data.sessionId === input.voiceSessionId &&
          data.epoch === input.connectionEpoch &&
          data.owner !== undefined &&
          (socket as any).readyState === 1,
      );
      if (recipients.length !== 1)
        throw new Error(
          recipients.length === 0
            ? "Owning client is not connected"
            : "Owning client connection is ambiguous",
        );
      const [socket, data] = recipients[0]!;
      const result = ledger.enqueueClientDelivery({
        ...input,
        recipientId: data.clientId,
        owner: data.owner,
      });
      if (!result.duplicate)
        (socket as any).send(
          JSON.stringify(
            parseClientDeliveryControlServerMessage({
              type: "client.delivery",
              delivery: result.delivery,
            }),
          ),
        );
      return result;
    },
    tryAutomaticLateOutcomeReentry(input: {
      voiceSessionId: string;
      connectionEpoch: number;
      expectedThreadGeneration: number;
      expectedContextEpoch: number;
      candidateId: string;
      delegationId: string;
      taskId: string;
      terminalEventSequence: number;
    }) {
      const recipients = [...clients.entries()].filter(
        ([socket, data]) =>
          data.sessionId === input.voiceSessionId &&
          data.epoch === input.connectionEpoch &&
          data.owner !== undefined &&
          (socket as any).readyState === 1,
      );
      if (recipients.length !== 1) return null;
      const [socket, data] = recipients[0]!;
      const result = ledger.claimLatestLateOutcomeReentry({
        ...input,
        recipientId: data.clientId,
        owner: data.owner,
        requestId: crypto.randomUUID(),
      });
      if (result && !result.duplicate)
        (socket as any).send(
          JSON.stringify(
            parseClientDeliveryControlServerMessage({
              type: "client.delivery",
              delivery: result.delivery,
            }),
          ),
        );
      return result;
    },
    hasGeminiRecipient(sessionId: string, connectionEpoch: number): boolean {
      for (const [socket, data] of clients)
        if (
          data.sessionId === sessionId &&
          data.epoch === connectionEpoch &&
          (socket as any).readyState === 1
        )
          return true;
      return false;
    },
    sendGeminiToolResult(
      sessionId: string,
      connectionEpoch: number,
      message: GeminiControlServerMessage,
    ): boolean {
      const encoded = JSON.stringify(message);
      for (const [socket, data] of clients) {
        if (
          data.sessionId !== sessionId ||
          data.epoch !== connectionEpoch ||
          (socket as any).readyState !== 1
        )
          continue;
        (socket as any).send(encoded);
        return true;
      }
      return false;
    },
    sendVoiceNativeDraft(sessionId: string, connectionEpoch: number, draft: unknown): boolean {
      for (const [socket, data] of clients) {
        if (
          data.sessionId !== sessionId ||
          data.epoch !== connectionEpoch ||
          (socket as any).readyState !== 1
        )
          continue;
        (socket as any).send(JSON.stringify({ type: "voice.draft", draft }));
        return true;
      }
      return false;
    },
    async close() {
      if (closed) return;
      closed = true;
      server.stop(true);
      await attachments.close();
      if (ownsLedger) ledger.close();
      if (temporaryAttachmentRoot) await rm(attachmentRoot, { recursive: true, force: true });
    },
  };
}

/** Alias retained for callers that prefer the server-oriented name. */
export const createControlServer = createControlService;

export type ControlService = ReturnType<typeof createControlService>;
