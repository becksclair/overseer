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

const GENERIC_LINUX_APP_IDS = new Set([
  "electron",
  "electron-bin",
  "java",
  "javaw",
  "python",
  "python3",
  "wine",
  "wine64",
  "node",
  "nodejs",
  "nw",
  "nwjs",
  "qt",
  "gtk",
  "appimage",
  "appimagekit",
  "flatpak",
  "tauri",
  "webkit",
  "xdg-desktop-portal",
]);

function isGenericLinuxAppId(normalized: string): boolean {
  const lower = normalized.toLowerCase();
  return (
    GENERIC_LINUX_APP_IDS.has(lower) ||
    /^electron\d+$/u.test(lower) ||
    /^python\d+(?:\.\d+)*$/u.test(lower)
  );
}

/**
 * Picks the best normalized application ID for a Linux window.
 * Compositors such as KWin synthesize `app_id === window_id` when a window has no `.desktop`
 * entry, and generic toolkit runtimes (e.g. `electron`, `java`, `python3`) often mask the real
 * application in `wm_class`; prefer `wm_class` in those cases before falling back to `app_id`.
 */
export function resolveLinuxDesktopAppId(
  appId: string | null | undefined,
  wmClass: string | null | undefined,
  windowId?: string | null,
): string | undefined {
  const trimmedApp = typeof appId === "string" ? appId.trim() : "";
  const trimmedWindow = typeof windowId === "string" ? windowId.trim() : "";
  const syntheticAppId = Boolean(trimmedApp && trimmedWindow && trimmedApp === trimmedWindow);
  const primary = syntheticAppId ? undefined : normalizeDesktopAppId(trimmedApp);
  const fallback = normalizeDesktopAppId(wmClass);
  if (primary && !isGenericLinuxAppId(primary)) return primary;
  return fallback ?? primary ?? normalizeDesktopAppId(trimmedApp);
}

/**
 * Returns every distinct normalized identity candidate for a Linux window (`app_id` and
 * `wm_class`), ordered with `resolveLinuxDesktopAppId()` first. Policy checks should inspect all
 * candidates so a generic or wrapper compositor `app_id` cannot mask a denied `wm_class` (or vice
 * versa).
 */
export function linuxDesktopAppIdCandidates(
  appId: string | null | undefined,
  wmClass: string | null | undefined,
  windowId?: string | null,
): string[] {
  const trimmedApp = typeof appId === "string" ? appId.trim() : "";
  const trimmedWindow = typeof windowId === "string" ? windowId.trim() : "";
  const syntheticAppId = Boolean(trimmedApp && trimmedWindow && trimmedApp === trimmedWindow);
  const resolved = resolveLinuxDesktopAppId(appId, wmClass, windowId);
  const rawCandidates = [
    resolved,
    syntheticAppId ? undefined : normalizeDesktopAppId(trimmedApp),
    normalizeDesktopAppId(wmClass),
  ];
  const result: string[] = [];
  const seen = new Set<string>();
  for (const candidate of rawCandidates) {
    if (!candidate) continue;
    const key = candidate.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(candidate);
  }
  return result;
}

const APPIMAGE_PREFIX = /^appimagekit[_-][0-9a-f]+[-_](.+)$/u;

/**
 * Matches a desktop bundle/app ID against a lowercase policy set, covering exact matches, dotted
 * sub-bundles (`prefix.foo`), Ubuntu Snap underscore IDs (`prefix_foo`), hyphenated channel IDs
 * (`prefix-stable`, `prefix-beta`), and sandboxed Linux prefixes (`snap.<name>`, `flatpak.<id>`,
 * `appimagekit_<hash>-<name>`).
 */
export function matchesDesktopBundle(bundleId: string, prefixes: ReadonlySet<string>): boolean {
  const lower = bundleId.trim().toLowerCase();
  if (!lower) return false;
  const forms = [lower];
  if (lower.startsWith("snap.")) {
    const rest = lower.slice("snap.".length);
    if (rest) forms.push(rest);
  } else if (lower.startsWith("flatpak.")) {
    const rest = lower.slice("flatpak.".length);
    if (rest) forms.push(rest);
  }
  const appImageMatch = APPIMAGE_PREFIX.exec(lower);
  if (appImageMatch?.[1]) forms.push(appImageMatch[1]);

  for (const form of forms) {
    if (prefixes.has(form)) return true;
    for (const prefix of prefixes) {
      if (
        form.startsWith(`${prefix}.`) ||
        form.startsWith(`${prefix}_`) ||
        form.startsWith(`${prefix}-`)
      ) {
        return true;
      }
    }
  }
  return false;
}
