import compatibilityData from "../compatibility/electron.json" with { type: "json" };
import type { CompatibilityTier } from "./runtime.ts";

export interface CompatibilityFile {
  schemaVersion: 1;
  platform: "linux";
  arch: "x64";
  session: "wayland";
  electronVersions: string[];
  verifiedElectronVersions: string[];
  minimumElectronMajor: number;
  minimumNapiVersion: number;
  minimumGlibc: string | null;
}

export type RuntimeCompatibilityCheck =
  | {
      supported: true;
      compatibilityTier: CompatibilityTier;
      electronVersion: string;
      electronMajor: number;
      napiVersion: number;
    }
  | {
      supported: false;
      compatibilityTier: null;
      reason: string;
    };

export interface RuntimeEnvironment {
  platform?: NodeJS.Platform | string;
  arch?: string;
  env?: NodeJS.ProcessEnv;
  versions?: Partial<NodeJS.ProcessVersions>;
}

const SEMVER_PATTERN =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;

export function loadCompatibility(): CompatibilityFile {
  const file = compatibilityData as CompatibilityFile;
  return {
    ...file,
    electronVersions: [...file.electronVersions],
    verifiedElectronVersions: [...file.verifiedElectronVersions],
  };
}

export function parseElectronMajor(version: string): number | null {
  const match = SEMVER_PATTERN.exec(version);
  if (!match) return null;
  const major = Number(match[1]);
  return Number.isSafeInteger(major) ? major : null;
}

export function parseNapiVersion(rawVersion: string | undefined): number | null {
  if (typeof rawVersion !== "string") return null;
  const trimmed = rawVersion.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const parsed = Number(trimmed);
  return Number.isSafeInteger(parsed) ? parsed : null;
}

export function evaluateRuntimeCompatibility(
  compatibility: CompatibilityFile = loadCompatibility(),
  runtimeEnv: RuntimeEnvironment = {},
): RuntimeCompatibilityCheck {
  const platform = runtimeEnv.platform ?? process.platform;
  const arch = runtimeEnv.arch ?? process.arch;
  const env = runtimeEnv.env ?? process.env;
  const versions = runtimeEnv.versions ?? process.versions;

  if (platform !== compatibility.platform) {
    return {
      supported: false,
      compatibilityTier: null,
      reason: `platform ${platform} is not supported`,
    };
  }
  if (arch !== compatibility.arch) {
    return {
      supported: false,
      compatibilityTier: null,
      reason: `architecture ${arch} is not supported`,
    };
  }
  if (!env.WAYLAND_DISPLAY || env.XDG_SESSION_TYPE === "x11") {
    return {
      supported: false,
      compatibilityTier: null,
      reason: "native Wayland session is required",
    };
  }

  const electronVersion = versions.electron ?? "";
  const electronMajor = parseElectronMajor(electronVersion);
  if (electronMajor === null) {
    return {
      supported: false,
      compatibilityTier: null,
      reason: `Electron ${electronVersion || "unknown"} is not a valid semver`,
    };
  }
  if (electronMajor < compatibility.minimumElectronMajor) {
    return {
      supported: false,
      compatibilityTier: null,
      reason: `Electron ${electronVersion} is below minimum major ${compatibility.minimumElectronMajor}`,
    };
  }

  const rawNapi = versions.napi;
  const napiVersion = parseNapiVersion(rawNapi);
  if (napiVersion === null || napiVersion < compatibility.minimumNapiVersion) {
    return {
      supported: false,
      compatibilityTier: null,
      reason: `N-API version ${rawNapi ?? "unknown"} is below minimum ${compatibility.minimumNapiVersion}`,
    };
  }

  const verifiedVersions = compatibility.verifiedElectronVersions ?? compatibility.electronVersions;
  const isVerified = verifiedVersions.includes(electronVersion);
  if (env.EWC_STRICT_ELECTRON_ALLOWLIST === "1" && !isVerified) {
    return {
      supported: false,
      compatibilityTier: null,
      reason: `Electron ${electronVersion} is not in verifiedElectronVersions (EWC_STRICT_ELECTRON_ALLOWLIST=1)`,
    };
  }

  return {
    supported: true,
    compatibilityTier: isVerified ? "verified" : "abi-probed",
    electronVersion,
    electronMajor,
    napiVersion,
  };
}
