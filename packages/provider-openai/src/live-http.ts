export const OPENAI_LIVE_MODEL = "gpt-live-1.2";
const OPENAI_DEFAULT_BASE_URL = "https://api.openai.com";
export const LIVE_SESSION_ID_PATTERN = /^[A-Za-z0-9_-]{1,256}$/;

const MAX_SDP_CHARS = 1_000_000;
const ESCAPED_NEWLINE_PATTERN = /\\r\\n|\\n|\\r/g;
const SDP_LINE_PATTERN = /^[a-z]=.*$/gim;
const INLINE_SDP_PATTERN =
  /(^|[\s"'`({[:;,])(?:v=0(?=$|[\s"'`,;)}\]])|c=IN\s+IP[46]\s+[^\s"'`,;)}\]]+|o=\S+\s+\d+\s+\d+\s+IN\s+IP[46]\s+[^\s"'`,;)}\]]+|a=(?:ice-pwd|ice-ufrag|fingerprint|candidate)[^\r\n"'`}\]]*)/gi;
const SECRET_PATTERN =
  /\b(?:Bearer\s+[A-Za-z0-9._~+/-]+=*(?![A-Za-z0-9._~+/=-])|(?:sk-|ek_)[A-Za-z0-9_-]{8,}(?![A-Za-z0-9_-]))/gi;

export function normalizeOpenAiBaseUrl(baseUrl?: string): string {
  return (baseUrl?.trim() || OPENAI_DEFAULT_BASE_URL).replace(/\/+$/, "");
}

/** Builds the sideband attach WebSocket URL for a Live session. */
export function buildLiveSidebandUrl(
  providerSessionId: string,
  baseUrl: string = OPENAI_DEFAULT_BASE_URL,
): string {
  const sessionId = providerSessionId.trim();
  if (!LIVE_SESSION_ID_PATTERN.test(sessionId)) throw new Error("Invalid provider session id");
  const normalized = normalizeOpenAiBaseUrl(baseUrl);
  let wsOrigin: string;
  if (normalized.startsWith("https://")) {
    wsOrigin = `wss://${normalized.slice("https://".length)}`;
  } else if (normalized.startsWith("http://")) {
    wsOrigin = `ws://${normalized.slice("http://".length)}`;
  } else if (normalized.startsWith("wss://") || normalized.startsWith("ws://")) {
    wsOrigin = normalized;
  } else {
    throw new Error("Invalid OpenAI base URL scheme for sideband attachment");
  }
  return `${wsOrigin}/v1/live/sessions/${encodeURIComponent(sessionId)}/attach`;
}

/** Redacts credentials, tokens, and raw SDP payloads before placing text in logs or errors. */
export function sanitizeLiveDetail(detail: string, extraSecrets: readonly string[] = []): string {
  let sanitized = detail.replace(SECRET_PATTERN, "[redacted-secret]");
  for (const secret of extraSecrets) {
    if (secret.length >= 6) {
      sanitized = sanitized.split(secret).join("[redacted-secret]");
    }
  }
  sanitized = sanitized.replace(ESCAPED_NEWLINE_PATTERN, "\n");
  sanitized = sanitized.replace(SDP_LINE_PATTERN, "[redacted-sdp]");
  sanitized = sanitized.replace(INLINE_SDP_PATTERN, "$1[redacted-sdp]");
  sanitized = sanitized.replace(/\s+/g, " ").trim();
  if (sanitized.length > 240) {
    sanitized = `${sanitized.slice(0, 237)}...`;
  }
  return sanitized;
}

export function isValidWebRtcSdp(sdp: unknown): sdp is string {
  if (typeof sdp !== "string") return false;
  if (sdp.length === 0 || sdp.length > MAX_SDP_CHARS) return false;
  return sdp.startsWith("v=0\r\n") || sdp.startsWith("v=0\n") || sdp === "v=0";
}
