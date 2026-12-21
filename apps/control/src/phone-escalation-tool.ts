import { randomUUID } from "node:crypto";
import type { OperatorToolBinding } from "@overseer/operator-contract";
import { z } from "zod";
import { OUTBOUND_OWNER_ESCALATION_TOOL_NAME } from "./external-phone-policy.ts";
import {
  applyAsyncScrubber,
  scrubPersonalData,
  type AsyncPersonalDataScrubber,
  type PersonalDataScrubOptions,
} from "./personal-data-scrubber.ts";

export const escalateToOwnerToolName = OUTBOUND_OWNER_ESCALATION_TOOL_NAME;

const loneSurrogate = /\p{Surrogate}/u;

const boundedText = (max: number) =>
  z
    .string()
    .trim()
    .min(1)
    .max(max)
    .refine((value) => !loneSurrogate.test(value) && !value.includes("\0"));

export const escalateToOwnerUrgencySchema = z.enum(["low", "normal", "high"]);
export type EscalateToOwnerUrgency = z.infer<typeof escalateToOwnerUrgencySchema>;

export const escalateToOwnerArgsSchema = z.strictObject({
  summary: boundedText(500),
  question: boundedText(500),
  urgency: escalateToOwnerUrgencySchema.optional(),
});

export type OwnerPhoneEscalation = Readonly<{
  escalationId: string;
  sessionId: string;
  summary: string;
  question: string;
  urgency: EscalateToOwnerUrgency;
  createdAt: string;
}>;

export type OwnerPhoneEscalationResult = {
  delivered?: boolean;
  channel?: string;
  status?: "delivered" | "queued" | "recorded";
  note?: string;
};

export type OwnerPhoneEscalationHandler = (
  escalation: OwnerPhoneEscalation,
) => void | OwnerPhoneEscalationResult | Promise<void | OwnerPhoneEscalationResult>;

export type BindOwnerEscalationToolOptions = {
  sessionId: string;
  isAuthorized: () => boolean;
  onEscalate: OwnerPhoneEscalationHandler;
  extraSecrets?: PersonalDataScrubOptions["extraSecrets"];
  extraScrubber?: PersonalDataScrubOptions["extraScrubber"];
  asyncScrubber?: AsyncPersonalDataScrubber;
  now?: () => Date;
};

const stale = {
  kind: "denied",
  reason: "Owner escalation tool is no longer active.",
} as const;
const invalid = {
  kind: "denied",
  reason: "Invalid escalate_to_owner arguments.",
} as const;
const unavailable = {
  kind: "unavailable",
  reason: "Could not deliver the escalation to the owner right now.",
} as const;

async function cleanField(
  raw: string,
  options: Pick<BindOwnerEscalationToolOptions, "extraSecrets" | "extraScrubber" | "asyncScrubber">,
): Promise<string> {
  const syncScrubbed = scrubPersonalData(raw, {
    extraSecrets: options.extraSecrets,
    extraScrubber: options.extraScrubber,
  });
  const asyncScrubbed = await applyAsyncScrubber(syncScrubbed, options.asyncScrubber);
  return asyncScrubbed.replace(/[\r\n\t\p{Cc}]+/gu, " ").trim();
}

/**
 * Outbound-errand escalation tool allowing the assistant to ask Bex a bounded question mid-call
 * (for example when a shop/venue asks for an unapproved spend or missing preference).
 *
 * Gated by `ExternalPhoneToolPolicy` so it is ONLY exposed in `external_public` sessions where
 * `allowOwnerEscalation === true` (never inbound cold calls or `owner_locked` calls).
 */
export function bindOwnerEscalationTool(
  options: BindOwnerEscalationToolOptions,
): OperatorToolBinding {
  const now = options.now ?? (() => new Date());

  return {
    tools: [
      {
        name: escalateToOwnerToolName,
        description:
          "Escalate a concrete decision or missing critical detail to Bex during an outbound errand call " +
          "(for example an unexpected fee, deposit, alternative slot, or missing preference). " +
          "Provide a concise summary of what happened and the specific question for Bex.",
        inputSchema: escalateToOwnerArgsSchema,
        validateRawArguments: true as const,
      },
    ],
    async invoke(name, rawArgs, { signal }) {
      const current = () => !signal?.aborted && options.isAuthorized() === true;
      if (!current()) return stale;
      if (name !== escalateToOwnerToolName) return invalid;
      const parsed = escalateToOwnerArgsSchema.safeParse(rawArgs);
      if (!parsed.success) return invalid;

      const summary = await cleanField(parsed.data.summary, options);
      const question = await cleanField(parsed.data.question, options);
      if (!current()) return stale;
      if (!summary || !question) return invalid;

      const urgency: EscalateToOwnerUrgency = parsed.data.urgency ?? "normal";
      const escalation: OwnerPhoneEscalation = {
        escalationId: `esc_${randomUUID()}`,
        sessionId: options.sessionId,
        summary,
        question,
        urgency,
        createdAt: now().toISOString(),
      };

      try {
        const delivery = await options.onEscalate(escalation);
        if (!current()) return stale;
        const delivered = delivery?.delivered === true;
        const status = delivery?.status ?? (delivered ? "delivered" : "queued");
        const note =
          delivery?.note ??
          (!delivered
            ? "No live owner notification channel delivered this escalation yet; do not tell the caller that Bex has been notified."
            : undefined);
        return {
          kind: "untrusted",
          source: "owner_escalation",
          data: {
            escalationId: escalation.escalationId,
            urgency: escalation.urgency,
            delivered,
            ...(delivery?.channel ? { channel: delivery.channel } : {}),
            status,
            ...(delivery?.channel !== "standing_policy"
              ? {
                  decision: "pending",
                  guidance:
                    "The venue is on the line. Delivery is not approval. Never read the private question or calendar to them. Leave the offer unaccepted and end the call if there is no immediate owner decision.",
                }
              : {}),
            ...(note ? { note } : {}),
          },
        } as const;
      } catch {
        return current() ? unavailable : stale;
      }
    },
  };
}
