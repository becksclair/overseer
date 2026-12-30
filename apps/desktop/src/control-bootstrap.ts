import { conversationLegSchema, type ConversationLeg } from "@overseer/protocol";

/** What the window says about the leg that its connection is for. */
export type ControlBootstrap = ConversationLeg & {
  clientId: string;
  /** Only to change this leg or to ask about it. The conversation does not go on in it. */
  visit?: true;
};

export function readBootstrap(request: unknown): ControlBootstrap | undefined {
  const leg = conversationLegSchema.safeParse(request);
  if (!leg.success) return;
  const { clientId, visit } = request as { clientId?: unknown; visit?: unknown };
  if (typeof clientId !== "string" || !clientId) return;
  if (visit !== undefined && visit !== true) return;
  return { ...leg.data, clientId, ...(visit ? { visit } : {}) };
}

/** What the window can show. The daemon sends nothing that is not in here. */
const SHOWS = {
  actionApprovalCards: 1,
  pluginApprovalCards: 1,
  messageApprovalCards: 1,
  chatApprovalCards: 1,
  chatRepeatWarnings: 1,
  messageApprovalReasons: 1,
  longApprovalCards: 1,
  approvalCardLanguage: 1,
  approvalFilePreviews: 2,
  draftCards: 1,
  reminderPauseCards: 1,
  reminderCreateCards: 1,
  reminderMoveCards: 1,
  // Those of the owner's other devices.
  conversationCards: 1,
} as const;

/** The first message of the connection, apart from what this computer can do. */
export const bootstrapFrame = ({ mode, clientId: _clientId, ...leg }: ControlBootstrap) => ({
  type: mode,
  owner: "desktop" as const,
  ...leg,
  ...SHOWS,
});
