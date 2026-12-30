/**
 * What she wrote to the owner of her own accord: about work that ended, messages that came in or a
 * goal. Its ID says so, as no request stands behind it.
 */
export const isOwnPost = (eventId: string): boolean => eventId.startsWith("own-post:");

/**
 * Whether an event is left out of what the owner and she said to each other. `exclude` says what
 * memory may not keep, and for most events the conversation goes by it too. A post of her own is
 * different: the owner has read it, so she has to know of it, whatever it drew on. Whatever saves to
 * memory asks for the policy itself.
 */
export const IS_LEFT_OUT = (event: string) =>
  `(${event}.envelope_json ->> '$.ingestionPolicy' IS 'exclude'
    AND ${event}.event_id NOT GLOB 'own-post:*')`;
