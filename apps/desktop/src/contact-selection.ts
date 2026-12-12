import {
  CONTACT_LOOKUP_INSTRUCTION,
  contactNamePrefixSchema,
  type Provider,
} from "@overseer/protocol";
import { createDesktopCommand, type ControlIdentity } from "./desktop-state.ts";

// The composer accepts imported drafts. It can open an empty dialog, never supply a name.
export function opensContactDialog(text: string, local: boolean, hasFiles: boolean) {
  if (!/^\/contact(?:\s|$)/u.test(text)) return false;
  if (text !== "/contact")
    throw new Error("Send /contact by itself, then enter the name separately.");
  if (!local) throw new Error("Contact lookup requires the local desktop app.");
  if (hasFiles) throw new Error("Remove attachments before looking up a contact.");
  return true;
}

export function contactSelection(owner: ControlIdentity) {
  let used = false;
  return (
    prefix: string,
    current: ControlIdentity | undefined,
    taskId: string,
    provider: Provider,
  ) => {
    if (used || current !== owner) throw new Error("The connection changed. Open /contact again.");
    const parsed = contactNamePrefixSchema.safeParse(prefix);
    if (!parsed.success) throw new Error(parsed.error.issues[0]!.message);
    used = true;
    const command = createDesktopCommand(
      owner,
      "TaskSteer",
      {
        instruction: CONTACT_LOOKUP_INSTRUCTION,
        contactNamePrefix: parsed.data,
      },
      taskId,
      provider,
    );
    return { ...command, ingestionPolicy: "exclude" as const };
  };
}
