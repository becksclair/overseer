import { androidDeviceListResponseSchema, type EnrolledAndroidDevice } from "@overseer/protocol";

export function activeDevices(body: unknown): EnrolledAndroidDevice[] {
  const result = androidDeviceListResponseSchema.safeParse(body);
  if (!result.success) throw new Error("Overseer couldn't read the device list. Try refreshing.");
  return result.data.devices
    .filter((device) => device.status === "active")
    .toSorted(
      (left, right) =>
        Date.parse(right.createdAt) - Date.parse(left.createdAt) ||
        right.deviceId.localeCompare(left.deviceId),
    );
}

export function newlyEnrolledDevice(
  devices: readonly EnrolledAndroidDevice[],
  previousIds: ReadonlySet<string>,
): EnrolledAndroidDevice | undefined {
  return devices.find((device) => !previousIds.has(device.deviceId));
}

export function secondsUntilExpiration(expiresAt: string, now = Date.now()): number {
  return Math.max(0, Math.ceil((Date.parse(expiresAt) - now) / 1_000));
}

export function shouldApplyDeviceListResponse(
  requestSequence: number,
  appliedSequence: number,
  activationGeneration: number,
  currentActivationGeneration: number,
): boolean {
  return activationGeneration === currentActivationGeneration && requestSequence > appliedSequence;
}
