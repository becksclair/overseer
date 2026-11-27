import { execFile } from "node:child_process";
import { join } from "node:path";
import { promisify } from "node:util";
import { app } from "electron";

export type MacLocationResult =
  | { status: "location"; latitude: number; longitude: number; accuracyMeters?: number }
  | { status: "unavailable"; message: string };

export async function getMacLocation(): Promise<MacLocationResult> {
  const root = app.isPackaged
    ? join(process.resourcesPath, "..", "Helpers")
    : join(app.getAppPath(), "dist");
  const executable = join(root, "Overseer Location.app", "Contents", "MacOS", "Overseer Location");
  try {
    const { stdout } = await promisify(execFile)(executable, [], {
      timeout: 35_000,
      maxBuffer: 4096,
    });
    const result = JSON.parse(stdout);
    if (result.status === "unavailable" && typeof result.message === "string") return result;
    if (
      result.status === "location" &&
      Number.isFinite(result.latitude) &&
      Math.abs(result.latitude) <= 90 &&
      Number.isFinite(result.longitude) &&
      Math.abs(result.longitude) <= 180 &&
      Number.isFinite(result.accuracyMeters) &&
      result.accuracyMeters >= 0
    )
      return result;
  } catch {
    // Subprocess errors can include stdout. Never attach them to logs or tool results.
  }
  return { status: "unavailable", message: "Overseer could not obtain the Mac's location." };
}
