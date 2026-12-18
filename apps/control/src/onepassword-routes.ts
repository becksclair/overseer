import { onePasswordSettingsUpdateSchema } from "@overseer/protocol";
import { OnePasswordError, type OnePasswordSecretPlane } from "./onepassword-secrets.ts";

const MAX_ONEPASSWORD_BODY_BYTES = 16_384;

const json = (value: unknown, status = 200) => Response.json(value, { status });
const errorResponse = (code: string, message: string, status = 400) =>
  json({ error: { code, message } }, status);

async function readBoundedText(request: Request, maxBytes: number): Promise<string> {
  const declared = request.headers.get("content-length");
  if (declared !== null && Number(declared) > maxBytes) {
    await request.body?.cancel().catch(() => undefined);
    throw new OnePasswordError("config_invalid", "Request body is too large.", 413);
  }
  const reader = request.body?.getReader();
  if (!reader) return "";
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel("Request body is too large").catch(() => undefined);
        throw new OnePasswordError("config_invalid", "Request body is too large.", 413);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const combined = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder("utf-8", { fatal: true }).decode(combined);
}

export type OnePasswordRouteOptions = {
  isAdmin: boolean;
  onSettingsChanged?: () => void | Promise<void>;
};

/**
 * Self-contained HTTP route handler for `/v1/settings/onepassword` and `/v1/settings/onepassword/test`.
 * Never echoes the raw Service Account token in any response or error payload.
 */
export async function handleOnePasswordRoute(
  request: Request,
  url: URL,
  plane: OnePasswordSecretPlane | undefined,
  options: OnePasswordRouteOptions,
): Promise<Response | undefined> {
  const isSettings = url.pathname === "/v1/settings/onepassword";
  const isTest = url.pathname === "/v1/settings/onepassword/test";
  if (!isSettings && !isTest) return undefined;

  if (!plane) {
    return errorResponse("unavailable", "1Password settings are unavailable.", 503);
  }

  try {
    if (isSettings && request.method === "GET") {
      return json(await plane.snapshot());
    }

    if (isSettings && request.method === "PUT") {
      if (!options.isAdmin) {
        return errorResponse(
          "forbidden",
          "Updating 1Password settings requires admin authorization.",
          403,
        );
      }
      let raw: unknown;
      try {
        raw = JSON.parse(await readBoundedText(request, MAX_ONEPASSWORD_BODY_BYTES));
      } catch (error) {
        if (error instanceof OnePasswordError) {
          return errorResponse(error.code, error.message, error.status);
        }
        return errorResponse("invalid_request", "Invalid 1Password settings payload.", 400);
      }
      const parsed = onePasswordSettingsUpdateSchema.safeParse(raw);
      if (!parsed.success) {
        return errorResponse(
          "invalid_request",
          parsed.error.issues.map((issue) => issue.message).join("; ") ||
            "Invalid 1Password settings payload.",
          400,
        );
      }
      const updated = await plane.updateSettings(parsed.data);
      await options.onSettingsChanged?.();
      return json(updated);
    }

    if (isTest && request.method === "POST") {
      if (!options.isAdmin) {
        return errorResponse(
          "forbidden",
          "Testing 1Password connections requires admin authorization.",
          403,
        );
      }
      return json(await plane.testConnection());
    }

    return errorResponse("method_not_allowed", "Unsupported 1Password settings request.", 405);
  } catch (error) {
    if (error instanceof OnePasswordError) {
      return errorResponse(error.code, error.message, error.status);
    }
    return errorResponse("unavailable", "1Password settings operation failed.", 500);
  }
}
