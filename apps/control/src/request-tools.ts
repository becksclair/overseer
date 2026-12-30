import type { LateBackground, OperatorToolBinding } from "@overseer/operator-contract";
import { joinSources } from "@overseer/protocol";
import type { AskedOn, OpenWork } from "@overseer/provider-openai";
import { z } from "zod";
import type { RequestState, Work } from "./request-work.ts";
import type { MadeNow } from "./requests.ts";
import { drawsOnOutside } from "./said-elsewhere.ts";

/*
 * What the owner types goes to the thread of the chat, also while something else is done for them
 * there, on a call or on another device. Only the model can tell that a message is about one of
 * those requests. So it is given the list of them, and can pass the message on to one or stop it.
 */

const request_id = z
  .string()
  .trim()
  .min(1)
  .max(256)
  .describe("Its request_id in the list of open requests.");

export const changeRequestTool = {
  name: "change_request",
  description:
    "Pass the message that the owner just gave you on to one of their open requests, if it " +
    "corrects, changes or adds to that request, or answers what it asks them. Whatever works on " +
    "it gets the message word for word and hears what it has already made for the request, such as a " +
    "saved draft. It gets nothing else from this thread, and no files. Their other requests go on as " +
    "they are. Open requests are listed with the message.",
  inputSchema: z.strictObject({
    request_id,
    question_id: request_id
      .optional()
      .describe("If the message answers what the request asks: the question_id listed with it."),
    see_first: z
      .boolean()
      .optional()
      .describe(
        "If the message settles whether the owner sees what a helper is to send before it goes out: false if they no longer want to, so it goes without a card where the app allows that, and true if they now do. A helper that was told either way keeps to it until then.",
      ),
  }),
  validateRawArguments: true,
} as const;

/** Where nothing that is stated for the owner counts, a job takes no word on this either. */
const changeWithoutLook = {
  ...changeRequestTool,
  inputSchema: changeRequestTool.inputSchema.omit({ see_first: true }),
};

export const stopRequestTool = {
  name: "stop_request",
  description:
    "Stop one open request of the owner's when they no longer want it. Their other requests go on, " +
    "also one that the same worker is at. What was done or made for the request until then stays, and " +
    "the result says what is on record of it. Open requests are listed with the message.",
  inputSchema: z.strictObject({ request_id }),
  validateRawArguments: true,
} as const;

export const requestTools = [changeRequestTool, stopRequestTool] as const;

/** Runs another tool of the same request, with whatever that may do. */
export type UseTool = (
  name: string,
  args: unknown,
  passesOn: "change" | "stop",
  saidAt: string,
) => Promise<unknown>;
/** What a message of the owner's can do with their other requests. */
export type RequestChanges = {
  change(
    requestId: string,
    use: UseTool,
    says?: { questionId?: string | undefined; seeFirst?: boolean | undefined },
  ): Promise<RequestToolResult>;
  stop(requestId: string, use: UseTool): Promise<RequestToolResult>;
};
type Denied = { kind: "denied"; reason: string };
type Done = {
  status:
    | "added"
    | "answered"
    | "kept"
    | "on_its_way"
    | "stopped"
    | "dropped"
    | "partly_stopped"
    | "stop_requested"
    | "unconfirmed";
  note: string;
  /** Why each piece of the work that was not stopped goes on. */
  still_going?: string[];
  /** What the work had done by then, such as a message that was sent. That is not taken back. */
  done_before?: string;
};
export type RequestToolResult = Done | Denied;

/** Why the tools did nothing, for the model. */
export const nothingDone = (why: string): Denied => ({
  kind: "denied",
  reason: `Nothing was done. ${why}`,
});
export const isDenied = (result: unknown): result is Denied =>
  (result as { kind?: unknown } | undefined)?.kind === "denied";
/** The question had its answer first, or needs none any more. */
export const CAME_LATE =
  "What it had asked was settled before this message came, on a card, on a call or because it was stopped, and that stands. So the message does not go to it, neither as an answer nor as a change. Whatever else the message asks for is yours to do.";
export const asksFirst = ({
  requestId,
  questions,
}: {
  requestId: string;
  questions: readonly { question: string }[];
}): string =>
  `It waits for the owner to answer this: ${JSON.stringify(questions.map(({ question }) => question).join(" "))}. To give it the message, pass question_id ${JSON.stringify(requestId)} too.`;
export const IS_OVER = "The work on it has ended meanwhile.";
export const IS_OF_CALL =
  "It belongs to a call with somebody else and takes no messages from here. What the owner wants done or changed about it is a new request of theirs, which you see to yourself. You can still stop this one.";

/** Why these pieces of work can neither be told nor ended with the tools here. */
export const goesOnAlone = ({ kind, id }: Work): string => {
  switch (kind) {
    case "objective":
      return `It is the goal ${id}, which is changed and ended with objectives.`;
    case "errand":
      return `It is the phone errand ${id}. Carry the owner's decision into it with decide_phone_errand, or inspect it with read_open_matters.`;
    case "watch":
      return "It is a thread in T3 Code that is watched for them. How long, is changed with watch_t3_thread.";
    case "watch_rule":
      return "It is a rule for what they are told of, which can only be stopped.";
    default:
      return IS_OVER;
  }
};

export const HAS_STOPPED: Done = {
  status: "stopped",
  note: "What it had done before stays done.",
};
export const IS_STOPPING: Done = {
  status: "stop_requested",
  note: "Nothing new begins in it. Something that the owner had approved can still be on its way.",
};
/**
 * `seeFirst` is false if it may send by itself now, which ends with the request that says so, and
 * "kept" if it may not after all, because the owner has approved its card since they said so.
 */
export const helperHasIt = (id: string, seeFirst?: boolean | "kept"): Done => ({
  status: "added",
  note: `Its helper ${id} has the message and goes on with it. ${
    seeFirst === "kept"
      ? "But the owner approved the card that it had up after they had written this, so the message on that card went out or may have. Whatever else it sends comes up on a new card for them first."
      : "If it had a card up, that was taken away before the owner answered it."
  }${seeFirst === false ? " Without a card it can only send while you are at this request, so wait for it with wait_agent before you answer." : ""}`,
});
/** What a message to a coding job or its stop came to. Undefined if it had nothing to stop. */
export const codingOutcome = (status: string | undefined): RequestToolResult => {
  switch (status) {
    case undefined:
      return nothingDone("Its coding job is at nothing that could be stopped now.");
    case "sent":
      return { status: "added", note: "Its coding job has the message." };
    case "stopped":
      return HAS_STOPPED;
    case "stopping":
      return IS_STOPPING;
    case "manual":
      return nothingDone(
        "Its coding job can no longer be reached from here and may still be running. Only the owner can stop it, in T3 Code.",
      );
    default:
      return {
        status: "unconfirmed",
        note: "Nobody knows yet whether its coding job has the message. It is kept and sent again by itself, so do not pass it on a second time.",
      };
  }
};

/** Nothing new begins for the request any more. */
export const ENDED: ReadonlySet<Done["status"]> = new Set(["stopped", "stop_requested"]);
const ENDS = ["unconfirmed", "stop_requested", "dropped", "stopped"] as const;
/** What a stop came to, by what became of each piece of the work. */
export function stopOutcome(
  results: readonly RequestToolResult[],
  made: readonly MadeNow[],
  doneBefore: string,
): RequestToolResult {
  const denied = results.flatMap((result) => (isDenied(result) ? result : []));
  const done = results.flatMap((result) => (isDenied(result) ? [] : result));
  if (done.length === 0) return denied[0] ?? nothingDone(IS_OVER);
  const worst = ENDS.find((end) => done.some(({ status }) => status === end)) ?? done[0]!.status;
  return {
    status: denied.length > 0 ? "partly_stopped" : worst,
    note: [...new Set(done.map(({ note }) => note)), ...becameOf(made)].join(" "),
    ...(denied.length > 0 && { still_going: denied.map(({ reason }) => reason) }),
    ...(doneBefore && { done_before: doneBefore }),
  };
}

/** The same for a request that had ended before. */
export const requestOver = (
  state: RequestState,
  made: readonly MadeNow[],
  doneBefore: string,
): string =>
  [
    `That request is over: ${state}.`,
    ...becameOf(made),
    ...(doneBefore ? [`On record of its work: ${doneBefore}`] : []),
  ].join(" ");

export function bindRequestTools(
  { change, stop }: RequestChanges,
  isCurrent: () => boolean,
  use: OperatorToolBinding["invoke"],
  takesAsked: boolean,
): OperatorToolBinding {
  const tools = [takesAsked ? changeRequestTool : changeWithoutLook, stopRequestTool];
  return {
    tools,
    async invoke(name, args, call) {
      const tool = tools.find((each) => each.name === name);
      const input = tool?.inputSchema.safeParse(args);
      if (!input?.success)
        return nothingDone(input ? z.prettifyError(input.error) : "There is no such tool.");
      if (!isCurrent()) return nothingDone("This request is over.");
      const {
        request_id: id,
        question_id: questionId,
        see_first: seeFirst,
      }: z.output<typeof changeRequestTool.inputSchema> = input.data;
      return (name === changeRequestTool.name ? change : stop)(
        id,
        async (other, given, passesOn, saidAt) => use(other, given, { ...call, passesOn, saidAt }),
        { questionId, seeFirst },
      );
    },
  };
}

/** What became of all that a request has made. */
function becameOf(made: readonly MadeNow[]): string[] {
  const left = whatStands(made);
  const gone = listOf(made.filter(({ stands }) => !stands));
  return [
    ...(left ? [`This still stands from it: ${left}.`] : []),
    ...(gone ? [`This was made for it too, and is no longer there: ${gone}.`] : []),
  ];
}

/** What a request has made and that is still there, by what its tools know it by. */
export const whatStands = (made: readonly MadeNow[]): string | undefined =>
  listOf(made.filter(({ stands }) => stands));
function listOf(made: readonly MadeNow[]): string | undefined {
  const lines = made.map((one) => {
    const { kind, id, stands } = one;
    const wentOffAt = kind === "reminder" ? one.wentOffAt : undefined;
    return JSON.stringify({
      made: kind === "rule" ? "standing_instruction" : kind,
      id,
      ...(kind === "draft" && {
        in: one.plugin,
        state: stands ? "saved, not sent" : "sent or cancelled",
      }),
      ...(kind === "reminder" && stands && one.dueAt && { due: one.dueAt }),
      ...(wentOffAt && { went_off: wentOffAt }),
      ...(kind !== "draft" && !stands && !wentOffAt && { state: "cancelled" }),
    });
  });
  return lines.length > 0 ? lines.join(", ") : undefined;
}

/** An open request, with what the thread that gets the list may know of it. */
export type ListedRequest = Pick<OpenWork, "what" | "sources" | "question"> & {
  id: string;
  /** The ID of its question, which an answer names, as it can be settled or be another one by then. */
  questionId?: string | undefined;
  state: OpenWork["state"];
  /** What still works on it, once the thread that began it is done. */
  by?: "a helper" | "a coding job" | "a phone call" | "a watch" | undefined;
  /** The call that it was asked for on, if any. */
  call?: "up" | "over" | undefined;
  askedOn?: AskedOn | undefined;
  /** The call with somebody else that it is for. The owner did not ask for it themselves. */
  onCall?: string | undefined;
  /** Details of an open phone errand so the model knows its id and what it waits for. */
  errand?:
    | {
        id: string;
        venue: string;
        state: string;
        waitingFor?: string | undefined;
        toPutRight?: string | undefined;
        asksStatusFirst?: true | undefined;
        openCardQuestion?: string | undefined;
      }
    | undefined;
  takesChanges: boolean;
};

/** The open requests of the owner beside the message that a thread is given, if there are any. */
export function describeRequests(requests: readonly ListedRequest[]): LateBackground | undefined {
  if (!requests.length) return;
  const sources = joinSources(
    requests.flatMap(({ what, sources: own, askedOn }) =>
      what === undefined ? [] : [own, askedOn ? [{ kind: "session" as const }] : []],
    ),
  );
  const lines = requests.map((listed) => {
    const {
      id,
      what,
      by,
      state,
      question,
      questionId,
      call,
      askedOn,
      onCall,
      errand,
      takesChanges,
    } = listed;
    return JSON.stringify({
      request_id: id,
      request: what ?? "not shown here",
      ...(onCall && { for_a_call_with_somebody_else: onCall }),
      ...(call && { asked_for: call === "up" ? "on the call that is up now" : "on a call" }),
      ...(askedOn && { on_device: askedOn.name ?? askedOn.kind ?? "another one" }),
      state: state === "held" ? "not_begun" : state,
      ...(what !== undefined && question && { question, question_id: questionId }),
      ...(by && { done_by: by }),
      ...(errand && {
        errand_id: errand.id,
        venue: errand.venue,
        errand_state: errand.state,
        ...(errand.waitingFor && { waiting_for: errand.waitingFor }),
        ...(errand.toPutRight && { to_put_right: errand.toPutRight }),
        ...(errand.asksStatusFirst && { asks_status_first: true }),
        ...(errand.openCardQuestion && { open_card_question: errand.openCardQuestion }),
      }),
      takes_changes: takesChanges,
    });
  });
  return {
    text: [
      "Open requests of the owner's as this message was given to you, beside the message itself:",
      ...lines,
      `What they ask for is being done. None of them has this message, and each goes on as it is unless you pass the message on to it with ${changeRequestTool.name} or stop it with ${stopRequestTool.name}.`,
    ].join("\n"),
    sources,
    // The words of a request are the owner's, as in what was said elsewhere.
    untrusted: drawsOnOutside(sources) ? ["transcript", "background"] : ["transcript"],
  };
}
