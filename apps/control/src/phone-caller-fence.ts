import {
  FENCE_NONCE_PATTERN,
  PHONE_CALLER_SOURCE,
  fence,
  fenceInstruction,
  generateFenceNonce,
} from "@overseer/brain-operator";

export { FENCE_NONCE_PATTERN, PHONE_CALLER_SOURCE };

/** Generates a per-generation 32-hex nonce using the same primitive as `BrainOperator`. */
export function generatePhoneCallerNonce(): string {
  return generateFenceNonce();
}

/**
 * Wraps a remote phone caller turn inside `<untrusted_data_<nonce> source="phone_caller">...</untrusted_data_<nonce>>`.
 *
 * Reuses `@overseer/brain-operator`'s `fence(...)` implementation so JSON serialization and `<` -> `\u003c`
 * escaping guarantee a caller speaking forged closing tags (`</untrusted_data_...>`) cannot escape the fence.
 */
export function fencePhoneCallerTurn(nonce: string, callerText: string): string {
  return fence(nonce, PHONE_CALLER_SOURCE, callerText);
}

/**
 * Returns the explicit system-prompt fence rule covering both tool outputs and `source="phone_caller"`.
 */
export function phoneCallerFenceInstruction(nonce: string): string {
  return fenceInstruction(nonce, { trustTier: "external_phone" });
}

/**
 * Verifies that `fenced` has a single valid `<untrusted_data_<nonce> source="phone_caller">` envelope
 * with no unescaped `<` characters inside its payload.
 */
export function isFencedPhoneCallerTurn(fenced: string, nonce: string): boolean {
  if (!FENCE_NONCE_PATTERN.test(nonce)) return false;
  const open = `<untrusted_data_${nonce} source="${PHONE_CALLER_SOURCE}">`;
  const close = `</untrusted_data_${nonce}>`;
  if (!fenced.startsWith(open) || !fenced.endsWith(close)) return false;
  const inner = fenced.slice(open.length, fenced.length - close.length);
  if (inner.includes("<")) return false;
  try {
    return typeof JSON.parse(inner) === "string";
  } catch {
    return false;
  }
}

/**
 * Per-generation stateful wrapper holding one 32-hex nonce for an `external_phone` call generation.
 */
export class PhoneCallerFence {
  readonly nonce: string;

  constructor(nonce: string = generatePhoneCallerNonce()) {
    if (!FENCE_NONCE_PATTERN.test(nonce)) {
      throw new Error("PhoneCallerFence nonce must be 32 lowercase hexadecimal characters");
    }
    this.nonce = nonce;
  }

  fenceTurn(callerText: string): string {
    return fencePhoneCallerTurn(this.nonce, callerText);
  }

  systemInstruction(): string {
    return phoneCallerFenceInstruction(this.nonce);
  }

  isValidEnvelope(fenced: string): boolean {
    return isFencedPhoneCallerTurn(fenced, this.nonce);
  }
}
