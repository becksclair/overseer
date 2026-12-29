import type { LateBackground, OperatorToolBinding } from "@overseer/operator-contract";
import { joinSources } from "@overseer/protocol";
import type { AskedOn, OpenWork } from "@overseer/provider-openai";
import { z } from "zod";
import { drawsOnOutside } from "./said-elsewhere.ts";

/*
 * What the owner types goes to the thread of the chat, also while another thread works for them, as
 * for a call that is up. Only the model can tell that a message is about that work. So it is told
 * what is under way there, and can pass the message on or stop the work.
 */

const work_id = z.string().trim().min(1).max(256).describe("Its work_id in that list.");

export const addToOtherWorkTool = {
  name: "add_to_other_work",
  description:
    "Pass the message that the owner just gave you on to work of theirs that runs outside this " +
    "thread, such as what they asked for on a call. For a message that corrects, changes or adds to " +
    "that work, or answers what it asks. The work gets the message word for word and nothing else from this thread. Files " +
    "that came with it do not go along. Such work is listed with the message.",
  inputSchema: z.strictObject({ work_id }),
  validateRawArguments: true,
} as const;

export const stopOtherWorkTool = {
  name: "stop_other_work",
  description:
    "Stop work of the owner's that runs outside this thread, with its helpers, when they want it " +
    "stopped. What it has done until then stays done. Such work is listed with the message.",
  inputSchema: z.strictObject({ work_id }),
  validateRawArguments: true,
} as const;

export const otherWorkTools = [addToOtherWorkTool, stopOtherWorkTool] as const;

/** What the thread of an owner request can do with the work outside of it. */
export type OtherWork = {
  add(workId: string): Promise<OtherWorkResult>;
  stop(workId: string): Promise<OtherWorkResult>;
};
export type OtherWorkResult =
  | {
      status: "added" | "kept" | "on_its_way" | "stopped" | "stop_requested" | "unconfirmed";
      note: string;
    }
  | { kind: "denied"; reason: string };

/** Why the tools did nothing, for the model. */
export const nothingDone = (why: string): OtherWorkResult => ({
  kind: "denied",
  reason: `Nothing was done. ${why}`,
});

export function bindOtherWorkTools(
  { add, stop }: OtherWork,
  isCurrent: () => boolean,
): OperatorToolBinding {
  return {
    tools: [...otherWorkTools],
    async invoke(name, args) {
      const tool = otherWorkTools.find((each) => each.name === name);
      const input = tool?.inputSchema.safeParse(args);
      if (!input?.success)
        return nothingDone(input ? z.prettifyError(input.error) : "There is no such tool.");
      if (!isCurrent()) return nothingDone("This request is over.");
      return (tool === addToOtherWorkTool ? add : stop)(input.data.work_id);
    },
  };
}

/** Work that has an ID, with what an owner request may know of it. */
type Listed = Pick<OpenWork, "what" | "state" | "by" | "sources"> & {
  id: string;
  /** The call that it was asked for on, if any. */
  call?: "up" | "over" | undefined;
  askedOn?: AskedOn | undefined;
  takesAdditions: boolean;
  /** What it needs to know from the owner before it goes on. */
  asks?: string;
};

/** What runs outside the thread of an owner request, for its prompt, if anything does. */
export function describeOtherWork(works: readonly Listed[]): LateBackground | undefined {
  if (!works.length) return;
  const sources = joinSources(
    works.flatMap(({ what, sources: own, askedOn }) =>
      what === undefined ? [] : [own, askedOn ? [{ kind: "session" as const }] : []],
    ),
  );
  const lines = works.map(({ id, what, by, state, call, askedOn, takesAdditions, asks }) =>
    JSON.stringify({
      work_id: id,
      ...(what === undefined ? { request: "not shown here" } : { request: what }),
      ...(by === "helper" && { by: "a helper whose request has ended" }),
      ...(call && { asked_for: call === "up" ? "on the call that is up now" : "on a call" }),
      ...(askedOn && { on_device: askedOn.name ?? askedOn.kind ?? "another one" }),
      state: state === "held" ? "not_begun" : state,
      ...(asks === undefined ? { takes_additions: takesAdditions } : { asks_the_owner: asks }),
    }),
  );
  return {
    text: [
      "Work of the owner's that was under way outside this thread as this message was given to you:",
      ...lines,
      `It does not have this message, and goes on as it is unless you pass the message on with ${addToOtherWorkTool.name} or stop it with ${stopOtherWorkTool.name}. What is asked for in it is being done there.`,
    ].join("\n"),
    sources,
    // The words of a request are the owner's, as in what was said elsewhere.
    untrusted: drawsOnOutside(sources) ? ["transcript", "background"] : ["transcript"],
  };
}
