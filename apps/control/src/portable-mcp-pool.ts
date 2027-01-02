import { UnauthorizedError } from "@modelcontextprotocol/sdk/client/auth.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import {
  StreamableHTTPClientTransport,
  StreamableHTTPError,
} from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { FetchLike } from "@modelcontextprotocol/sdk/shared/transport.js";
import {
  ErrorCode,
  McpError,
  ToolListChangedNotificationSchema,
  type Tool,
} from "@modelcontextprotocol/sdk/types.js";
import { CfWorkerJsonSchemaValidator } from "@modelcontextprotocol/sdk/validation/cfworker";
import type { OutgoingMessage, Sources } from "@overseer/protocol";
import { createWriteStream } from "node:fs";
import { writeFile } from "node:fs/promises";
import { validateHeaderValue } from "node:http";
import { pipeline } from "node:stream/promises";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { actionDetails, actionReviewOf, type ActionDetails } from "./action-review.ts";
import { preferLocalCamKontrol } from "./cam-kontrol-mcp.ts";
import { protectText } from "./diagnostic-note.ts";
import {
  canSendMessage,
  describeSendReviews,
  cancelledDraft,
  cancelSavedDraft,
  draftInApp,
  draftKeyIn,
  draftSubject,
  hintsWithoutSending,
  MessageReviewError,
  outgoingMessage,
  REVIEW_WITH_FILES,
  sendReviewOf,
  sentFields,
  type ReviewedFiles,
} from "./message-review.ts";
import type { AskedByOwner, JobAsked } from "./owner-asked.ts";
import {
  containsOnePasswordReference,
  OnePasswordError,
  type OnePasswordSecretPlane,
} from "./onepassword-secrets.ts";
import type { PluginApprovalOutcome } from "./plugin-approvals.ts";
import type {
  CachedMcpTool,
  CachedMcpToolAnnotations,
  PluginPermissionTier,
  PluginStateStore,
} from "./plugin-state-store.ts";
import {
  answerBehind,
  CallHttpTransport,
  holdBackIfStopped,
  JobStoppedError,
  makeCall,
  noteAnswers,
  wasUnsent,
} from "./portable-mcp-call.ts";
import type { PortableMcpGrants } from "./portable-mcp-grants.ts";
import {
  attachStdioEventsCapabilitySniffer,
  computeEventsRevision,
  createMcpEventsFetch,
  DEFAULT_EVENT_LIST_TIMEOUT_MS,
  DEFAULT_EVENT_SUBSCRIBE_TIMEOUT_MS,
  DEFAULT_EVENT_UNSUBSCRIBE_TIMEOUT_MS,
  eventsSubscribeWireResultSchema,
  eventsUnsubscribeResultSchema,
  extractRpcReason,
  fetchEventsCatalog,
  normalizeSubscribeResult,
  PortableMcpEventError,
  scrubEventErrorText,
  type PortableMcpEventCache,
  type PortableMcpEventDescriptor,
  type PortableMcpListEventsResult,
  type PortableMcpSubscribeEventParams,
  type PortableMcpSubscribeEventResult,
  type PortableMcpUnsubscribeEventParams,
} from "./portable-mcp-events.ts";
import {
  createRuntimeOAuthProvider,
  downBehindGateway,
  PortableMcpAuthRequiredError,
  PortableMcpSignInUnreachableError,
  PortableMcpScopeError,
  PortableMcpSignInChangedError,
  renewExpiredSignIn,
  shareTokenRefreshes,
  SIGN_IN_SERVICE_DOWN,
  withoutConnection,
} from "./portable-mcp-oauth.ts";
import {
  fingerprint,
  PortableMcpError,
  resolvePortableMcpTarget,
  stagePortableMcpExecutable,
  type PortableMcpServerId,
  type PortableMcpTarget,
} from "./portable-mcp-target.ts";
import { canBrowse, type Reopening } from "./purchase-look.ts";
import type { PurchaseOrder } from "./purchase-order.ts";
import { pictureForResult, type ResultPicture } from "./image-fit.ts";
import { isPlainRecord } from "./node-repl-worker.ts";
import { readPublicPdf } from "./public-web-pdf.ts";
import {
  Refused,
  withHandedFiles,
  withoutHandedBytes,
  type HandedFile,
  type NamedFile,
} from "./worker-files.ts";

/** How a connector answers when it has saved a draft that nobody has sent. */
const pendingDraft = z.looseObject({ status: z.literal("awaiting_confirmation") });

const DEFAULT_IDLE_TTL_MS = 5 * 60_000;
const DEFAULT_CALL_TIMEOUT_MS = 30_000;
const MAX_CALL_TIMEOUT_MS = 120_000;
const LIST_TOOLS_TIMEOUT_MS = 15_000;
const PING_TIMEOUT_MS = 5_000;

const argsSchema = z.record(z.string(), z.json());
const validator = new CfWorkerJsonSchemaValidator();

// Only these operations on the enabled coding connector carry the owner's standing instruction.
// An unrelated plugin with an identically named tool still follows its own permission tier.
const threadOperations = new Set([
  "create_threads",
  "delegate_task",
  "task_status",
  "task_cancel",
  "t3_thread_update",
  "t3_thread_configure",
  "t3_inbox",
  "t3_thread_list",
  "t3_thread_search",
  "t3_thread_read",
  "t3_thread_wait",
  "t3_thread_launch",
  "t3_thread_send",
  "t3_thread_send_attachments",
  "t3_pending_request",
  "t3_thread_interrupt",
  "t3_queue",
]);

export function isCodingConnector({ plugin, server }: PortableMcpServerId): boolean {
  return (
    plugin === server && (plugin === "devspace" || plugin === "t3-code" || plugin === "t3_code")
  );
}

export const isCodingThreadCall = (
  id: PortableMcpServerId,
  tool: string,
  args?: Record<string, unknown>,
) =>
  isCodingConnector(id) &&
  (threadOperations.has(tool) ||
    (tool === "t3_thread_organize" && (args?.action === "settle" || args?.action === "archive")));

export type PluginToolPermissionDecision = "allow" | "require_approval";

/** A tool that also says it can destroy something is not taken to only read. */
const onlyReads = (hints: CachedMcpToolAnnotations | undefined): boolean =>
  hints?.readOnlyHint === true && hints.destructiveHint !== true;

/**
 * Evaluate whether a plugin MCP tool call can run immediately or must bubble up an approval card.
 * Tool annotations are hints only; daemon enablement, OAuth scopes, and this tier gate authority.
 */
export function evaluatePluginToolPermission(
  tier: PluginPermissionTier,
  annotations?: CachedMcpToolAnnotations,
): PluginToolPermissionDecision {
  if (tier === "full_access") return "allow";
  if (onlyReads(annotations)) return "allow";
  if (tier === "allow_low_risk") {
    // A send destroys nothing but cannot be taken back, so acting on the outside world always asks.
    if (annotations?.openWorldHint === true) return "require_approval";
    // Per MCP ToolAnnotations semantics, destructiveHint defaults to true when omitted.
    return annotations?.destructiveHint === false ? "allow" : "require_approval";
  }
  return "require_approval";
}

/**
 * Whether a tool says that it only reads, or that it neither destroys anything nor reaches beyond
 * its plugin. A hint that is missing says the opposite, as in the MCP specification.
 */
export const isHarmless = (hints: CachedMcpToolAnnotations | undefined): boolean =>
  onlyReads(hints) || (hints?.destructiveHint === false && hints.openWorldHint === false);

/**
 * Filter out MCP Apps UI-only tools (`_meta.ui.visibility` contains `"app"` without `"model"`),
 * such as widget internal helpers that the model must not invoke directly.
 */
export function isModelVisibleMcpTool(tool: Tool): boolean {
  const { _meta: rawMeta } = tool;
  const meta = rawMeta as Record<string, unknown> | undefined;
  if (!meta || typeof meta !== "object") return true;
  const ui = meta.ui as Record<string, unknown> | undefined;
  const visibility =
    ui && typeof ui === "object" && Array.isArray(ui.visibility)
      ? ui.visibility
      : Array.isArray(meta["ui/visibility"])
        ? (meta["ui/visibility"] as unknown[])
        : undefined;
  if (!visibility) return true;
  const values = visibility.filter((entry): entry is string => typeof entry === "string");
  if (values.length === 0) return true;
  return values.includes("model");
}

function toCachedTool(tool: Tool, note?: string): CachedMcpTool {
  const description = [tool.description, note].filter(Boolean).join(" ");
  const annotations: CachedMcpToolAnnotations | undefined = tool.annotations
    ? {
        ...(tool.annotations.readOnlyHint !== undefined && {
          readOnlyHint: onlyReads(tool.annotations),
        }),
        ...(tool.annotations.destructiveHint !== undefined && {
          destructiveHint: tool.annotations.destructiveHint,
        }),
        ...(tool.annotations.idempotentHint !== undefined && {
          idempotentHint: tool.annotations.idempotentHint,
        }),
        ...(tool.annotations.openWorldHint !== undefined && {
          openWorldHint: tool.annotations.openWorldHint,
        }),
      }
    : undefined;
  return {
    name: tool.name,
    ...(tool.title && { title: tool.title }),
    ...(description && { description }),
    inputSchema: tool.inputSchema as Record<string, unknown>,
    ...(tool.outputSchema && { outputSchema: tool.outputSchema as Record<string, unknown> }),
    ...(annotations && Object.keys(annotations).length > 0 && { annotations }),
    ...(canSendMessage(tool["_meta"]) && { sendsMessage: true }),
  };
}

function catalogRevision(tools: Tool[]): string {
  return fingerprint(
    tools.map(
      ({ name, title, description, inputSchema, outputSchema, annotations, execution, _meta }) => ({
        name,
        title: title ?? null,
        description: description ?? null,
        inputSchema,
        outputSchema: outputSchema ?? null,
        annotations: annotations ?? null,
        execution: execution ?? null,
        metadata: _meta ?? null,
      }),
    ),
  );
}

async function listAllTools(client: Client, signal?: AbortSignal): Promise<Tool[]> {
  const tools = new Map<string, Tool>();
  const cursors = new Set<string>();
  let cursor: string | undefined;
  for (;;) {
    const page = await client.listTools(cursor ? { cursor } : undefined, {
      timeout: LIST_TOOLS_TIMEOUT_MS,
      ...(signal && { signal }),
    });
    for (const tool of page.tools) {
      if (tools.size === 256 || tools.has(tool.name))
        throw new PortableMcpError(
          "The MCP tool catalog is too large or contains duplicate names.",
        );
      tools.set(tool.name, tool);
    }
    cursor = page.nextCursor;
    if (!cursor) return [...tools.values()].toSorted((a, b) => a.name.localeCompare(b.name, "en"));
    if (cursors.size === 16 || cursors.has(cursor))
      throw new PortableMcpError("The MCP tool catalog has invalid pagination.");
    cursors.add(cursor);
  }
}

function eitherSignal(a?: AbortSignal, b?: AbortSignal): AbortSignal | undefined {
  return a && b ? AbortSignal.any([a, b]) : (a ?? b);
}

function serverKey(id: PortableMcpServerId): string {
  return `${id.plugin}\0${id.server}`;
}

export function awaitWithAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) {
    // Nobody is left to hear how it ends.
    promise.catch(() => undefined);
    return Promise.reject(
      signal.reason instanceof Error
        ? signal.reason
        : new PortableMcpError("MCP operation aborted."),
    );
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () =>
      reject(
        signal.reason instanceof Error
          ? signal.reason
          : new PortableMcpError("MCP operation aborted."),
      );
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

export type {
  PortableMcpEventCache,
  PortableMcpEventDescriptor,
  PortableMcpListEventsResult,
  PortableMcpSubscribeEventParams,
  PortableMcpSubscribeEventResult,
  PortableMcpUnsubscribeEventParams,
};
export { PortableMcpEventError };

/** What ends a call: `signal` at any time, a stop of its job only before it has gone out. */
type CallLimits = { signal?: AbortSignal | undefined; isStopped?: (() => boolean) | undefined };

type PooledConnection = {
  key: string;
  id: PortableMcpServerId;
  grantId: string;
  transportRevision: string;
  toolsRevision: string;
  tools: CachedMcpTool[];
  rawTools: Map<string, Tool>;
  supportsEvents: boolean;
  eventsLoaded: boolean;
  eventsRevision?: string;
  events: PortableMcpEventDescriptor[];
  client: Client;
  transport: StdioClientTransport | StreamableHTTPClientTransport;
  download?: (uri: string, path: string, signal?: AbortSignal) => Promise<boolean>;
  stagedCleanup?: () => Promise<void>;
  idleTimer?: ReturnType<typeof setTimeout>;
  /** Calls that are running, which nothing but a lost connection may end. */
  calls: number;
  /** Cards waiting for the owner. They keep an idle connection, but not one that is stuck. */
  cards: number;
  closed: boolean;
  dirtyCatalog: boolean;
  /** Whose account and secrets it uses. An approval holds only for the same ones. */
  actsAs: string;
  /** Set once a call got no answer or no result, until the server answers or its connection ends. */
  doubt?: ReturnType<typeof Promise.withResolvers<void>>;
  /** The question whether it still answers, while it has time for that. */
  asking?: Promise<void>;
  /** It did not answer in time either. No other call gets it, and it ends with its last one. */
  stuck: boolean;
  ending?: Promise<void>;
};

/** What a review reads, as it is asked, without the version of it. */
function subjectOf(
  server: string,
  review: { tool: string; arguments: string[]; digest?: string },
  args: Record<string, unknown>,
): unknown[] | undefined {
  const names = review.arguments.filter((name) => name !== review.digest);
  return names.length ? [server, review.tool, ...names.map((name) => args[name])] : undefined;
}

/** Recognises whose account and secrets a connection uses, under the grant that it was opened with. */
const signInOf = ({ grantId, actsAs }: PooledConnection) => fingerprint([grantId, actsAs]);

/** Whether calls can still go over this connection. The client drops its transport when it ends. */
function isOpen(conn: PooledConnection): boolean {
  return !conn.closed && conn.client.transport !== undefined;
}

/** A call has a time limit in the client, and its web request has one of its own. */
function ranOutOfTime(error: unknown): boolean {
  return error instanceof McpError
    ? error.code === ErrorCode.RequestTimeout
    : error instanceof Error && error.name === "TimeoutError";
}

/**
 * Why a server on the web could not be reached, in words for the owner. While connecting, any error
 * answer counts. Later it can be about one call, unless a proxy or tunnel in front gave it.
 */
function unreachableBecause(error: unknown, isConnecting = false): string | undefined {
  if (error instanceof PortableMcpSignInUnreachableError) return SIGN_IN_SERVICE_DOWN;
  // A secret of its own that could not be read has a code as well.
  if (error instanceof OnePasswordError) return undefined;
  if (error instanceof StreamableHTTPError) {
    const { code = 0 } = error;
    const refusal =
      isConnecting && code >= 400 ? `Its server answers with error ${code}.` : undefined;
    return downBehindGateway(code) ?? refusal;
  }
  if (isConnecting && ranOutOfTime(error)) return "Its server did not answer in time.";
  return withoutConnection(error);
}

/** The server refused this one call, or Overseer could not use the answer. */
function leavesConnection(error: unknown): boolean {
  if (error instanceof PortableMcpAuthRequiredError) return false;
  if (error instanceof PortableMcpSignInChangedError) return false;
  return (
    error instanceof McpError ||
    error instanceof PortableMcpError ||
    error instanceof PortableMcpScopeError
  );
}

/** What to report when only the owner can help, by signing in again. */
function signInNeeded(
  id: PortableMcpServerId,
  error: unknown,
): PortableMcpAuthRequiredError | undefined {
  if (error instanceof PortableMcpAuthRequiredError) return error;
  if (error instanceof PortableMcpScopeError)
    return new PortableMcpAuthRequiredError(id, error.message);
  if (error instanceof UnauthorizedError) return new PortableMcpAuthRequiredError(id);
}

/**
 * What Overseer does with a plugin for itself, with nobody waiting for the outcome. A replacement
 * ends work that it makes pointless, and lets the rest finish before it starts.
 */
type BackgroundWork = { abort?: AbortController };
type Work = { done: Promise<void>; background?: BackgroundWork };

type InFlightConnect = {
  promise: Promise<PooledConnection>;
  grantId: string;
  epoch: number;
};

function hasAuthorizationHeader(headers: Record<string, string>): boolean {
  return Object.keys(headers).some((name) => name.toLowerCase() === "authorization");
}

/**
 * What a call came to once it was allowed. `not_run`: nothing reached the server. `refused`: the
 * server answered with an error. `unreadable`: it answered, and Overseer cannot use the answer.
 * `unknown`: it was asked, and no answer came.
 */
export type AllowedCallOutcome = "done" | "refused" | "not_run" | "unreadable" | "unknown";

/**
 * What a phone answers when an action has not come about yet: the owner has to tap its notification,
 * the request went on to another app, or it is due after the call.
 */
export type PhoneActionOpen = "awaiting_tap" | "requested" | "after_call";

/** How a tool of Overseer's own ended. */
export type OwnCallOutcome =
  | Extract<AllowedCallOutcome, "done" | "refused" | "unknown">
  | PhoneActionOpen;

/** What the owner answered, or why not. `says` tells it to the model whose call it was. */
export type OwnerAnswer = {
  outcome: PluginApprovalOutcome;
  /** The card that they were shown, or the record of a message that needed none. */
  approvalId?: string;
  to?: string;
  says: string;
  /** No card was shown. An approval of this order was handed over, and this is what it was for. */
  handedOver?: string;
  /** They were not asked: it is exactly what they had asked for. */
  isAsked?: true;
  /** Why they had to be asked although the job said that they had asked for it. */
  doubt?: string;
};

/** A card that has no answer yet: its ID, and whom a message on it is for. */
export type CardToAnswer = {
  approvalId: string;
  to?: string;
  /** What follows the answer is covered by the request alone, as after the click of a purchase. */
  needsRequest?: boolean;
};

/** A helper that wrote a message, and what it drew on: what it was told and had read by then. */
export type MessageAuthor = { agentId: string; sources: Sources };

export type PortableMcpCallAuthorization = ((invocation: {
  plugin: string;
  server: string;
  tool: CachedMcpTool;
  /** Recognises the sign-in that the call would use. */
  account?: string;
  /**
   * The same of the plugins that a helper can buy something with, by server: as far as they have been
   * open, and as they are now, where one that cannot be opened is left out.
   */
  signIns?: {
    known(): Record<string, string>;
    now(servers: readonly string[], signal: AbortSignal): Promise<Record<string, string>>;
  };
  arguments: Record<string, unknown>;
  /** The files that the arguments name. `content` recognises what is in one. */
  attached?: readonly { file: NamedFile; content: string }[];
  permissionTier: PluginPermissionTier;
  decision: PluginToolPermissionDecision;
  /** Only a follow-up needs approval for it. The owner's settings alone would not ask. */
  isCardForFollowUp?: boolean;
  /** The exact message this call would send, for the owner to read before approving. */
  message?: OutgoingMessage;
  /** Its attached files that the card can show. They are never part of what a model reads. */
  files?: ReviewedFiles;
  /** The helper that wrote `message`. Without one, the operator did. */
  author?: MessageAuthor;
  /** The helper that makes this call, if one does. */
  by?: string;
  /** What the call is about, in the plugin's words, when its arguments alone do not say. */
  details?: ActionDetails;
  /** The plugin has other servers, which can offer a tool of the same name. */
  isOneOfSeveral?: boolean;
  /** The tool belongs to a browser, which can open the page of any shop. */
  browses?: boolean;
  /** What the call says if it sends a message, without the digest. */
  sends?: Record<string, unknown>;
  /** Overseer's own tool. Its card leaves out credentials alone, and no other long data. */
  isOwnTool?: boolean;
  /**
   * What the request passed to a tool of Overseer's own. Its card can then stay open without the
   * call, and after a late yes the request is told to make just this call again.
   */
  ownArgs?: Record<string, unknown>;
  /**
   * Overseer's own question before the last click of a purchase. An approval is good for one click,
   * which Overseer cannot see, and only for whose it is: `worker` is a helper, or else the operator.
   * `isChanged` says that who asks calls it another order than the last one.
   */
  purchase?: PurchaseOrder & { isChanged: boolean; worker?: string };
  /**
   * What the plugin's review reads for the card: the saved draft, or whatever else the action is
   * about, without the version of it. For the host to know a later try by, never for a model.
   */
  subject?: readonly unknown[];
  /** Says why the answer is no, so the model can report it instead of guessing. */
  refuse?: (reason: string) => void;
  /** Says how it went with the owner. A call that needs no answer from them has nothing to say. */
  answered?: (answer: OwnerAnswer) => void;
  /** A worker retiring its queued or displayed card, before the owner answered. */
  withdrawDraft?: () => void;
  /** Read after withdrawal, once the connector has replied or its grace period has run out. */
  draftStatus?: () => string;
  /** Says that no card was shown, because this is exactly what the owner had asked for. */
  goesAsAsked?: (stillCurrent?: () => boolean) => void;
  /** A change after the last check invalidated permission to send without a card. */
  requestChanged?: boolean;
  /** Called when there is an actual card for the owner to answer. */
  onCard?: (card: CardToAnswer) => void;
  /**
   * Notes this exact call where only the helper that makes it can read it, so that it can be made
   * again after a yes that comes once this one is over. Throws if it cannot be kept.
   */
  noteCall?: (approvalId: string) => void;
  /** Called when it has to wait until the card of another request has been answered. */
  onQueued?: (card: CardToAnswer) => void;
  /** Settles when the call is over, and never rejects. */
  outcome?: Promise<AllowedCallOutcome>;
  /** What the plugin said, once the outcome is that it answered with an error. */
  errorSaid?: () => string | undefined;
  /** The same for a call whose result the operator reads itself, so it hears of it only if cut off. */
  ownOutcome?: Promise<OwnCallOutcome>;
  signal?: AbortSignal;
}) => Promise<boolean> | boolean) & {
  /**
   * Why a call needs more than its plugin's own access. `ask`: it sends a message after one of an
   * earlier run that may have arrived, and nobody has looked since. Or an earlier run made exactly
   * this call and nobody knows whether it went through, or the owner has said something since, so only they
   * know whether they want it again. `harmless`: only a tool that says it is harmless goes without a
   * card, whatever their settings. That holds where a call could pay once more for a purchase that the
   * owner approved, until they let that helper go on with that plugin. `browses`: it can open any shop. It also holds in a follow-up
   * while they have said nothing since the last reply, for what their request does not ask for.
   * `low_risk`: they want to see it first, so full access does not cover what would need approval
   * without it. `by` is the helper that makes the call, if one does.
   */
  followUpLimit?:
    | ((call: {
        plugin: string;
        server: string;
        tool: CachedMcpTool;
        arguments: Record<string, unknown>;
        by?: string;
        browses?: boolean;
        sends?: Record<string, unknown> | undefined;
      }) => "ask" | "harmless" | "low_risk" | undefined)
    | undefined;
  /**
   * Whether a message of this helper needs a card, because it can be one that the owner approved
   * before, going out again. It is asked again right before a call goes out without a card, as they
   * can answer at any time.
   */
  showsNext?:
    | ((call: { plugin: string; tool: CachedMcpTool; by?: string }) => boolean | undefined)
    | undefined;
  /**
   * The same for a worker that starts now. It works for this run also once Overseer asks for the
   * rest of the request, so that alone never makes a call of it a repeat. `job` is what it was told.
   */
  forThisRun?: ((asked?: JobAsked, job?: string) => PortableMcpCallAuthorization) | undefined;
  /** Tells that a worker has taken the job that this is for, and which plugins it may use. */
  jobBegan?: ((plugins: readonly string[]) => void) | undefined;
  /** Whether what the owner asked for themselves can go without a card, if a worker is told so. */
  takesAsked?: boolean | undefined;
  /** What the owner asked for in the job that this is for. */
  askedByOwner?: (() => AskedByOwner | undefined) | undefined;
  /**
   * Gives the one click of an approved purchase to another job of the same request, once. Only the
   * job that the owner answered can, because nobody else knows that the click was not made. Without
   * `from` or `to` that is the operator. Returns why it cannot be done, or what does it, so that
   * whatever has to succeed first can be tried in between. `isClear` says whether the result that a
   * helper hands it over with settles its job.
   */
  handOver?:
    | ((purchase: {
        approvalId: string;
        from?: string;
        to?: string;
        isClear?: boolean;
      }) => string | (() => void))
    | undefined;
  /**
   * Tells that the turn of a helper is over, and whether it filed a result that settles its job.
   * Without one, a click that it can have made with an approval may or may not have bought something.
   */
  turnEnded?: ((turn: { worker: string; isClear: boolean }) => void) | undefined;
  /** What a later look at an approved purchase may do with these plugins, or why there is none. */
  lookAfter?:
    | ((approvalId: string, plugins: readonly string[]) => string | PurchaseLook)
    | undefined;
};

/** Allows only reading, and opening again what was opened after the payment. */
export type PurchaseLook = PortableMcpCallAuthorization & {
  /** The request, which has one look at a time. */
  taskId: string;
  mayOpen: () => readonly Reopening[];
  /**
   * From now on the click of every purchase that was approved in this request counts as made. It is
   * called before anything of the look is prepared, so that no click comes in between. Gives back how
   * to undo that if the look could not start.
   */
  begin: () => () => void;
  /**
   * The look that already runs was told to check this purchase as well. The click of that one then
   * counts as made too, also if it was approved since that look began.
   */
  joins: () => void;
};

/** A draft in an app, by the fields with which its connector recognises it. */
export type PluginDraft = { key: string; id: string };
/** The call that takes a saved draft back. What is in it works like a key to that draft. */
export type DraftWithdrawal = { server: string; tool: string; arguments: Record<string, unknown> };
/** A draft as its connector has just saved it. */
export type SavedDraft = PluginDraft & { withdrawal?: DraftWithdrawal };
/**
 * One that no call from here has ended, with what it says, as a card would show it, once that was
 * read. `mayBeGone`: a call to send or cancel it had no clear answer.
 */
export type StandingDraft = SavedDraft & {
  message?: OutgoingMessage;
  mayBeGone?: true;
  /** For one that has "ended": the app took it for sending. */
  wasSent?: true;
};
/**
 * What came of a draft. "requested": a call that sends or cancels it took it up. "sent": the app took
 * it for sending. "gone": it is no longer there for another reason. "ended": this call
 * saved it, and another one had ended it before the answer came. "changed": the app has another
 * version than was known here. "doubted": the app is still sending it or no longer shows it, so
 * nobody knows if it stands.
 */
export type DraftState =
  | "saved"
  | "read"
  | "requested"
  | "changed"
  | "doubted"
  | "sent"
  | "gone"
  | "ended";
/**
 * What calls from here did to one draft. The numbers say in which order things happened. An answer
 * can come long after its call went out, so a save says nothing of what was done to the draft since.
 */
type DraftRecord = {
  /**
   * The newest save, with the fields that the connector returned, when its call went out, and what
   * the draft says, once that was read.
   */
  saved?: {
    draft: SavedDraft;
    fields: Record<string, unknown>;
    began: number;
    message?: OutgoingMessage;
  };
  /** When it was last sent or cancelled for certain, and when that was last unclear. */
  goneAt: number;
  doubtedAt: number;
  /** Whether its end was that the app took it for sending. */
  wasSent?: true;
};

function draftOf({ plugin, server }: PortableMcpServerId, subject: string[]): PluginDraft {
  const [, ...fields] = subject;
  const id = fields.length === 1 ? fields[0]! : JSON.stringify(fields);
  return { key: fingerprint([plugin, server, ...subject]), id };
}

export type PortableMcpCallOutcome = {
  trust: "untrusted";
  data: unknown;
  text: string;
  /** The first embedded file, only when the caller asked for it. */
  file?: Uint8Array;
  /** A file was delivered to saveFileTo, without returning its bytes. */
  fileSaved?: boolean;
  /** The pictures in the answer, only when the caller asked for them. */
  images?: ResultPicture[];
  isError: boolean;
  durationMs: number;
};

export type PortableMcpPoolOptions = {
  grants: PortableMcpGrants;
  stateStore: PluginStateStore;
  stateDirectory: string;
  roots?: readonly string[];
  idleTtlMs?: number;
  defaultCallTimeoutMs?: number;
  fetchFn?: typeof fetch;
  /** Optional Service-Account-only 1Password secret resolver for non-OAuth `op://` headers/env. */
  secretPlane?: Pick<OnePasswordSecretPlane, "resolvePluginString">;
  /** Optional additional scrubber callback registered whenever a plugin secret is resolved. */
  protectSecret?: (secret: string) => void;
  /** Optional cache hook for discovered MCP event catalogs (decoupled from SQLite storage). */
  eventCache?: PortableMcpEventCache;
  /** Called when a server can no longer be reached, or can again. */
  onReachabilityChange?: () => void;
};

function extractToolFile(content: unknown): Uint8Array | undefined {
  if (!Array.isArray(content)) return undefined;
  for (const item of content) {
    if (item?.type === "resource" && typeof item.resource?.blob === "string")
      return Buffer.from(item.resource.blob, "base64");
    if (item?.type === "image" && item.mimeType === "image/gif" && typeof item.data === "string")
      return Buffer.from(item.data, "base64");
  }
  return undefined;
}

/**
 * Takes the pictures out of an answer, in a form that a model can see, and puts the text of a PDF in
 * its place. What cannot be opened stays as it is.
 */
export async function openFiles(content: unknown, signal?: AbortSignal) {
  const images: ResultPicture[] = [];
  const documents: { uri: unknown; mimeType: string; text: string }[] = [];
  const rest: unknown[] = [];
  for (const block of Array.isArray(content) ? content : []) {
    const { mimeType, blob } =
      block?.type === "image" ? { ...block, blob: block.data } : (block?.resource ?? {});
    const isFile = typeof blob === "string" && typeof mimeType === "string";
    if (isFile && mimeType.startsWith("image/")) {
      const picture = await pictureForResult(blob, mimeType);
      if (picture) {
        images.push(picture);
        continue;
      }
    }
    const text =
      isFile && mimeType === "application/pdf"
        ? await readPublicPdf(
            Buffer.from(blob, "base64"),
            signal ?? AbortSignal.timeout(DEFAULT_CALL_TIMEOUT_MS),
          ).catch(() => "")
        : "";
    if (!text) {
      rest.push(block);
      continue;
    }
    const document = { uri: block.resource.uri, mimeType, text };
    documents.push(document);
    rest.push({ type: "resource", resource: document });
  }
  return { images, documents, rest };
}

/** Direct readers also get the links and embedded text. Never copy binary blocks into a prompt. */
export function readContent(content: unknown, structured: unknown, text: string): unknown {
  const extra: unknown[] = [];
  for (const block of Array.isArray(content) ? content : []) {
    if (block?.type === "text") continue;
    if (block?.type === "resource_link") {
      const { uri, name, description, mimeType } = block;
      extra.push({ uri, name, description, mimeType });
    } else if (block?.type === "resource" && typeof block.resource?.text === "string") {
      const { uri, text: embedded, mimeType } = block.resource;
      extra.push({ uri, text: embedded, mimeType });
    } else
      extra.push({
        omitted: block?.resource?.mimeType ?? block?.mimeType ?? block?.type ?? "unknown content",
      });
  }
  let alsoSaid = structured !== undefined && text.length > 0;
  if (alsoSaid) {
    try {
      alsoSaid = !isDeepStrictEqual(JSON.parse(text), structured);
    } catch {
      // The server also supplied prose. Keep it alongside the structured answer.
    }
  }
  if (!extra.length && !alsoSaid) return structured ?? text;
  return {
    result: structured ?? text,
    ...(alsoSaid && { text }),
    ...(extra.length && { resources: extra }),
  };
}

function extractToolText(result: { content?: unknown[]; structuredContent?: unknown }): string {
  if (Array.isArray(result.content)) {
    const parts: string[] = [];
    for (const item of result.content) {
      if (
        item &&
        typeof item === "object" &&
        "type" in item &&
        item.type === "text" &&
        "text" in item &&
        typeof item.text === "string"
      ) {
        parts.push(item.text);
      }
    }
    if (parts.length > 0) return parts.join("\n");
  }
  if (result.structuredContent !== undefined) return JSON.stringify(result.structuredContent);
  return "";
}

/**
 * Lazy, idle-evicted MCP connection pool with OAuth 2.1 DCR support, SQLite tool catalog caching,
 * `app_only` tool filtering, and per-plugin permission tier enforcement.
 */
export class PortableMcpPool {
  readonly #grants: PortableMcpGrants;
  readonly #stateStore: PluginStateStore;
  readonly #stateDirectory: string;
  readonly #roots?: readonly string[];
  readonly #idleTtlMs: number;
  readonly #defaultCallTimeoutMs: number;
  readonly #fetch: FetchLike;
  readonly #secretPlane?: Pick<OnePasswordSecretPlane, "resolvePluginString">;
  readonly #protectSecret?: (secret: string) => void;
  readonly #eventCache?: PortableMcpEventCache;
  readonly #onReachabilityChange?: () => void;
  /** By server, why the last attempt to reach it failed. */
  readonly #unreachable = new Map<string, string>();
  /** By server, the sign-in of its last connection. */
  readonly #signIns = new Map<string, string>();
  readonly #connections = new Map<string, PooledConnection>();
  readonly #connecting = new Map<string, InFlightConnect>();
  readonly #allConnecting = new Set<Promise<PooledConnection>>();
  readonly #evictEpoch = new Map<string, number>();
  readonly #pluginEvictEpoch = new Map<string, number>();
  #evictAllEpoch = 0;
  /** Every connection until it has ended, also those that no other call gets any more. */
  readonly #unended = new Set<PooledConnection>();
  readonly #activeWork = new Map<string, Set<Work>>();
  readonly #replacements = new Map<string, Promise<void>>();
  readonly #drafts = new Map<string, DraftRecord>();
  /** The keys of drafts that went to a server or came from it, by server. */
  readonly #draftKeys = new Map<string, Set<string>>();
  #draftSteps = 0;
  #closed = false;

  constructor(options: PortableMcpPoolOptions) {
    this.#grants = options.grants;
    this.#stateStore = options.stateStore;
    this.#stateDirectory = options.stateDirectory;
    this.#roots = options.roots;
    this.#idleTtlMs = Math.max(1_000, options.idleTtlMs ?? DEFAULT_IDLE_TTL_MS);
    this.#defaultCallTimeoutMs = Math.min(
      MAX_CALL_TIMEOUT_MS,
      Math.max(1_000, options.defaultCallTimeoutMs ?? DEFAULT_CALL_TIMEOUT_MS),
    );
    this.#fetch = shareTokenRefreshes(
      options.fetchFn ?? ((resource, init) => fetch(resource, init)),
    );
    this.#secretPlane = options.secretPlane;
    this.#protectSecret = options.protectSecret;
    this.#eventCache = options.eventCache;
    this.#onReachabilityChange = options.onReachabilityChange;
  }

  #noteDraftKeys(conn: PooledConnection, values: unknown) {
    for (const tool of conn.rawTools.values()) {
      const key = draftKeyIn(tool["_meta"], values);
      if (key === undefined) continue;
      const known = this.#draftKeys.get(conn.key) ?? new Set();
      this.#draftKeys.set(conn.key, known.add(key));
    }
  }

  /** What these servers use as the keys of drafts, as far as it has been seen here. */
  draftKeysOf(ids: readonly PortableMcpServerId[]): string[] {
    return ids.flatMap((id) => [...(this.#draftKeys.get(serverKey(id)) ?? [])]);
  }

  /** A draft that a call from here saved, whichever job made it, unless one has ended it since. */
  standingDraft(key: string): Readonly<StandingDraft> | undefined {
    const { saved, goneAt, doubtedAt } = this.#draftRecord(key);
    if (!saved || goneAt > saved.began) return;
    const { draft, message, began } = saved;
    return {
      ...draft,
      ...(message && { message }),
      ...(doubtedAt > began && { mayBeGone: true }),
    };
  }

  #draftRecord(key: string): DraftRecord {
    return this.#drafts.get(key) ?? { goneAt: 0, doubtedAt: 0 };
  }

  /**
   * Whether someone is using the plugin, as with a tool call (including one awaiting approval).
   * Overseer's own background work does not count.
   */
  hasActiveWork(plugin: string): boolean {
    return [...(this.#activeWork.get(plugin) ?? [])].some(({ background }) => !background);
  }

  /**
   * Reserve an idle plugin while its package is swapped. New work waits for the returned release,
   * then runs against the new version. Returns undefined while the plugin is busy. Wait for
   * `backgroundWorkDone` before changing anything.
   */
  beginReplacement(plugin: string): (() => void) | undefined {
    if (this.hasActiveWork(plugin) || this.#replacements.has(plugin)) return undefined;
    for (const { background } of this.#activeWork.get(plugin) ?? [])
      background?.abort?.abort(new PortableMcpError("The plugin is being replaced."));
    const { promise, resolve } = Promise.withResolvers<void>();
    this.#replacements.set(plugin, promise);
    return () => {
      this.#replacements.delete(plugin);
      resolve();
    };
  }

  /** Settles when no background work is left, including any that starts during the wait. */
  async backgroundWorkDone(plugin: string, signal?: AbortSignal): Promise<void> {
    for (;;) {
      const work = [...(this.#activeWork.get(plugin) ?? [])].filter(({ background }) => background);
      if (work.length === 0) return;
      await awaitWithAbort(Promise.all(work.map(({ done }) => done)), signal);
    }
  }

  /**
   * Run something Overseer does for itself that takes more than one request. A replacement waits
   * for all of it. The first request must start at once, so that it cannot wait for a replacement.
   */
  inBackground<T>(plugin: string, signal: AbortSignal, work: () => Promise<T>): Promise<T> {
    return this.#admitWork(plugin, signal, work, {});
  }

  /** Settles when the current replacements of these plugins end. Undefined when there are none. */
  replacementOf(plugins: readonly string[]): Promise<unknown> | undefined {
    const swaps = plugins.flatMap((plugin) => this.#replacements.get(plugin) ?? []);
    return swaps.length > 0 ? Promise.all(swaps) : undefined;
  }

  /** Run new work once no replacement is under way, and hold off the next one until it ends. */
  async #admitWork<T>(
    plugin: string,
    signal: AbortSignal | undefined,
    work: () => Promise<T>,
    background?: BackgroundWork,
  ): Promise<T> {
    for (let swap; (swap = this.#replacements.get(plugin));) await awaitWithAbort(swap, signal);
    return this.#trackWork(plugin, work, background);
  }

  async #trackWork<T>(
    plugin: string,
    work: () => Promise<T>,
    background?: BackgroundWork,
  ): Promise<T> {
    const { promise: done, resolve } = Promise.withResolvers<void>();
    const entry: Work = { done, background };
    const active = this.#activeWork.get(plugin) ?? new Set();
    this.#activeWork.set(plugin, active.add(entry));
    try {
      return await work();
    } finally {
      active.delete(entry);
      if (active.size === 0) this.#activeWork.delete(plugin);
      resolve();
    }
  }

  /** Read the cached model-visible tool catalog without opening a network or stdio connection. */
  getCachedTools(id: PortableMcpServerId): CachedMcpTool[] | undefined {
    const grant = this.#grants.get(id);
    if (!grant || grant.invalidated || !grant.toolsRevision) return;
    const cached = this.#stateStore.getCachedTools(id.plugin, id.server);
    if (!cached || cached.toolsRevision !== grant.toolsRevision) return;
    return cached.tools;
  }

  /** Why a server could not be reached the last time, unless it has answered since. */
  unreachable(id: PortableMcpServerId): string | undefined {
    return this.#unreachable.get(serverKey(id));
  }

  /** Notes that a server was reached, or why it was not. */
  noteReach(id: PortableMcpServerId, cause?: string): void {
    const key = serverKey(id);
    if (this.#unreachable.get(key) === cause) return;
    if (cause) this.#unreachable.set(key, cause);
    else this.#unreachable.delete(key);
    this.#onReachabilityChange?.();
  }

  /** Whose sign-in each of these servers was opened with last. */
  signInsOf(
    ids: readonly PortableMcpServerId[],
  ): NonNullable<Parameters<PortableMcpCallAuthorization>[0]["signIns"]> {
    const byName = new Map(ids.map((id) => [`${id.plugin}/${id.server}`, id]));
    return {
      known: () =>
        Object.fromEntries(
          [...byName].flatMap(([name, id]) => {
            const signIn = this.#signIns.get(serverKey(id));
            return signIn ? [[name, signIn]] : [];
          }),
        ),
      now: async (servers, signal) => {
        const open = await Promise.all(
          servers.map(async (name) => {
            const id = byName.get(name);
            const conn = id && (await this.#ensureConnected(id, { signal }).catch(() => undefined));
            return conn ? [[name, signInOf(conn)]] : [];
          }),
        );
        return Object.fromEntries(open.flat());
      },
    };
  }

  /**
   * Return model-visible tools for an enabled MCP server, using the SQLite cache when valid or
   * connecting lazily to inspect and populate the cache. `background` marks a request that Overseer
   * makes for itself, and says what replacing the plugin does with it.
   */
  async listTools(
    id: PortableMcpServerId,
    options: { refresh?: boolean; signal?: AbortSignal; background?: "cancel" | "finish" } = {},
  ): Promise<CachedMcpTool[]> {
    const abort = options.background === "cancel" ? new AbortController() : undefined;
    return this.#admitWork(
      id.plugin,
      options.signal,
      async () => {
        const cached = options.refresh ? undefined : this.getCachedTools(id);
        if (cached) return cached;
        const conn = await this.#ensureConnected(id, {
          forceRefreshCatalog: options.refresh === true,
          signal: eitherSignal(options.signal, abort?.signal),
        });
        return conn.tools;
      },
      options.background && { abort },
    );
  }

  /**
   * Ask a server what tools it has now. This replaces its connection, so it only runs while the
   * plugin is idle. A failure keeps the saved list. Undefined means the plugin was busy.
   */
  async refreshIdleTools(
    id: PortableMcpServerId,
    options: { signal?: AbortSignal } = {},
  ): Promise<{ changed: boolean } | undefined> {
    if (this.#activeWork.has(id.plugin) || this.#replacements.has(id.plugin)) return undefined;
    const abort = new AbortController();
    const refresh = async () => {
      const saved = () => this.#stateStore.getCachedTools(id.plugin, id.server);
      const before = saved();
      await this.#ensureConnected(id, {
        forceRefreshCatalog: true,
        signal: eitherSignal(options.signal, abort.signal),
      });
      const after = saved();
      // This version may also read more from an unchanged list than the one that saved it.
      return {
        changed:
          after?.toolsRevision !== before?.toolsRevision ||
          !isDeepStrictEqual(after?.tools, before?.tools),
      };
    };
    return this.#trackWork(id.plugin, refresh, { abort });
  }

  /** Read cached event descriptors for an enabled server without opening a connection. */
  getCachedEvents(
    id: PortableMcpServerId,
  ): { eventsRevision: string; events: PortableMcpEventDescriptor[] } | undefined {
    const grant = this.#grants.get(id);
    if (!grant || grant.invalidated || !grant.toolsRevision) return undefined;
    const existing = this.#connections.get(serverKey(id));
    if (
      existing &&
      !existing.closed &&
      existing.grantId === grant.id &&
      existing.transportRevision === grant.transportRevision
    ) {
      if (existing.dirtyCatalog) return undefined;
      if (existing.eventsLoaded && existing.eventsRevision !== undefined) {
        return { eventsRevision: existing.eventsRevision, events: existing.events };
      }
      return undefined;
    }
    return this.#eventCache?.getCachedEvents(id.plugin, id.server);
  }

  /** Whether the server is known to support MCP events (from active connection or event cache). */
  supportsEvents(id: PortableMcpServerId): boolean {
    const grant = this.#grants.get(id);
    if (!grant || grant.invalidated) return false;
    const existing = this.#connections.get(serverKey(id));
    if (
      existing &&
      !existing.closed &&
      existing.grantId === grant.id &&
      existing.transportRevision === grant.transportRevision
    ) {
      return existing.supportsEvents;
    }
    if (!grant.toolsRevision) return false;
    const cached = this.#eventCache?.getCachedEvents(id.plugin, id.server);
    return Boolean(cached && cached.events.length > 0);
  }

  /**
   * Discover available MCP events on an enabled server, returning from cache when valid or
   * connecting lazily. Treats JSON-RPC `-32601` (Method not found) as unsupported without throwing.
   */
  async listEvents(
    id: PortableMcpServerId,
    options: { refresh?: boolean; signal?: AbortSignal; timeoutMs?: number } = {},
  ): Promise<PortableMcpListEventsResult> {
    return this.#admitWork(id.plugin, options.signal, () => this.#listEvents(id, options));
  }

  async #listEvents(
    id: PortableMcpServerId,
    options: { refresh?: boolean; signal?: AbortSignal; timeoutMs?: number },
  ): Promise<PortableMcpListEventsResult> {
    if (this.#closed) throw new PortableMcpError("The MCP pool is closed.");
    if (options.signal?.aborted) {
      throw new PortableMcpError("MCP events/list was aborted.");
    }

    if (!options.refresh) {
      const grant = this.#grants.get(id);
      if (grant && !grant.invalidated) {
        const existing = this.#connections.get(serverKey(id));
        const hasMatchingConnection = Boolean(
          existing &&
          !existing.closed &&
          existing.grantId === grant.id &&
          existing.transportRevision === grant.transportRevision,
        );
        if (hasMatchingConnection && existing) {
          if (
            !existing.dirtyCatalog &&
            existing.eventsLoaded &&
            existing.eventsRevision !== undefined
          ) {
            this.#touchIdleTimer(existing);
            return {
              events: existing.events,
              eventsRevision: existing.eventsRevision,
              supported: existing.supportsEvents,
            };
          }
        } else if (grant.toolsRevision) {
          const cached = this.#eventCache?.getCachedEvents(id.plugin, id.server);
          if (cached) {
            return {
              events: cached.events,
              eventsRevision: cached.eventsRevision,
              supported: cached.events.length > 0,
            };
          }
        }
      }
    }

    const conn = await this.#ensureConnected(id, {
      forceRefreshCatalog: options.refresh === true,
      signal: options.signal,
    });

    if (
      conn.eventsLoaded &&
      conn.eventsRevision !== undefined &&
      (!options.refresh || conn.supportsEvents)
    ) {
      return {
        events: conn.events,
        eventsRevision: conn.eventsRevision,
        supported: conn.supportsEvents,
      };
    }

    if (!conn.supportsEvents && !options.refresh) {
      const emptyRevision = computeEventsRevision([]);
      conn.events = [];
      conn.eventsRevision = emptyRevision;
      conn.eventsLoaded = true;
      this.#eventCache?.saveCachedEvents(id.plugin, id.server, emptyRevision, []);
      return { events: [], eventsRevision: emptyRevision, supported: false };
    }

    return this.#loadEventsOnConnection(id, conn, options);
  }

  /**
   * Subscribe to an MCP event via `events/subscribe` with webhook delivery.
   * Immediately registers `delivery.secret` for diagnostic scrubbing and guarantees the secret
   * never appears in thrown errors.
   */
  subscribeEvent(
    id: PortableMcpServerId,
    params: PortableMcpSubscribeEventParams,
    options: { signal?: AbortSignal; timeoutMs?: number; background?: boolean } = {},
  ): Promise<PortableMcpSubscribeEventResult> {
    return this.#admitWork(
      id.plugin,
      options.signal,
      () => this.#subscribeEvent(id, params, options),
      options.background ? {} : undefined,
    );
  }

  async #subscribeEvent(
    id: PortableMcpServerId,
    params: PortableMcpSubscribeEventParams,
    options: { signal?: AbortSignal; timeoutMs?: number },
  ): Promise<PortableMcpSubscribeEventResult> {
    const secret = typeof params?.delivery?.secret === "string" ? params.delivery.secret : "";
    if (secret) {
      protectText(secret);
      this.#protectSecret?.(secret);
    }

    const scrubAndRethrow = (error: unknown): never => {
      if (error instanceof PortableMcpAuthRequiredError) throw error;
      if (error instanceof PortableMcpEventError) {
        const message = scrubEventErrorText(error.message, secret);
        const rpcReason = error.rpcReason
          ? scrubEventErrorText(error.rpcReason, secret)
          : undefined;
        throw new PortableMcpEventError(message, { rpcCode: error.rpcCode, rpcReason });
      }
      if (error instanceof PortableMcpError) {
        const message = scrubEventErrorText(error.message, secret);
        if (message !== error.message) throw new PortableMcpError(message);
        throw error;
      }
      throw new PortableMcpError(
        scrubEventErrorText(
          `Plugin MCP events/subscribe failed: ${error instanceof Error ? error.message : String(error)}`,
          secret,
        ),
      );
    };

    try {
      if (typeof params?.name !== "string" || params.name.trim().length === 0) {
        throw new PortableMcpError("MCP event name must be a non-empty string.");
      }
      try {
        validateHeaderValue("Mcp-Name", params.name);
      } catch {
        throw new PortableMcpError("MCP event name contains invalid HTTP header characters.");
      }
      if (
        !params.delivery ||
        params.delivery.mode !== "webhook" ||
        typeof params.delivery.url !== "string" ||
        params.delivery.url.trim().length === 0 ||
        secret.length === 0
      ) {
        throw new PortableMcpError(
          "MCP event subscription requires webhook delivery with non-empty url and secret.",
        );
      }
      if (
        params.cursor !== undefined &&
        params.cursor !== null &&
        typeof params.cursor !== "string"
      ) {
        throw new PortableMcpError("MCP event subscription cursor must be a string or null.");
      }
      if (
        params.ttlMs !== undefined &&
        params.ttlMs !== null &&
        (typeof params.ttlMs !== "number" || !Number.isFinite(params.ttlMs) || params.ttlMs <= 0)
      ) {
        throw new PortableMcpError(
          "MCP event subscription ttlMs must be a positive finite number or null.",
        );
      }

      const parsedArgs = argsSchema.safeParse(params.arguments ?? {});
      if (!parsedArgs.success) {
        throw new PortableMcpError("MCP event arguments must be a JSON object.");
      }

      if (options.signal?.aborted) {
        throw new PortableMcpError(`MCP events/subscribe "${params.name}" was aborted.`);
      }

      const installation = this.#stateStore.getInstallation(id.plugin);
      if (!installation?.enabled) {
        throw new PortableMcpError(`Plugin "${id.plugin}" is not enabled.`);
      }

      const conn = await this.#ensureConnected(id, { signal: options.signal });
      if (!conn.eventsLoaded) {
        const hasCachedEvents = Boolean(
          this.#eventCache?.getCachedEvents(id.plugin, id.server)?.events.length,
        );
        if (!conn.supportsEvents && !hasCachedEvents) {
          throw new PortableMcpError(
            `MCP server "${id.plugin}/${id.server}" does not support events.`,
          );
        }
        await this.#loadEventsOnConnection(id, conn, { signal: options.signal });
      }

      const event = conn.events.find((candidate) => candidate.name === params.name);
      if (!event) {
        throw new PortableMcpError(
          `MCP event "${params.name}" is not available on "${id.plugin}/${id.server}".`,
        );
      }
      if (!event.delivery.includes("webhook")) {
        throw new PortableMcpError(`MCP event "${params.name}" does not support webhook delivery.`);
      }

      let validArgs = false;
      try {
        validArgs = validator.getValidator(event.inputSchema)(parsedArgs.data).valid;
      } catch {
        throw new PortableMcpError("The MCP event input schema is unsupported.");
      }
      if (!validArgs) {
        throw new PortableMcpError(
          `Arguments for event "${params.name}" did not match the event schema.`,
        );
      }

      if (options.signal?.aborted) {
        throw new PortableMcpError(`MCP events/subscribe "${params.name}" was aborted.`);
      }

      // Re-check connection state, grant, and plugin enablement immediately before wire execution (TOCTOU guard).
      const latestGrant = this.#grants.get(id);
      const latestInstallation = this.#stateStore.getInstallation(id.plugin);
      if (
        conn.closed ||
        conn.dirtyCatalog ||
        !latestGrant ||
        latestGrant.invalidated ||
        latestGrant.id !== conn.grantId ||
        !latestInstallation?.enabled
      ) {
        await this.#closeConnection(conn);
        throw new PortableMcpError("The MCP server grant or plugin enablement changed.");
      }

      const wireParams: Record<string, unknown> = {
        name: params.name,
        ...(params.arguments !== undefined && { arguments: parsedArgs.data }),
        ...(params.cursor !== undefined && { cursor: params.cursor }),
        ...(params.ttlMs !== undefined && { ttlMs: params.ttlMs }),
        delivery: {
          mode: "webhook",
          url: params.delivery.url,
          secret: params.delivery.secret,
        },
      };

      const timeoutMs = Math.min(
        MAX_CALL_TIMEOUT_MS,
        Math.max(1_000, options.timeoutMs ?? DEFAULT_EVENT_SUBSCRIBE_TIMEOUT_MS),
      );

      return await this.#runEventRpc(
        id,
        conn,
        `events/subscribe "${params.name}"`,
        async () => {
          const raw = await conn.client.request(
            { method: "events/subscribe", params: wireParams },
            eventsSubscribeWireResultSchema,
            { timeout: timeoutMs, ...(options.signal && { signal: options.signal }) },
          );
          return normalizeSubscribeResult(raw);
        },
        { signal: options.signal, secret },
      );
    } catch (error) {
      return scrubAndRethrow(error);
    }
  }

  /**
   * Unsubscribe from an MCP event via `events/unsubscribe`.
   *
   * Does not require the event to still appear in the discovered event catalog so stale
   * subscriptions can be revoked idempotently after catalog changes. Requires an active,
   * non-invalidated transport grant: callers disabling or uninstalling a plugin (for example
   * `PluginManager`) must revoke subscriptions before invalidating the grant or disabling the
   * plugin. For the same reason it does not wait for a replacement, which unsubscribes first.
   */
  async unsubscribeEvent(
    id: PortableMcpServerId,
    params: PortableMcpUnsubscribeEventParams,
    options: { signal?: AbortSignal; timeoutMs?: number } = {},
  ): Promise<void> {
    return this.#trackWork(id.plugin, () => this.#unsubscribeEvent(id, params, options), {});
  }

  async #unsubscribeEvent(
    id: PortableMcpServerId,
    params: PortableMcpUnsubscribeEventParams,
    options: { signal?: AbortSignal; timeoutMs?: number },
  ): Promise<void> {
    if (typeof params?.name !== "string" || params.name.trim().length === 0) {
      throw new PortableMcpError("MCP event name must be a non-empty string.");
    }
    try {
      validateHeaderValue("Mcp-Name", params.name);
    } catch {
      throw new PortableMcpError("MCP event name contains invalid HTTP header characters.");
    }
    if (
      !params.delivery ||
      params.delivery.mode !== "webhook" ||
      typeof params.delivery.url !== "string" ||
      params.delivery.url.trim().length === 0
    ) {
      throw new PortableMcpError("MCP event unsubscribe requires webhook delivery with a url.");
    }

    let parsedArgsData: Record<string, unknown> | undefined;
    if (params.arguments !== undefined) {
      const parsedArgs = argsSchema.safeParse(params.arguments);
      if (!parsedArgs.success) {
        throw new PortableMcpError("MCP event arguments must be a JSON object.");
      }
      parsedArgsData = parsedArgs.data;
    }

    if (options.signal?.aborted) {
      throw new PortableMcpError(`MCP events/unsubscribe "${params.name}" was aborted.`);
    }

    const conn = await this.#ensureConnected(id, { signal: options.signal });

    if (options.signal?.aborted) {
      throw new PortableMcpError(`MCP events/unsubscribe "${params.name}" was aborted.`);
    }

    const latestGrant = this.#grants.get(id);
    if (conn.closed || !latestGrant || latestGrant.invalidated || latestGrant.id !== conn.grantId) {
      await this.#closeConnection(conn);
      throw new PortableMcpError("The MCP server grant changed.");
    }

    const wireParams: Record<string, unknown> = {
      name: params.name,
      ...(parsedArgsData !== undefined && { arguments: parsedArgsData }),
      delivery: {
        mode: "webhook",
        url: params.delivery.url,
      },
    };

    const timeoutMs = Math.min(
      MAX_CALL_TIMEOUT_MS,
      Math.max(1_000, options.timeoutMs ?? DEFAULT_EVENT_UNSUBSCRIBE_TIMEOUT_MS),
    );

    await this.#runEventRpc(
      id,
      conn,
      `events/unsubscribe "${params.name}"`,
      async () => {
        await conn.client.request(
          { method: "events/unsubscribe", params: wireParams },
          eventsUnsubscribeResultSchema,
          { timeout: timeoutMs, ...(options.signal && { signal: options.signal }) },
        );
      },
      { signal: options.signal },
    );
  }

  /**
   * Invoke a tool on a pooled MCP server strictly in read-only mode (for background event hydration).
   * Refuses any tool whose `annotations.readOnlyHint !== true`, even under `"full_access"`.
   */
  async callReadOnlyTool(
    id: PortableMcpServerId,
    toolName: string,
    input: unknown,
    options: {
      signal?: AbortSignal;
      timeoutMs?: number;
      authorize?: PortableMcpCallAuthorization;
      includeFile?: boolean;
      saveFileTo?: string;
      includeResources?: boolean;
      includeImages?: boolean;
    } = {},
  ): Promise<PortableMcpCallOutcome> {
    return this.#admitWork(
      id.plugin,
      options.signal,
      () => this.#callTool(id, toolName, input, { ...options, readOnlyOnly: true }),
      {},
    );
  }

  /** Invoke one tool on a pooled MCP server with schema validation and permission tier checks. */
  async callTool(
    id: PortableMcpServerId,
    toolName: string,
    input: unknown,
    options: {
      signal?: AbortSignal;
      timeoutMs?: number;
      authorize?: PortableMcpCallAuthorization;
      /** Structurally require `annotations.readOnlyHint === true`, even under `"full_access"`. */
      readOnlyOnly?: boolean;
      /** Return an embedded file. Off by default so its bytes never reach a model. */
      includeFile?: boolean;
      /** Save the embedded file or stream the connector's resource link to this path. */
      saveFileTo?: string;
      includeResources?: boolean;
      /** Return the pictures for a model to see, never as part of the text, and the text of a PDF. */
      includeImages?: boolean;
      /**
       * A connector identified a pending draft, or something became of one. `isToldOf`: a call from
       * here had saved it and none had ended it, so a job may be telling of it.
       */
      onDraft?: (draft: StandingDraft, state: DraftState, isToldOf: boolean) => void;
      /**
       * A call that can save a draft goes out. What it returns is called once it is known what came of
       * the call, also when nobody waits for that any more.
       */
      onUnanswered?: () => () => void;
      /** Files an argument may name by reference. Only the server receives their bytes. */
      files?: readonly HandedFile[];
      /** Whether the job that this call belongs to was stopped, so that it may begin nothing more. */
      isStopped?: (() => boolean) | undefined;
    } = {},
  ): Promise<PortableMcpCallOutcome> {
    return this.#admitWork(id.plugin, options.signal, () =>
      this.#callTool(id, toolName, input, options),
    );
  }

  /** Reads what a send would deliver, through the read-only tool its plugin names for that. */
  async #outgoingMessage(
    id: PortableMcpServerId,
    conn: PooledConnection,
    tool: Tool,
    args: Record<string, unknown>,
    limits: CallLimits,
    onShown: (shown: ReturnType<typeof draftInApp>, digest: string) => void,
  ): Promise<
    (ReturnType<typeof outgoingMessage> & { subject: unknown[] | undefined }) | undefined
  > {
    const review = sendReviewOf(tool["_meta"]);
    if (!review) return undefined;
    if ("instead" in review)
      throw new MessageReviewError(
        `It sends without a saved draft, so the owner cannot be shown the exact message first. Use "${review.instead}" with a saved draft instead.`,
      );
    const shown = await this.#readReview(
      id,
      conn,
      review,
      args,
      limits,
      REVIEW_WITH_FILES,
      (meta) => onShown(draftInApp(meta), review.digest),
    );
    if (!canSendMessage(shown["_meta"]))
      throw new MessageReviewError(
        `The plugin has no message to show the owner: ${extractToolText(shown as { content?: unknown[] })}`,
      );
    return {
      ...outgoingMessage(shown["_meta"], args[review.digest]),
      subject: subjectOf(id.server, review, args),
    };
  }

  /** What a draft says, without its files. */
  async #savedMessage(
    id: PortableMcpServerId,
    conn: PooledConnection,
    send: Tool,
    saved: Record<string, unknown>,
    limits: CallLimits,
  ): Promise<OutgoingMessage | undefined> {
    const review = sendReviewOf(send["_meta"]);
    if (!review || "instead" in review) return;
    const shown = await this.#readReview(id, conn, review, saved, limits);
    return outgoingMessage(shown["_meta"], saved[review.digest]).message;
  }

  /** Reads what a card is about, through the read-only tool its plugin names for that. */
  async #readReview(
    id: PortableMcpServerId,
    conn: PooledConnection,
    review: { tool: string; arguments: string[] },
    args: Record<string, unknown>,
    limits: CallLimits,
    meta?: Record<string, unknown>,
    onAnswer?: (meta: Record<string, unknown> | undefined) => void,
  ) {
    if (!onlyReads(conn.rawTools.get(review.tool)?.annotations))
      throw new MessageReviewError("The plugin has no way to show this to the owner.");
    let shown;
    try {
      shown = await this.#callOnServer(
        conn,
        {
          name: review.tool,
          arguments: Object.fromEntries(review.arguments.map((name) => [name, args[name]])),
          ...(meta && { _meta: meta }),
        },
        this.#defaultCallTimeoutMs,
        limits,
      );
    } catch (error) {
      const unauthorized = signInNeeded(id, error);
      if (unauthorized) throw unauthorized;
      throw new MessageReviewError(
        `It could not be read to show the owner: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    onAnswer?.(shown["_meta"]);
    if (shown.isError)
      throw new MessageReviewError(
        `It could not be read to show the owner: ${extractToolText(shown as { content?: unknown[] })}`,
      );
    return shown;
  }

  async #callTool(
    id: PortableMcpServerId,
    toolName: string,
    input: unknown,
    options: NonNullable<Parameters<PortableMcpPool["callTool"]>[3]>,
    again = false,
    /** What the owner's request had allowed before they changed it, and a card now has to. */
    requestChanged?: "message" | "action",
  ): Promise<PortableMcpCallOutcome> {
    const parsedArgs = argsSchema.safeParse(input ?? {});
    if (!parsedArgs.success) throw new PortableMcpError("MCP arguments must be a JSON object.");

    const installation = this.#stateStore.getInstallation(id.plugin);
    if (!installation?.enabled) {
      throw new PortableMcpError(`Plugin "${id.plugin}" is not enabled.`);
    }

    const ended = Promise.withResolvers<AllowedCallOutcome>();
    let cameTo: AllowedCallOutcome = "not_run";
    let errorSaid: string | undefined;
    using _ = { [Symbol.dispose]: () => ended.resolve(cameTo) };

    const epoch = this.#currentEpoch(id);
    const limitMs = Math.min(
      MAX_CALL_TIMEOUT_MS,
      Math.max(1_000, options.timeoutMs ?? this.#defaultCallTimeoutMs),
    );
    let conn = await this.#ensureConnected(id, { signal: options.signal, limitMs });
    const rawTool = conn.rawTools.get(toolName);
    const cachedTool = conn.tools.find((t) => t.name === toolName);
    if (!rawTool || !cachedTool) {
      throw new PortableMcpError(
        `MCP tool "${toolName}" is not available on "${id.plugin}/${id.server}".`,
      );
    }
    if (
      options.readOnlyOnly === true &&
      (rawTool.annotations?.readOnlyHint !== true || cachedTool.annotations?.readOnlyHint !== true)
    ) {
      throw new PortableMcpError(
        `MCP tool "${toolName}" is not marked readOnlyHint and cannot run in read-only mode.`,
      );
    }
    if (rawTool.execution?.taskSupport === "required") {
      throw new PortableMcpError("The MCP tool requires unsupported task execution.");
    }

    const files = options.files ?? [];
    let args: ReturnType<typeof withHandedFiles<Record<string, unknown>>>;
    try {
      args = withHandedFiles(parsedArgs.data, files);
    } catch (error) {
      if (error instanceof Refused)
        throw new PortableMcpError(`MCP tool "${toolName}" did not run. ${error.message}`);
      throw error;
    }
    this.#noteDraftKeys(conn, args.sent);
    let checked: ReturnType<ReturnType<typeof validator.getValidator>>;
    try {
      checked = validator.getValidator(rawTool.inputSchema)(args.sent);
    } catch {
      throw new PortableMcpError("The MCP tool input schema is unsupported.");
    }
    if (!checked.valid) {
      // Names the fields and what is wrong with them. It does not repeat the values.
      throw new PortableMcpError(
        `Arguments for "${toolName}" did not match the tool schema. ${checked.errorMessage}`,
      );
    }

    /** The draft that this call sends or cancels. */
    const ownSubject = draftSubject(rawTool["_meta"], args.sent);
    const ownDraft = ownSubject && draftOf(id, ownSubject);
    // A send card takes over from the saved label once review succeeds. A cancellation
    // can need approval too, but the draft stays saved until the cancellation goes out.
    const noteDraft = (state: "requested" | "sent" | "gone") => {
      if (!ownDraft) return;
      const isToldOf = this.standingDraft(ownDraft.key) !== undefined;
      if (state !== "requested")
        this.#drafts.set(ownDraft.key, {
          goneAt: ++this.#draftSteps,
          doubtedAt: 0,
          ...(state === "sent" && { wasSent: true }),
        });
      options.onDraft?.(ownDraft, state, isToldOf);
    };
    /** Until it is clear what came of a call that sends or cancels a draft, nobody knows if it stands. */
    const doubtDraft = () => {
      if (!ownDraft) return;
      const doubtedAt = ++this.#draftSteps;
      this.#drafts.set(ownDraft.key, { ...this.#draftRecord(ownDraft.key), doubtedAt });
    };
    /** What the app has of it as it is about to be sent. `named` is the field with the digest. */
    const noteShown = (shown: ReturnType<typeof draftInApp>, named: string) => {
      if (!ownDraft) return;
      if (shown?.is === "sent") return noteDraft("sent");
      const isToldOf = this.standingDraft(ownDraft.key) !== undefined;
      if (shown?.is !== "saved") {
        doubtDraft();
        return options.onDraft?.(ownDraft, "doubted", isToldOf);
      }
      const { digest, message } = shown;
      const { saved, ...record } = this.#draftRecord(ownDraft.key);
      const isKnown = (saved?.fields ?? args.sent)[named] === digest;
      if (isKnown && !message?.mayAlreadyBeSent) return;
      if (saved) {
        const { draft, began } = saved;
        const fields = { ...saved.fields, [named]: digest };
        const now = { draft, fields, began, ...(message && { message }) };
        this.#drafts.set(ownDraft.key, { ...record, saved: now });
      }
      options.onDraft?.({ ...ownDraft, ...(message && { message }) }, "changed", isToldOf);
    };
    const otherHints = hintsWithoutSending(rawTool["_meta"], args.sent);
    const tool = otherHints
      ? { ...cachedTool, annotations: { ...cachedTool.annotations, ...otherHints } }
      : cachedTool;
    const thread = isCodingThreadCall(id, toolName, args.sent);
    const permission = (tier: PluginPermissionTier): PluginToolPermissionDecision => {
      if (thread) return "allow";
      if (tier !== "full_access" && canSendMessage(rawTool["_meta"]) && !otherHints)
        return "require_approval";
      return evaluatePluginToolPermission(tier, tool.annotations);
    };
    const browses = canBrowse(conn.tools);
    const sends = sentFields(rawTool["_meta"], args.shown);
    const limit = thread
      ? undefined
      : options.authorize?.followUpLimit?.({ ...id, tool, arguments: args.shown, browses, sends });
    const decision =
      (!thread && requestChanged) ||
      limit === "ask" ||
      (limit === "harmless" && !isHarmless(tool.annotations))
        ? "require_approval"
        : permission(
            limit && installation.permissionTier === "full_access"
              ? "allow_low_risk"
              : installation.permissionTier,
          );
    const needsApproval = decision === "require_approval";
    const asksToSend = needsApproval && !otherHints;
    const isCardForFollowUp =
      needsApproval && permission(installation.permissionTier) !== "require_approval";
    /** What the plugin has for the owner to read before this call. */
    const readCard = async (over: PooledConnection) => {
      if (!needsApproval) return {};
      if (options.isStopped?.()) throw new MessageReviewError(new JobStoppedError().message);
      const reviewed = otherHints
        ? undefined
        : await this.#outgoingMessage(id, over, rawTool, args.sent, options, noteShown);
      if (reviewed) return { reviewed };
      const action = actionReviewOf(rawTool["_meta"]);
      if (!action) return {};
      const shown = await this.#readReview(id, over, action, args.sent, options);
      return {
        details: actionDetails(shown["_meta"], action.arguments),
        subject: subjectOf(id.server, action, args.sent),
      };
    };
    let card: Awaited<ReturnType<typeof readCard>> = {};
    let isAsked = false;
    let stillAsked: (() => boolean) | undefined;
    if (options.authorize) {
      let refusal: string | undefined;
      let allowed = false;
      try {
        // The owner may take minutes to answer, and the approved call needs this connection.
        allowed = await this.#use(conn, "cards", async () => {
          card = await readCard(conn);
          if (asksToSend) noteDraft("requested");
          const cleanup =
            card.reviewed && !options.readOnlyOnly ? cancelledDraft(rawTool, args.sent) : undefined;
          let withdrawn = false;
          let draftStatus = "Overseer left the draft in the app.";
          const approved = await options.authorize!({
            plugin: id.plugin,
            server: id.server,
            tool,
            account: signInOf(conn),
            arguments: structuredClone(args.shown),
            browses,
            ...(sends && { sends }),
            ...(args.used.length && {
              attached: args.used.map(({ ref, from, photo, base64 }) => ({
                file: { ref: photo?.of ?? ref, from },
                content: fingerprint(base64),
              })),
            }),
            permissionTier: installation.permissionTier,
            decision,
            ...(isCardForFollowUp && { isCardForFollowUp }),
            ...(requestChanged && { requestChanged: true }),
            ...card.reviewed,
            ...(card.details && { details: card.details }),
            ...(card.subject && { subject: card.subject }),
            refuse: (reason) => {
              refusal = reason;
            },
            ...(card.reviewed?.subject && { draftStatus: () => draftStatus }),
            ...(cleanup && {
              withdrawDraft: () => {
                withdrawn = true;
              },
            }),
            goesAsAsked: (stillCurrent) => {
              stillAsked = stillCurrent;
              isAsked = true;
            },
            outcome: ended.promise,
            errorSaid: () => errorSaid,
            ...(options.signal && { signal: options.signal }),
          });
          // A withdrawn card ends the send, but the connector still holds the draft. Cancel
          // only that revision on this same connection, never a new grant or a different draft.
          if (!approved && withdrawn && cleanup) {
            const current = this.#stateStore.getInstallation(id.plugin);
            const grant = this.#grants.get(id);
            if (
              current?.enabled &&
              this.#currentEpoch(id) === epoch &&
              grant &&
              !grant.invalidated &&
              grant.id === conn.grantId &&
              isOpen(conn) &&
              !conn.dirtyCatalog &&
              evaluatePluginToolPermission(current.permissionTier, cleanup.hints) === "allow" &&
              validator.getValidator(rawTool.inputSchema)(cleanup.cancel).valid
            ) {
              draftStatus = "Overseer could not confirm cancellation of the draft.";
              doubtDraft();
              const cancelled = await this.#callOnServer(
                conn,
                { name: rawTool.name, arguments: cleanup.cancel },
                limitMs,
                {},
              );
              if (!cancelled.isError) noteDraft("gone");
              draftStatus = cancelled.isError
                ? "Overseer could not cancel the draft in the app."
                : "Overseer automatically cancelled the draft when the card was withdrawn, without an owner decision.";
            }
          }
          // Calls that got no answer meanwhile may mean that this one would not get one either.
          if (approved && needsApproval && conn.doubt && isOpen(conn))
            await awaitWithAbort(this.#settleDoubt(conn), options.signal).catch(() => undefined);
          return approved;
        });
      } catch (error) {
        if (error instanceof MessageReviewError) {
          const reason = withoutHandedBytes(error.message, files);
          throw new PortableMcpError(`MCP tool "${toolName}" did not run. ${reason}`);
        }
        throw error;
      }
      if (options.signal?.aborted) {
        throw new PortableMcpError(`MCP tool "${toolName}" was aborted.`);
      }
      if (!allowed) {
        throw new PortableMcpError(
          refusal
            ? `MCP tool "${toolName}" did not run. ${refusal}`
            : `MCP tool "${toolName}" was denied by policy or approval.`,
        );
      }
    } else if (needsApproval) {
      throw new PortableMcpError(
        `MCP tool "${toolName}" requires owner approval under "${installation.permissionTier}".`,
      );
    }

    /** For a call that was held back. An approval is good for one try. */
    const notRun = (reason: string) =>
      `MCP tool "${toolName}" did not run. ${reason}${needsApproval ? ` Nothing was sent or done. ${isAsked ? `The owner had asked for it and does not know yet that it came to nothing.${card.reviewed ? " Another try needs their answer on a card." : ""}` : "The owner had approved it and does not know yet that it came to nothing. That approval is used up: another try needs their answer on a new card."}` : ""}`;
    /** Throws unless the owner still allows this plugin, over the connection the call would use. */
    const stillEnabled = async () => {
      const latestGrant = this.#grants.get(id);
      const latestInstallation = this.#stateStore.getInstallation(id.plugin);
      if (
        latestGrant &&
        !latestGrant.invalidated &&
        latestGrant.id === conn.grantId &&
        latestInstallation?.enabled
      )
        return latestInstallation;
      await this.#closeConnection(conn);
      throw new PortableMcpError(notRun("The MCP server grant or plugin enablement changed."));
    };
    /** What the owner approved only stands under the sign-in and settings they saw it with. */
    const sameSettings = () => {
      if (needsApproval && this.#currentEpoch(id) !== epoch)
        throw new PortableMcpError(notRun("The plugin's sign-in or settings changed meanwhile."));
    };
    await stillEnabled();
    sameSettings();
    if (needsApproval && conn.doubt && isOpen(conn))
      throw new PortableMcpError(notRun("The plugin does not answer at the moment."));

    // Nothing has been sent yet, so a connection that was lost can be replaced. An approved call
    // only moves to the new one if the plugin shows that it would still do exactly the same.
    if (!isOpen(conn) || conn.dirtyCatalog) {
      const lost = conn;
      try {
        if (needsApproval && !card.reviewed && !card.details)
          throw new PortableMcpError("Nothing shows whether it would still do the same.");
        conn = await this.#ensureConnected(id, { signal: options.signal, limitMs });
        if (
          conn.grantId !== lost.grantId ||
          !isDeepStrictEqual(conn.rawTools.get(toolName), rawTool)
        )
          throw new PortableMcpError("The plugin changed.");
        if (needsApproval && conn.actsAs !== lost.actsAs)
          throw new PortableMcpError("The plugin's sign-in or settings changed meanwhile.");
        if (!isDeepStrictEqual(await readCard(conn), card))
          throw new PortableMcpError("What it would do now is not what the owner was shown.");
        if (options.signal?.aborted) throw new PortableMcpError("The call was cancelled.");
      } catch (error) {
        const why = withoutHandedBytes(
          error instanceof Error ? error.message : String(error),
          files,
        );
        const reason = notRun(
          `The connection to "${id.plugin}" was lost before the call was made. ${why}`,
        );
        throw error instanceof PortableMcpAuthRequiredError
          ? new PortableMcpAuthRequiredError(id, reason)
          : new PortableMcpError(reason);
      }
    }

    // Re-check connection state, grant, enablement, and permission tier immediately before wire execution (TOCTOU guard).
    const latestInstallation = await stillEnabled();
    sameSettings();
    if (!isOpen(conn) || conn.dirtyCatalog)
      throw new PortableMcpError(
        notRun(`The connection to "${id.plugin}" was lost before the call was made.`),
      );
    const latestDecision = permission(latestInstallation.permissionTier);
    if (latestDecision === "require_approval" && decision !== "require_approval") {
      throw new PortableMcpError(
        `MCP tool "${toolName}" permission policy tightened during call; retry required.`,
      );
    }
    if (
      options.readOnlyOnly === true &&
      (rawTool.annotations?.readOnlyHint !== true || cachedTool.annotations?.readOnlyHint !== true)
    ) {
      throw new PortableMcpError(
        `MCP tool "${toolName}" is not marked readOnlyHint and cannot run in read-only mode.`,
      );
    }

    // Whatever its permission. A program gets the call without another wait. For a server on the
    // web this is asked again directly before each request.
    if (options.isStopped?.()) throw new PortableMcpError(notRun(new JobStoppedError().message));

    // A reconnect or a slow check of the connection can outlast the owner's instruction.
    if (requestChanged && (isAsked || (requestChanged === "message" && !card.reviewed)))
      throw new PortableMcpError(notRun("The owner's request changed before sending."));
    // The owner's choice to be asked every time holds for what has not been sent yet.
    if (isAsked && latestInstallation.permissionTier === "ask") {
      ended.resolve("not_run");
      return this.#callTool(id, toolName, input, options, true);
    }
    // They can have approved another card of it since this one was let through.
    const goesUnseen = needsApproval
      ? isAsked && card.reviewed
      : permission("allow_low_risk") === "require_approval";
    if (goesUnseen && options.authorize?.showsNext?.({ ...id, tool: rawTool })) {
      ended.resolve("not_run");
      return this.#callTool(id, toolName, input, options, true);
    }
    if (stillAsked && !stillAsked()) {
      // The old permission cannot be used. Read the draft again and ask on a card, once.
      ended.resolve("not_run");
      const changed = card.reviewed ? "message" : "action";
      return this.#callTool(id, toolName, input, options, true, changed);
    }

    // Once the owner has approved a message, stopping halfway would only hide whether it went out.
    const signal = card.reviewed ? undefined : options.signal;
    const timeoutMs = card.reviewed ? MAX_CALL_TIMEOUT_MS : limitMs;
    const started = performance.now();
    if (!asksToSend) noteDraft("requested");
    doubtDraft();
    const began = ++this.#draftSteps;
    /** What an answer says of a draft: that it was saved, or that it is no longer there. */
    const noteAnswer = async ({
      isError,
      structuredContent,
    }: Awaited<ReturnType<Client["callTool"]>>) => {
      this.#noteDraftKeys(conn, structuredContent);
      if (isError) return doubtDraft();
      // A write alone (archive, label, etc.) says nothing about a draft. The connector must
      // return a pending status and the same fields its message review takes.
      const fields = mayChangeDrafts ? pendingDraft.safeParse(structuredContent).data : undefined;
      const senders = [...conn.rawTools.values()];
      const send = senders.find((sender) => draftSubject(sender["_meta"], fields));
      const subject = draftSubject(send?.["_meta"], fields);
      const saved = subject && draftOf(id, subject);
      if (saved?.key !== ownDraft?.key) noteDraft(sendsMessage ? "sent" : "gone");
      if (!options.onDraft || !fields || !send || !saved) return;

      const [withdrawal] = senders.flatMap((sender): DraftWithdrawal[] => {
        const cancel = cancelSavedDraft(sender, fields);
        return cancel ? [{ server: id.server, tool: sender.name, arguments: cancel }] : [];
      });
      const { key } = saved;
      const known = this.#draftRecord(key);
      const own = { draft: { ...saved, ...(withdrawal && { withdrawal }) }, fields, began };
      const newest = known.saved && known.saved.began > began ? known.saved : own;
      if (known.goneAt > newest.began) {
        const { wasSent } = known;
        return options.onDraft({ ...saved, ...(wasSent && { wasSent }) }, "ended", false);
      }
      this.#drafts.set(key, { ...known, saved: newest });
      options.onDraft(this.standingDraft(key)!, "saved", true);

      // It is saved all the same if it cannot be read, and stays there if the job is stopped.
      const read = await this.#savedMessage(id, conn, send, newest.fields, {}).catch(
        () => undefined,
      );
      const now = this.#draftRecord(key);
      // A newer save is read by its own call.
      if (!read || (now.saved && now.saved !== newest)) return;
      if (now.saved) this.#drafts.set(key, { ...now, saved: { ...newest, message: read } });
      options.onDraft({ ...newest.draft, message: read }, "read", true);
      if (!now.saved) options.onDraft(saved, now.wasSent ? "sent" : "gone", true);
    };
    cameTo = "unknown";
    const owner = isAsked ? "The owner asked for this message" : "The owner approved this message";
    const noRetry = "Do not retry on your own.";
    const oneAttempt = `That was permission for one attempt only. ${noRetry}`;
    const anotherSend =
      "If the owner knows it may have arrived and asks again, send it without waiting for proof.";
    const sendsMessage = tool.sendsMessage && !otherHints;
    const mayChangeDrafts =
      !tool.annotations?.readOnlyHint &&
      !sendsMessage &&
      [...conn.rawTools.values()].some((other) => canSendMessage(other["_meta"]));
    const onFailure = sendsMessage
      ? ` It may or may not have been sent. The owner needs to know that before asking again. ${oneAttempt} ${anotherSend}`
      : "";
    const onError = sendsMessage
      ? `${card.reviewed ? `${owner}. ` : ""}If the error shows that nothing was sent, you can correct the call and send with the same recipient and text. If delivery is unclear, permission covered one attempt only. ${noRetry} The owner needs to know it may have arrived before asking again. ${anotherSend} Even if a later send succeeds, say in your result whether this attempt could have sent the message and why.`
      : "";
    const maySend = card.reviewed
      ? ` ${owner} and it may or may not have been sent, which they do not know yet. A draft that still looks unsent does not settle it. ${oneAttempt} ${anotherSend}`
      : onFailure;
    const unreadable = (reason: string) =>
      `The plugin answered the call "${toolName}", but Overseer cannot use the answer. ${reason}${maySend}`;
    try {
      const params = { name: rawTool.name, arguments: args.sent };
      const limits = { signal, isStopped: options.isStopped };
      const result =
        options.onDraft && mayChangeDrafts
          ? await this.#untilStopped(
              (rest) => this.#callOnServer(conn, params, timeoutMs, rest),
              limits,
              // Nobody waits for the answer any more, and the draft is there or gone all the same.
              noteAnswer,
              options.onUnanswered,
            )
          : await this.#callOnServer(conn, params, timeoutMs, limits);
      const durationMs = Math.round(performance.now() - started);
      if (
        rawTool.outputSchema &&
        !result.isError &&
        result.structuredContent !== undefined &&
        !validator.getValidator(rawTool.outputSchema)(result.structuredContent).valid
      ) {
        cameTo = "unreadable";
        throw new PortableMcpError(unreadable("It did not match the declared output schema."));
      }
      cameTo = result.isError ? "refused" : "done";
      await awaitWithAbort(noteAnswer(result), signal).catch(() => undefined);
      const said = extractToolText(result as { content?: unknown[]; structuredContent?: unknown });
      if (result.isError) errorSaid = withoutHandedBytes(said, files);
      // The review tool's own answer says that the owner is looking at the message.
      const unseen =
        result.isError || canSendMessage(rawTool["_meta"])
          ? undefined
          : describeSendReviews([...conn.rawTools.values()]).get(rawTool.name);
      const text = unseen ? `${unseen}\n\n${said}` : said;
      const opened =
        options.includeImages && !result.isError
          ? await openFiles(result.content, signal)
          : undefined;
      const plain = result.structuredContent ?? text;
      const data = options.includeResources
        ? readContent(opened?.rest ?? result.content, result.structuredContent, text)
        : opened?.documents.length
          ? { ...(isPlainRecord(plain) ? plain : { result: plain }), documents: opened.documents }
          : plain;
      const file =
        options.includeFile || options.saveFileTo ? extractToolFile(result.content) : undefined;
      let fileSaved = false;
      if (options.saveFileTo && !result.isError) {
        if (file) {
          await writeFile(options.saveFileTo, file, { signal });
          fileSaved = true;
        } else if (conn.download && Array.isArray(result.content)) {
          const link = result.content.find((item) => item.type === "resource_link");
          if (link) fileSaved = await conn.download(link.uri, options.saveFileTo, signal);
        }
      }
      return {
        trust: "untrusted",
        ...withoutHandedBytes(
          { data, text: result.isError && onError ? `${text}\n${onError}` : text },
          files,
        ),
        ...(options.includeFile && file && { file }),
        ...(fileSaved && { fileSaved }),
        ...(opened?.images.length && { images: opened.images }),
        isError: result.isError === true,
        durationMs,
      };
    } catch (error) {
      // A save that went out meanwhile does not tell what came of this call.
      doubtDraft();
      // The server refuses these before it does anything, or was never asked.
      const unauthorized = signInNeeded(id, error);
      if (unauthorized) {
        cameTo = "not_run";
        throw needsApproval
          ? new PortableMcpAuthRequiredError(id, notRun(unauthorized.message))
          : unauthorized;
      }
      if (error instanceof JobStoppedError || error instanceof PortableMcpSignInUnreachableError) {
        cameTo = "not_run";
        throw new PortableMcpError(notRun(error.message));
      }
      if (error instanceof PortableMcpSignInChangedError) {
        cameTo = "not_run";
        // Its connection is closed now, and the next one uses the new sign-in.
        if (!needsApproval && !again) return this.#callTool(id, toolName, input, options, true);
        throw new PortableMcpError(notRun(error.message));
      }
      if (error instanceof PortableMcpError) throw error;
      const reason = withoutHandedBytes(
        error instanceof Error ? error.message : String(error),
        files,
      );
      if (wasUnsent(error)) {
        cameTo = "not_run";
        throw new PortableMcpError(notRun(`${reason}.`));
      }
      const answer = answerBehind(error);
      if (answer === "result") {
        cameTo = "unreadable";
        throw new PortableMcpError(unreadable(`${reason}.`));
      }
      if (answer === "error") {
        cameTo = "refused";
        errorSaid = reason;
        throw new PortableMcpError(
          `Plugin MCP call "${toolName}" was answered with an error: ${reason}.${onError && ` ${onError}`}`,
        );
      }
      if (card.reviewed) {
        throw new PortableMcpError(
          `Plugin MCP call "${toolName}" got no answer: ${reason}.${maySend}`,
        );
      }
      const stop = onFailure && !reason.endsWith(".") ? "." : "";
      throw new PortableMcpError(
        `Plugin MCP call "${toolName}" failed: ${reason}${stop}${onFailure}`,
      );
    }
  }

  /**
   * Makes a call whose answer still counts once its caller has stopped waiting. The server is not told
   * of that, because it may have done by then what it was asked. A call that is not sent yet is not
   * sent any more.
   */
  async #untilStopped<T>(
    call: (limits: CallLimits) => Promise<T>,
    { signal, isStopped }: CallLimits,
    onLate: (answer: T) => Promise<void>,
    onUnanswered?: () => () => void,
  ): Promise<T> {
    const settle = onUnanswered?.();
    const answer = call({ isStopped: () => signal?.aborted === true || isStopped?.() === true });
    try {
      const inTime = await awaitWithAbort(answer, signal);
      settle?.();
      return inTime;
    } catch (error) {
      // Whoever waits for it is told of the failure. Nobody is told of one that comes after a stop.
      if (!signal?.aborted) settle?.();
      else
        answer
          .then(
            (late) => {
              settle?.();
              return onLate(late);
            },
            (failure) => {
              const didNothing = failure instanceof JobStoppedError || wasUnsent(failure);
              if (didNothing || answerBehind(failure) === "error") settle?.();
            },
          )
          .catch(() => undefined);
      throw error;
    }
  }

  /** Counts a use of a connection for as long as it lasts. Nothing else changes these counts. */
  async #use<T>(
    conn: PooledConnection,
    use: "calls" | "cards",
    work: () => Promise<T>,
  ): Promise<T> {
    conn[use] += 1;
    this.#clearIdleTimer(conn);
    try {
      return await work();
    } finally {
      conn[use] -= 1;
      if (conn.stuck && conn.calls === 0) void this.#closeConnection(conn);
      this.#touchIdleTimer(conn);
    }
  }

  /**
   * Makes one request over a connection. Others may be using it, or have a card with the owner, so
   * a failure only closes it when the connection itself no longer works.
   */
  #call<T>(
    conn: PooledConnection,
    send: () => Promise<T>,
    { signal, isStopped }: CallLimits,
  ): Promise<T> {
    return this.#use(conn, "calls", async () => {
      try {
        const answer = await makeCall(send, signal, isStopped);
        this.#trust(conn);
        return answer;
      } catch (error) {
        // A caller's own deadline tells as much about the server as the limit on the call.
        if (ranOutOfTime(signal?.aborted ? signal.reason : error))
          conn.doubt ??= Promise.withResolvers();
        const broken =
          !isOpen(conn) || !(signal?.aborted || ranOutOfTime(error) || leavesConnection(error));
        const cause = signal?.aborted || conn.closed ? undefined : unreachableBecause(error);
        if (cause) this.noteReach(conn.id, cause);
        if (broken && !conn.closed) await this.#closeConnection(conn);
        throw error;
      }
    });
  }

  async #callOnServer(
    conn: PooledConnection,
    params: Parameters<Client["callTool"]>[0],
    timeout: number,
    limits: CallLimits,
  ) {
    const { signal } = limits;
    const send = () =>
      conn.client.callTool(params, undefined, { timeout, ...(signal && { signal }) });
    try {
      return await this.#call(conn, send, limits);
    } catch (error) {
      // A server that passes calls on may answer like this for ever once it has lost the other one.
      if (error instanceof McpError && !signal?.aborted) conn.doubt ??= Promise.withResolvers();
      throw error;
    }
  }

  /** The server answers, so its connection is as good as any other. */
  #trust(conn: PooledConnection): void {
    this.noteReach(conn.id);
    conn.doubt?.resolve();
    conn.doubt = undefined;
    // Another connection may have taken its place, and then it still ends with its last call.
    conn.stuck &&= this.#connections.get(conn.key) !== conn;
  }

  /** Asks a doubtful server whether it still answers. Everyone who wants to know shares this. */
  #settleDoubt(conn: PooledConnection): Promise<void> {
    if (!conn.doubt || conn.stuck) return Promise.resolve();
    return (conn.asking ??= this.#ask(conn, conn.doubt.promise).finally(() => {
      conn.asking = undefined;
    }));
  }

  async #ask(conn: PooledConnection, settled: Promise<void>): Promise<void> {
    // A busy server may answer late, so the question stays open for as long as a call may take.
    const answered = makeCall(() => conn.client.ping({ timeout: MAX_CALL_TIMEOUT_MS })).then(
      () => this.#trust(conn),
      (error) => {
        if (error instanceof McpError && error.code === ErrorCode.MethodNotFound) this.#trust(conn);
      },
    );
    const late = Promise.withResolvers<void>();
    const timer = setTimeout(late.resolve, PING_TIMEOUT_MS);
    await Promise.race([answered, settled, late.promise]);
    clearTimeout(timer);
    if (!conn.doubt || conn.closed) return;

    conn.stuck = true;
    if (conn.calls === 0) void this.#closeConnection(conn);
    // A plugin's program may own a file, a port or a session, so it never runs twice. It stays
    // here, and calls wait until it answers or has ended.
    else if (conn.transport instanceof StreamableHTTPClientTransport)
      this.#connections.delete(conn.key);
  }

  /** Waits, no longer than a call may take, until a stuck server answers or its connection ends. */
  async #waitForStuck(
    conn: PooledConnection,
    signal: AbortSignal | undefined,
    limitMs: number,
  ): Promise<void> {
    const late = Promise.withResolvers<never>();
    const timer = setTimeout(() => {
      const { plugin, server } = conn.id;
      late.reject(
        new PortableMcpError(
          `Plugin MCP server "${plugin}/${server}" does not answer, and other calls still wait for it. This one was not made.`,
        ),
      );
    }, limitMs);
    try {
      await awaitWithAbort(Promise.race([conn.doubt?.promise, late.promise]), signal);
    } finally {
      clearTimeout(timer);
    }
  }

  /** Close and evict one pooled server (or all servers belonging to a plugin). */
  async evict(id: PortableMcpServerId | { plugin: string }): Promise<void> {
    if ("server" in id) {
      const key = serverKey(id);
      this.#evictEpoch.set(key, (this.#evictEpoch.get(key) ?? 0) + 1);
      this.#connecting.delete(key);
    } else {
      this.#pluginEvictEpoch.set(id.plugin, (this.#pluginEvictEpoch.get(id.plugin) ?? 0) + 1);
      for (const [key] of this.#connecting) {
        if (key.startsWith(`${id.plugin}\0`)) this.#connecting.delete(key);
      }
    }
    for (const key of this.#unreachable.keys()) {
      if ("server" in id ? key === serverKey(id) : key.startsWith(`${id.plugin}\0`))
        this.#unreachable.delete(key);
    }
    const targets = [...this.#unended].filter(
      (conn) => conn.id.plugin === id.plugin && (!("server" in id) || conn.id.server === id.server),
    );
    await Promise.all(targets.map((conn) => this.#closeConnection(conn)));
  }

  /** Close and evict all currently active connections without closing the pool itself. */
  async evictAll(): Promise<void> {
    this.#evictAllEpoch += 1;
    this.#connecting.clear();
    this.#unreachable.clear();
    await Promise.all([...this.#unended].map((conn) => this.#closeConnection(conn)));
  }

  /** Tear down every active MCP connection, await in-flight connects, and clear all idle timers. */
  async close(): Promise<void> {
    this.#closed = true;
    const inflight = [...this.#allConnecting];
    this.#connecting.clear();
    this.#connections.clear();
    await Promise.all([
      ...[...this.#unended].map((conn) => this.#end(conn)),
      Promise.allSettled(inflight),
    ]);
  }

  activeConnectionCount(): number {
    return this.#connections.size;
  }

  #currentEpoch(id: PortableMcpServerId): number {
    return (
      this.#evictAllEpoch +
      (this.#evictEpoch.get(serverKey(id)) ?? 0) +
      (this.#pluginEvictEpoch.get(id.plugin) ?? 0)
    );
  }

  async #ensureConnected(
    id: PortableMcpServerId,
    options: { forceRefreshCatalog?: boolean; signal?: AbortSignal; limitMs?: number } = {},
  ): Promise<PooledConnection> {
    if (this.#closed) throw new PortableMcpError("The MCP pool is closed.");
    const grant = this.#grants.get(id);
    if (!grant || grant.invalidated) {
      throw new PortableMcpError(
        `Enable plugin MCP server "${id.plugin}/${id.server}" before using it.`,
      );
    }

    const key = serverKey(id);
    const existing = this.#connections.get(key);
    if (existing && !existing.closed) {
      const current =
        existing.grantId === grant.id &&
        existing.transportRevision === grant.transportRevision &&
        isOpen(existing) &&
        !existing.dirtyCatalog &&
        !options.forceRefreshCatalog;
      if (current && !existing.doubt) {
        this.#touchIdleTimer(existing);
        return existing;
      }
      if (current && existing.calls + existing.cards > 0) {
        await awaitWithAbort(this.#settleDoubt(existing), options.signal);
        if (existing.stuck && this.#connections.get(key) === existing)
          await this.#waitForStuck(
            existing,
            options.signal,
            options.limitMs ?? this.#defaultCallTimeoutMs,
          );
      } else {
        const closed = this.#closeConnection(existing);
        // A server that is stuck can take long to end. `#connect` waits if it has to.
        if (!existing.doubt) await awaitWithAbort(closed, options.signal);
      }
      // Another call may have connected again meanwhile, and has then read the tools too.
      return this.#ensureConnected(id, { signal: options.signal, limitMs: options.limitMs });
    }

    const epoch = this.#currentEpoch(id);
    let inflight = this.#connecting.get(key);
    if (!inflight || inflight.grantId !== grant.id || inflight.epoch !== epoch) {
      const entry: InFlightConnect = {
        grantId: grant.id,
        epoch,
        promise: undefined as unknown as Promise<PooledConnection>,
      };
      const tracked = this.#connect(id, grant, epoch).finally(() => {
        this.#allConnecting.delete(tracked);
        if (this.#connecting.get(key) === entry) this.#connecting.delete(key);
      });
      entry.promise = tracked;
      this.#allConnecting.add(tracked);
      this.#connecting.set(key, entry);
      inflight = entry;
    }
    return awaitWithAbort(inflight.promise, options.signal);
  }

  async #connect(
    id: PortableMcpServerId,
    initialGrant: NonNullable<ReturnType<PortableMcpGrants["get"]>>,
    connectEpoch: number,
  ): Promise<PooledConnection> {
    // The last process may still hold a file, a port or a session that the next one needs.
    await Promise.all(
      [...this.#unended]
        .filter(
          (conn) => conn.key === serverKey(id) && conn.transport instanceof StdioClientTransport,
        )
        .map((conn) => this.#closeConnection(conn)),
    );
    if (this.#closed) throw new PortableMcpError("The MCP pool is closed.");
    const resolved = await resolvePortableMcpTarget(id, this.#stateDirectory, this.#roots).catch(
      () => undefined,
    );
    // The files may be half swapped by now, which says nothing about this grant.
    if (this.#currentEpoch(id) !== connectEpoch)
      throw new PortableMcpError("The MCP server connection was evicted.");
    if (!resolved || resolved.revision !== initialGrant.transportRevision) {
      this.#grants.invalidate(id, initialGrant);
      throw new PortableMcpError("The MCP transport changed. Enable the server again.");
    }

    const target: PortableMcpTarget = resolved.target;
    const staged =
      target.type === "stdio"
        ? await stagePortableMcpExecutable(target, this.#stateDirectory)
        : undefined;
    const client = new Client(
      { name: "overseerd", version: "1" },
      { jsonSchemaValidator: validator },
    );

    let transport: StdioClientTransport | StreamableHTTPClientTransport | undefined;
    let download: PooledConnection["download"];
    let actsAs: string;
    let dirtyCatalog = false;
    let sniffedInitialize = false;
    let sniffedSupportsEvents = false;
    client.setNotificationHandler(ToolListChangedNotificationSchema, () => {
      dirtyCatalog = true;
      const existing = this.#connections.get(serverKey(id));
      if (existing) existing.dirtyCatalog = true;
    });

    try {
      const preConnectGrant = this.#grants.get(id);
      if (
        this.#closed ||
        this.#currentEpoch(id) !== connectEpoch ||
        !preConnectGrant ||
        preConnectGrant.invalidated ||
        preConnectGrant.id !== initialGrant.id
      ) {
        throw new PortableMcpError("The MCP server grant changed.");
      }

      if (target.type === "stdio") {
        if (!staged) {
          this.#grants.invalidate(id, initialGrant);
          throw new PortableMcpError("The MCP transport changed. Enable the server again.");
        }
        const resolvedEnv = await this.#resolveSecretsInRecord(id, target.env, "env");
        actsAs = fingerprint(resolvedEnv);
        transport = new StdioClientTransport({
          command: staged.command,
          args: target.args,
          cwd: target.cwd,
          env: resolvedEnv,
          stderr: "ignore",
          maxBufferSize: 2 * 1024 * 1024,
        });
        attachStdioEventsCapabilitySniffer(transport, (supported) => {
          sniffedInitialize = true;
          if (supported) sniffedSupportsEvents = true;
        });
      } else {
        const headersHaveOpRefs = Object.values(target.headers).some(containsOnePasswordReference);
        if (target.oauth && headersHaveOpRefs) {
          throw new PortableMcpError(
            "op:// secret references are only supported in non-OAuth plugin MCP headers.",
          );
        }
        const resolvedHeaders = headersHaveOpRefs
          ? await this.#resolveSecretsInRecord(id, target.headers, "headers")
          : target.headers;
        const useOAuth =
          Boolean(target.oauth) || (!hasAuthorizationHeader(target.headers) && !headersHaveOpRefs);
        const authProvider = useOAuth
          ? createRuntimeOAuthProvider({
              stateDirectory: this.#stateDirectory,
              id,
              serverUrl: target.url,
              oauth: target.oauth,
            })
          : undefined;
        // From here on the connection keeps to this sign-in.
        if (authProvider && !(await authProvider.tokens()) && target.oauth) {
          throw new PortableMcpAuthRequiredError(id);
        }
        actsAs = fingerprint([authProvider?.usedSignIn ?? null, resolvedHeaders]);
        const serverUrl = new URL(target.url);
        // Reuse the connection's sign-in. A file transfer lasts beyond the RPC deadline.
        const get = authProvider
          ? renewExpiredSignIn(authProvider, target.url, this.#fetch)
          : this.#fetch;
        download = async (uri, path, signal) => {
          const url = URL.parse(uri, serverUrl);
          if (!url || url.origin !== serverUrl.origin) return false;
          const headers = new Headers(resolvedHeaders);
          const tokens = await authProvider?.tokens();
          if (tokens) headers.set("authorization", `Bearer ${tokens.access_token}`);
          const response = await get(url, { headers, signal, redirect: "error" });
          if (!response.ok || !response.body) {
            await response.body?.cancel();
            throw new PortableMcpError(`Attachment download failed (HTTP ${response.status}).`);
          }
          await pipeline(response.body, createWriteStream(path), { signal });
          return true;
        };
        const fetchUnlessStopped: FetchLike = (resource, init) => {
          // A sign-in is renewed through here too, and other calls need that.
          if (String(resource) === serverUrl.href) holdBackIfStopped(init);
          return this.#fetch(resource, init);
        };
        const eventsFetch = createMcpEventsFetch({
          baseFetch: preferLocalCamKontrol(id, target, fetchUnlessStopped),
          timeoutMs: this.#defaultCallTimeoutMs,
          eventRpcMaxTimeoutMs: MAX_CALL_TIMEOUT_MS,
          onEventsCapability: (supported) => {
            sniffedInitialize = true;
            if (supported) sniffedSupportsEvents = true;
          },
        });
        transport = new CallHttpTransport(serverUrl, {
          requestInit: { headers: resolvedHeaders },
          ...(authProvider && { authProvider }),
          fetch: authProvider
            ? renewExpiredSignIn(authProvider, target.url, eventsFetch)
            : eventsFetch,
        });
      }

      noteAnswers(transport);
      await client.connect(transport, {
        timeout: LIST_TOOLS_TIMEOUT_MS,
      });

      const rawList = await listAllTools(client);
      if (this.#closed || this.#currentEpoch(id) !== connectEpoch) {
        throw new PortableMcpError(
          this.#closed ? "The MCP pool is closed." : "The MCP server connection was evicted.",
        );
      }
      const toolsRev = catalogRevision(rawList);
      const pinned = this.#grants.repin(id, initialGrant, toolsRev);
      if (!pinned || pinned.id !== initialGrant.id || pinned.invalidated) {
        throw new PortableMcpError("The MCP server grant changed.");
      }

      const notes = describeSendReviews(rawList);
      const visibleTools = rawList
        .filter(isModelVisibleMcpTool)
        .map((tool) => toCachedTool(tool, notes.get(tool.name)));
      const rawTools = new Map(
        rawList.filter(isModelVisibleMcpTool).map((tool) => [tool.name, tool]),
      );
      this.#stateStore.saveCachedTools(id.plugin, id.server, toolsRev, visibleTools);

      let supportsEvents = sniffedSupportsEvents;
      let initialEvents: PortableMcpEventDescriptor[] = [];
      let initialEventsRevision: string | undefined;
      let eventsLoaded = false;
      if (supportsEvents) {
        try {
          const discovered = await fetchEventsCatalog(client, {
            timeoutMs: DEFAULT_EVENT_LIST_TIMEOUT_MS,
          });
          supportsEvents = discovered.supported;
          initialEvents = discovered.events;
          initialEventsRevision = discovered.eventsRevision;
          eventsLoaded = true;
          if (!this.#closed && this.#currentEpoch(id) === connectEpoch) {
            this.#eventCache?.saveCachedEvents(
              id.plugin,
              id.server,
              discovered.eventsRevision,
              discovered.events,
            );
          }
        } catch {
          // Non-fatal during connect so tool discovery still succeeds if events/list fails.
        }
      } else if (sniffedInitialize && !this.#closed && this.#currentEpoch(id) === connectEpoch) {
        const emptyRevision = computeEventsRevision([]);
        initialEventsRevision = emptyRevision;
        eventsLoaded = true;
        this.#eventCache?.saveCachedEvents(id.plugin, id.server, emptyRevision, []);
      }

      const conn: PooledConnection = {
        key: serverKey(id),
        id,
        grantId: pinned.id,
        transportRevision: pinned.transportRevision,
        toolsRevision: toolsRev,
        tools: visibleTools,
        rawTools,
        supportsEvents,
        eventsLoaded,
        ...(initialEventsRevision !== undefined && { eventsRevision: initialEventsRevision }),
        events: initialEvents,
        client,
        transport,
        ...(download && { download }),
        stagedCleanup: staged?.cleanup,
        calls: 0,
        cards: 0,
        closed: false,
        dirtyCatalog,
        actsAs,
        stuck: false,
      };
      this.#unended.add(conn);
      if (this.#closed || this.#currentEpoch(id) !== connectEpoch) {
        await this.#closeConnection(conn);
        throw new PortableMcpError(
          this.#closed ? "The MCP pool is closed." : "The MCP server connection was evicted.",
        );
      }
      this.#connections.set(conn.key, conn);
      this.#trust(conn);
      this.#signIns.set(conn.key, signInOf(conn));
      this.#touchIdleTimer(conn);
      return conn;
    } catch (error) {
      if (transport instanceof StreamableHTTPClientTransport) {
        await transport.terminateSession().catch(() => undefined);
      }
      await client.close().catch(() => undefined);
      await staged?.cleanup().catch(() => undefined);
      const unauthorized = signInNeeded(id, error);
      const cause = target.type === "stdio" ? undefined : unreachableBecause(error, true);
      if ((cause || unauthorized) && !this.#closed && this.#currentEpoch(id) === connectEpoch)
        this.noteReach(id, cause);
      if (unauthorized) throw unauthorized;
      if (error instanceof PortableMcpError) throw error;
      if (error instanceof OnePasswordError) {
        throw new PortableMcpError(error.message);
      }
      throw new PortableMcpError(
        `Could not connect to plugin MCP "${id.plugin}/${id.server}": ${cause ?? (error instanceof Error ? error.message : String(error))}`,
      );
    }
  }

  async #loadEventsOnConnection(
    id: PortableMcpServerId,
    conn: PooledConnection,
    options: { signal?: AbortSignal; timeoutMs?: number } = {},
  ): Promise<PortableMcpListEventsResult> {
    const timeoutMs = Math.min(
      MAX_CALL_TIMEOUT_MS,
      Math.max(1_000, options.timeoutMs ?? DEFAULT_EVENT_LIST_TIMEOUT_MS),
    );
    return this.#runEventRpc(
      id,
      conn,
      "events/list",
      async () => {
        const result = await fetchEventsCatalog(conn.client, {
          timeoutMs,
          signal: options.signal,
        });
        conn.supportsEvents = result.supported;
        conn.events = result.events;
        conn.eventsRevision = result.eventsRevision;
        conn.eventsLoaded = true;
        const latestGrant = this.#grants.get(id);
        if (
          !conn.closed &&
          latestGrant &&
          !latestGrant.invalidated &&
          latestGrant.id === conn.grantId
        ) {
          this.#eventCache?.saveCachedEvents(
            id.plugin,
            id.server,
            result.eventsRevision,
            result.events,
          );
        }
        return result;
      },
      { signal: options.signal },
    );
  }

  async #runEventRpc<T>(
    id: PortableMcpServerId,
    conn: PooledConnection,
    label: string,
    work: () => Promise<T>,
    options: { signal?: AbortSignal; secret?: string } = {},
  ): Promise<T> {
    try {
      return await this.#call(conn, work, options);
    } catch (error) {
      if (options.signal?.aborted) {
        throw new PortableMcpError(`MCP ${label} was aborted.`);
      }
      const unauthorized = signInNeeded(id, error);
      if (unauthorized) throw unauthorized;
      if (error instanceof PortableMcpError) throw error;
      if (error instanceof McpError) {
        throw new PortableMcpEventError(
          scrubEventErrorText(`Plugin MCP ${label} failed: ${error.message}`, options.secret),
          {
            rpcCode: error.code,
            rpcReason: extractRpcReason(error.data, options.secret),
          },
        );
      }
      throw new PortableMcpError(
        scrubEventErrorText(
          `Plugin MCP ${label} failed: ${error instanceof Error ? error.message : String(error)}`,
          options.secret,
        ),
      );
    }
  }

  async #resolveSecretsInRecord(
    id: PortableMcpServerId,
    record: Record<string, string>,
    kind: "headers" | "env",
  ): Promise<Record<string, string>> {
    const hasAny = Object.values(record).some(containsOnePasswordReference);
    if (!hasAny) return record;
    if (!this.#secretPlane) {
      throw new PortableMcpError(
        `Plugin MCP ${kind} contains an op:// secret reference, but 1Password secret resolution is not configured.`,
      );
    }
    const resolved: Record<string, string> = Object.create(null);
    for (const [key, rawValue] of Object.entries(record)) {
      if (!containsOnePasswordReference(rawValue)) {
        resolved[key] = rawValue;
        continue;
      }
      const { value: substituted } = await this.#secretPlane.resolvePluginString(
        rawValue,
        id,
        (secret) => {
          protectText(secret);
          this.#protectSecret?.(secret);
        },
      );
      if (kind === "headers") {
        try {
          validateHeaderValue(key, substituted);
        } catch {
          throw new PortableMcpError(
            `Resolved secret for header "${key}" contains invalid HTTP header characters.`,
          );
        }
      }
      resolved[key] = substituted;
    }
    return resolved;
  }

  #clearIdleTimer(conn: PooledConnection): void {
    if (conn.idleTimer) {
      clearTimeout(conn.idleTimer);
      conn.idleTimer = undefined;
    }
  }

  #touchIdleTimer(conn: PooledConnection): void {
    this.#clearIdleTimer(conn);
    if (conn.closed || this.#closed || conn.calls + conn.cards > 0) return;
    conn.idleTimer = setTimeout(() => {
      void this.#closeConnection(conn);
    }, this.#idleTtlMs);
    conn.idleTimer.unref?.();
  }

  /**
   * Takes a connection out of use and waits until nothing of it is in the way of the next one: a
   * program has to be gone. A remote server only has to be told, while the sign-in for that is still
   * there. Its answer changes nothing here and can take as long as a call may, so only closing the
   * pool waits for it.
   */
  async #closeConnection(conn: PooledConnection): Promise<void> {
    const ended = this.#end(conn);
    const { transport } = conn;
    await (transport instanceof CallHttpTransport ? Promise.race([ended, transport.left]) : ended);
  }

  /** Ends a connection. Ending it again waits for the same end, also when nobody else did. */
  #end(conn: PooledConnection): Promise<void> {
    conn.closed = true;
    return (conn.ending ??= this.#endConnection(conn).finally(() => this.#unended.delete(conn)));
  }

  async #endConnection(conn: PooledConnection): Promise<void> {
    if (conn.idleTimer) {
      clearTimeout(conn.idleTimer);
      conn.idleTimer = undefined;
    }
    if (this.#connections.get(conn.key) === conn) {
      this.#connections.delete(conn.key);
    }
    conn.doubt?.resolve();
    if (conn.transport instanceof StreamableHTTPClientTransport) {
      await conn.transport.terminateSession().catch(() => undefined);
    }
    await conn.client.close().catch(() => undefined);
    await conn.stagedCleanup?.().catch(() => undefined);
  }
}
