import { timingSafeEqual } from "node:crypto";
import type { AuthPrincipal } from "./service.ts";

function bearerMatches(request: Request, expected: string): boolean {
  const supplied = request.headers.get("authorization")?.replace(/^Bearer\s+/i, "") ?? "";
  const actualBytes = Buffer.from(supplied);
  const expectedBytes = Buffer.from(expected);
  return actualBytes.length === expectedBytes.length && timingSafeEqual(actualBytes, expectedBytes);
}

export function controlAdmin(
  request: Request,
  token: string,
  localInstance?: string,
): AuthPrincipal | undefined {
  if (!bearerMatches(request, token)) return;
  return localInstance && request.headers.get("X-Overseer-Desktop-Instance") === localInstance
    ? { kind: "admin", ownedDesktop: true }
    : { kind: "admin" };
}
