/**
 * Everything that the app sends over the control connection. The native halves let only these
 * pass, so each has to be in `COMMAND_TYPES` of `SecureCredentialPlugin.java` and in `commands` of
 * `Control.swift` as well.
 */
export const CONTROL_MESSAGES = [
  "ClientAck",
  "TaskSteer",
  "TaskCancel",
  "ApprovalRespond",
  "DraftRespond",
  "DraftEdit",
  "QuestionRespond",
  "SessionRelease",
  "SessionReset",
  "HistoryDeleteSession",
  "HistoryDeleteAll",
  "analysis-mode.set",
  "analysis-mode.select",
  "analysis-mode.action",
  "phone_inbox.request",
  "phone_line.active_call.get",
  "phone_line.active_call.whisper",
  "phone_line.active_call.hangup",
  "phone_line.active_call.take_over",
  "btw.ask",
  "btw.cancel",
  "approval.file.request",
  "session.call.brief",
  "conversation.seen",
  "conversation.answer",
  "conversation.attention",
  "scene.here",
  "client.delivery.read",
  "client.delivery.ack",
  "client.late_outcome.retrieve",
  "client.command.lookup",
  "client.live_video.stats",
] as const;

export type ControlMessage = { type: (typeof CONTROL_MESSAGES)[number] };
