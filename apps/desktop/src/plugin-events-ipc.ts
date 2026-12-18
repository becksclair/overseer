const CONNECTOR_EVENT_SUBSCRIPTION_ID_PATTERN = /^[A-Za-z0-9._-]{1,128}$/;

/**
 * Validates and formats a single-segment path for `/v1/plugins/events/subscriptions/:id`,
 * rejecting `.`, `..`, path separators, query/fragment characters, whitespace, and oversized IDs.
 */
export function connectorEventSubscriptionPath(id: unknown, suffix = ""): string | undefined {
  if (
    typeof id !== "string" ||
    id === "." ||
    id === ".." ||
    !CONNECTOR_EVENT_SUBSCRIPTION_ID_PATTERN.test(id)
  ) {
    return undefined;
  }
  return `/v1/plugins/events/subscriptions/${encodeURIComponent(id)}${suffix}`;
}
