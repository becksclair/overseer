type Result =
  | { available: true; body: unknown }
  | { available: false; reason: string; status?: number };

/**
 * The daemon's answer to a read of the conversation. If the daemon refused it, the error has a
 * `code` like `HTTP_409`, which tells a position that is gone from a daemon that is out of reach.
 */
export async function readAnswer<T>(
  read: Promise<Result>,
  schema: { parse(input: unknown): T },
): Promise<T> {
  const result = await read;
  if (result.available) return schema.parse(result.body);
  const { reason, status } = result;
  throw Object.assign(new Error(reason), status !== undefined && { code: `HTTP_${status}` });
}
