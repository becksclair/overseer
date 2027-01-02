import type { MacLocationResult } from "./mac-location.ts";

type MapResult = { status: "opened" } | MacLocationResult;
type SessionIdentity = { sessionId: string; connectionEpoch: number };

export type DesktopMapReply = SessionIdentity & {
  type: "phone.result";
  requestId: string;
  result: MapResult;
};

interface MacMapHost {
  systemVersion: string;
  getLocation(kind: "location" | "local_context"): Promise<MacLocationResult>;
  openExternal(url: string): Promise<void>;
  openAppleMaps(url: string): Promise<void>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

// Seven decimal places resolve about a centimetre and keep coordinates near zero in decimal form.
const coordinate = new Intl.NumberFormat("en-US", { useGrouping: false, maximumFractionDigits: 7 });

async function performAction(action: unknown, host: MacMapHost): Promise<MapResult> {
  if (!isRecord(action)) return { status: "unavailable", message: "Invalid desktop action." };
  if (action.kind === "location" || action.kind === "local_context")
    return host.getLocation(action.kind);
  if (action.kind === "open_link") {
    const url = typeof action.url === "string" && URL.parse(action.url);
    if (!url || !/^https?:$/u.test(url.protocol) || url.username || url.password)
      return {
        status: "unavailable",
        message: "Expected an HTTP or HTTPS link without credentials.",
      };
    await host.openExternal(url.href);
    return { status: "opened" };
  }
  const { latitude, longitude, mapsApp, googlePlaceId } = action;
  if (
    action.kind !== "walk_to" ||
    typeof latitude !== "number" ||
    !Number.isFinite(latitude) ||
    Math.abs(latitude) > 90 ||
    typeof longitude !== "number" ||
    !Number.isFinite(longitude) ||
    Math.abs(longitude) > 180 ||
    (mapsApp !== undefined && mapsApp !== "google" && mapsApp !== "apple")
  )
    return { status: "unavailable", message: "Invalid walking destination or maps app." };

  const destination = [latitude, longitude].map(coordinate.format).join(",");
  if (mapsApp === "apple") {
    // A coordinate alone can resolve to the neighboring street number in Apple Maps.
    const address = typeof action.address === "string" ? action.address.trim() : "";
    const [major = 0, minor = 0] = host.systemVersion.split(".").map(Number);
    const url = new URL("https://maps.apple.com");
    if (major > 15 || (major === 15 && minor >= 4)) {
      url.pathname = "/directions";
      url.searchParams.set("destination", address || destination);
      url.searchParams.set("mode", "walking");
    } else {
      url.searchParams.set("daddr", address || destination);
      url.searchParams.set("dirflg", "w");
    }
    await host.openAppleMaps(url.href);
  } else {
    const url = new URL("https://www.google.com/maps/dir/");
    url.searchParams.set("api", "1");
    url.searchParams.set("destination", destination);
    url.searchParams.set("travelmode", "walking");
    if (typeof googlePlaceId === "string" && googlePlaceId)
      url.searchParams.set("destination_place_id", googlePlaceId);
    await host.openExternal(url.href);
  }
  return { status: "opened" };
}

/** Handle daemon requests on the owning socket. Location permission can outlive that connection. */
export async function handleDesktopMapAction(
  frame: unknown,
  currentIdentity: () => SessionIdentity | undefined,
  host: MacMapHost,
  reply: (result: DesktopMapReply) => void,
): Promise<void> {
  const identity = currentIdentity();
  if (
    !identity ||
    !isRecord(frame) ||
    frame.type !== "phone.action" ||
    typeof frame.requestId !== "string" ||
    !frame.requestId ||
    identity.sessionId !== frame.sessionId ||
    identity.connectionEpoch !== frame.connectionEpoch
  )
    return;
  let result: MapResult;
  try {
    result = await performAction(frame.action, host);
  } catch {
    result = {
      status: "unavailable",
      message: "The desktop could not complete the requested action.",
    };
  }
  if (currentIdentity() === identity) {
    reply({
      type: "phone.result",
      requestId: frame.requestId,
      sessionId: identity.sessionId,
      connectionEpoch: identity.connectionEpoch,
      result,
    });
  }
}
