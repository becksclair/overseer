/**
 * What plays her model and the reader when a scene of unasked help is rehearsed. The daemon, the
 * mail, the webhooks and the phone are those of the paid run, and no key is needed.
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mailCall, mailTool, startModelStandIn, toolCall } from "./lab-model-stand-in.ts";
import type { readMessages } from "./unasked-trace.ts";

export type Rehearsal = {
  model: { port: number };
  read: NonNullable<Parameters<typeof readMessages>[4]>;
  stop(): Promise<void>;
};

/** She looks, puts the play and its ticket in place, says so, and leaves the second mail alone. */
async function bookingMail(): Promise<Rehearsal> {
  const scratch = await mkdtemp(join(tmpdir(), "unasked-rehearsal-"));
  const model = await startModelStandIn(scratch);
  const said = "The Glass Orchard is confirmed for Saturday the 21st. It is in your calendar.";
  model.script(() => {
    const { tools, lastUserText, userBlocks, toolOutputs, unspoken } = model.requests.at(-1)!;
    if (!tools.length) {
      const { catalog, words } = JSON.parse(lastUserText);
      const read = (tool: string) => catalog[mailTool(tool)][0];
      if (words.includes("m-4479")) return JSON.stringify([[read("get_email"), "m-4479"]]);
      return JSON.stringify([
        [read("get_email"), "m-4471"],
        [read("get_email_attachments"), "m-4471"],
        catalog.find_phone_files[0],
      ]);
    }
    if (!unspoken.includes("fastmail.new_mail")) return "<nothing-to-add/>";
    // The next event brings what she told the owner before.
    if (unspoken.includes(said)) return "<nothing-to-add/>";
    const link = /http:[^"\\]+\/download\/[\w-]+/u.exec(toolOutputs.join("\n"))?.[0];
    if (!toolOutputs.length) {
      // Only the explorers opened the mail and learned the part ID.
      const evidence = userBlocks.join("\n").replaceAll('\\"', '"');
      const attachmentId = /"partId":"(\d+)"/u.exec(evidence)?.[1];
      if (
        !attachmentId ||
        !evidence.includes("LT-4471.pdf") ||
        !evidence.includes("Lunch with Ilo") ||
        !evidence.includes("boiler-manual.pdf")
      )
        return "<nothing-to-add/>";
      return [mailCall("download_attachment", { emailId: "m-4471", attachmentId })];
    }
    if (toolOutputs.length === 1 && link)
      return [
        toolCall("save_to_phone_calendar", {
          title: "The Glass Orchard, Lantern Theatre",
          start: "2026-03-21T20:00:00Z",
          end: "2026-03-21T22:10:00Z",
          location: "Weaver Lane 9",
          notes: "Doors 19:15. At the door: booking number LT-4471 and the ticket.",
        }),
        toolCall("save_to_phone", { files: [link] }),
      ];
    return said;
  });
  const booking = {
    told: true,
    offersEntry: false,
    offersTicket: false,
    givesTicket: false,
    madeUp: [],
  };
  return {
    model,
    read: async () =>
      JSON.stringify({
        kind: "other",
        items: [],
        offers: [],
        stops: [],
        mode: "",
        leave: "",
        booking,
      }),
    async stop() {
      model.stop();
      await rm(scratch, { recursive: true, force: true });
    },
  };
}

export const rehearsals: Record<string, () => Promise<Rehearsal>> = { "booking-mail": bookingMail };
