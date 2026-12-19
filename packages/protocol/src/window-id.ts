import { createHash } from "node:crypto";

const DECIMAL_UINT32 = /^[1-9]\d{0,9}$/;
const HEX_UINT32 = /^0x[0-9a-fA-F]{1,8}$/;
const MAX_UINT32 = 4_294_967_295;
const VALID_BUNDLE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,254}$/;

/**
 * Maps a native desktop window identifier to a stable positive uint32.
 * Numeric macOS CGWindowIDs and positive X11 hex IDs keep their numeric value;
 * opaque Linux Wayland/compositor IDs (e.g. `kwin:{uuid}`) hash deterministically.
 */
export function stableDesktopWindowId(raw: string): number | undefined {
  const trimmed = raw.trim();
  if (!trimmed || /^0+$/u.test(trimmed) || /[\p{Cc}\p{Zl}\p{Zp}]/u.test(trimmed)) return undefined;
  if (DECIMAL_UINT32.test(trimmed)) {
    const value = Number(trimmed);
    return value >= 1 && value <= MAX_UINT32 ? value : undefined;
  }
  if (HEX_UINT32.test(trimmed)) {
    const value = Number.parseInt(trimmed.slice(2), 16);
    return value >= 1 && value <= MAX_UINT32 ? value : undefined;
  }
  const digest = createHash("sha256").update(trimmed).digest();
  const value = digest.readUInt32BE(0);
  return value === 0 ? 1 : value;
}

/**
 * Normalizes a Linux desktop `app_id` or `wm_class` into a safe `windowBundleIdSchema` value
 * (stripping `.desktop` suffixes and replacing disallowed separators). Returns `undefined` when
 * no safe identifier can be derived.
 */
export function normalizeDesktopAppId(raw: string | null | undefined): string | undefined {
  if (typeof raw !== "string") return undefined;
  let value = raw.trim();
  if (!value) return undefined;
  if (value.toLowerCase().endsWith(".desktop")) value = value.slice(0, -".desktop".length);
  value = value
    .replace(/[^A-Za-z0-9._-]+/g, ".")
    .replace(/\.{2,}/g, ".")
    .replace(/^[._-]+|[.]+$/g, "")
    .slice(0, 255)
    .replace(/\.+$/g, "");
  if (!value || !VALID_BUNDLE_ID.test(value) || value.endsWith(".") || value.includes(".."))
    return undefined;
  return value;
}

/**
 * Picks the best normalized application ID for a Linux window.
 * Compositors such as KWin synthesize `app_id === window_id` when a window has no `.desktop`
 * entry; prefer `wm_class` in that case before falling back to `app_id`.
 */
export function resolveLinuxDesktopAppId(
  appId: string | null | undefined,
  wmClass: string | null | undefined,
  windowId?: string | null,
): string | undefined {
  const trimmedApp = typeof appId === "string" ? appId.trim() : "";
  const trimmedWindow = typeof windowId === "string" ? windowId.trim() : "";
  const syntheticAppId = Boolean(trimmedApp && trimmedWindow && trimmedApp === trimmedWindow);
  if (!syntheticAppId) {
    const primary = normalizeDesktopAppId(trimmedApp);
    if (primary) return primary;
  }
  return normalizeDesktopAppId(wmClass) ?? normalizeDesktopAppId(trimmedApp);
}
