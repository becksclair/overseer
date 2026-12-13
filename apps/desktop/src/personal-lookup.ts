import {
  CONTACT_LOOKUP_INSTRUCTION,
  DRIVE_LOOKUP_INSTRUCTION,
  contactNamePrefixSchema,
  type Provider,
} from "@overseer/protocol";
import { createDesktopCommand, type ControlIdentity } from "./desktop-state.ts";

// Imported drafts can open a dialog. Only its confirmation can authorize one lookup.
export function lookupCommand(text: string, local: boolean, hasFiles: boolean) {
  if (!/^\/(?:contact|drive)(?:\s|$)/u.test(text)) return;
  if (text !== "/contact" && text !== "/drive")
    throw new Error(
      text.startsWith("/drive")
        ? "Send /drive by itself. Only the configured Google Doc can be checked."
        : "Send /contact by itself, then enter the name separately.",
    );
  if (!local) throw new Error("This lookup requires the local desktop app.");
  if (hasFiles) throw new Error("Remove attachments before starting a lookup.");
  return text;
}

export function desktopLookup(owner: ControlIdentity, command: "/contact" | "/drive") {
  let used = false;
  return (
    prefix: string,
    current: ControlIdentity | undefined,
    taskId: string,
    provider: Provider,
  ) => {
    if (used || current !== owner)
      throw new Error(`The connection changed. Open ${command} again.`);
    const payload =
      command === "/drive"
        ? { instruction: DRIVE_LOOKUP_INSTRUCTION, driveLookup: true as const }
        : { instruction: CONTACT_LOOKUP_INSTRUCTION, contactNamePrefix: parsePrefix(prefix) };
    used = true;
    return {
      ...createDesktopCommand(owner, "TaskSteer", payload, taskId, provider),
      ingestionPolicy: "exclude" as const,
    };
  };
}

function parsePrefix(prefix: string) {
  const parsed = contactNamePrefixSchema.safeParse(prefix);
  if (!parsed.success) throw new Error(parsed.error.issues[0]!.message);
  return parsed.data;
}
