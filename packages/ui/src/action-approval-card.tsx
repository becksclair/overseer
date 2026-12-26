import {
  type ActionApproval,
  type CodingApproval,
  type OutgoingChat,
  type OutgoingEmail,
  type OutgoingMessage,
  ownCardTitle,
  PURCHASE_CARD_TOOL,
} from "@overseer/protocol";
import { useEffect, useId, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import type { ApprovalFiles } from "./approval-files.ts";
import { type StillUp, createAnsweredCard } from "./answered-card";
import { Button } from "./button";
import type { AudioClip } from "./voice-clips.ts";
import { AudioPlayer, createClip } from "./whatsapp-audio.tsx";

/** Loads an attachment of the message on the card, by its place in it. */
type LoadFile = (index: number) => ReturnType<ApprovalFiles["load"]>;
type PendingApproval = Extract<ActionApproval, { state: "pending" }>;
type ApprovalDecision = "approve" | "deny";
type ApprovalDecisionState = { busy: boolean; expired: boolean; error: string };

const outcomeText: Record<Extract<ActionApproval, { state: "resolved" }>["outcome"], string> = {
  removed: "Watch rule removed.",
  absent: "Watch rule was already absent.",
  denied: "Removal declined.",
  failed: "Watch rule could not be removed.",
  indeterminate: "Removal outcome unknown. Check the watch rules before trying again.",
};

const codingCopy: Record<CodingApproval["tool"], { heading: string; scope: string }> = {
  delegate_coding: {
    heading: "Start coding job",
    scope:
      "T3 runs this job with full access. The shell and configured connectors can read and change files outside this project.",
  },
  coding_steer: {
    heading: "Send coding follow-up",
    scope:
      "Sends this message once to the full-access T3 job. Its shell and configured connectors can change files outside this project.",
  },
  coding_cancel: {
    heading: "Cancel coding job",
    scope:
      "Asks T3 to stop this full-access job. The shell and configured connectors may keep working until T3 confirms the stop.",
  },
};

function codingPayload(approval: CodingApproval): { label: string; text: string } | undefined {
  switch (approval.tool) {
    case "delegate_coding":
      return { label: "Instruction", text: approval.args.task };
    case "coding_steer":
      return { label: "Message", text: approval.args.message };
    case "coding_cancel":
      return undefined;
  }
}

function isLongPayload(text: string): boolean {
  return text.length > 320 || text.split("\n").length > 6;
}

function fileSize(bytes: number): string {
  const units = ["B", "KB", "MB", "GB"];
  const step = Math.min(units.length - 1, Math.floor(Math.log10(Math.max(1, bytes)) / 3));
  return `${Number((bytes / 1000 ** step).toFixed(1))} ${units[step]}`;
}

function People({ label, people }: { label: string; people: OutgoingEmail["to"] }) {
  if (people.length === 0) return null;
  return (
    <>
      <dt>{label}</dt>
      {people.map(({ name, email }, index) => (
        <dd key={index}>
          {name && (
            <>
              <bdi>{name}</bdi>{" "}
            </>
          )}
          <bdi>{name ? `<${email}>` : email}</bdi>
        </dd>
      ))}
    </>
  );
}

function PicturePreview({ name, load }: { name: string; load: () => ReturnType<LoadFile> }) {
  const [attempt, setAttempt] = useState(0);
  const [source, setSource] = useState<string>();
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let url: string | undefined;
    let gone = false;
    setSource(undefined);
    setFailed(false);
    load().then(
      (bytes) => {
        if (gone) return;
        url = URL.createObjectURL(new Blob([bytes]));
        setSource(url);
      },
      () => {
        if (!gone) setFailed(true);
      },
    );
    return () => {
      gone = true;
      if (url) URL.revokeObjectURL(url);
    };
  }, [attempt]);

  if (failed)
    return (
      <span className="action-approval-card__preview-problem" role="alert">
        Couldn’t show the picture.{" "}
        <Button type="button" variant="outline" size="sm" onClick={() => setAttempt(attempt + 1)}>
          Try again
        </Button>
      </span>
    );
  return (
    <span className="action-approval-card__picture" aria-busy={!source}>
      {source && <img src={source} alt={`Preview of ${name}`} onError={() => setFailed(true)} />}
    </span>
  );
}

function VoicePreview({ name, load }: { name: string; load: () => ReturnType<LoadFile> }) {
  const clip = useRef<Promise<AudioClip>>(undefined);

  useEffect(
    () => () => {
      clip.current?.then(
        ({ source }) => URL.revokeObjectURL(source),
        () => {},
      );
    },
    [],
  );

  function loadClip() {
    const loading = (clip.current ??= load().then((bytes) => createClip(bytes)));
    loading.catch(() => {
      if (clip.current === loading) clip.current = undefined;
    });
    return loading;
  }

  return (
    <div className="whatsapp-audio">
      <AudioPlayer label={name} onLoad={loadClip} />
    </div>
  );
}

function VideoPreview({ name, load }: { name: string; load: () => ReturnType<LoadFile> }) {
  const [state, setState] = useState<"idle" | "loading" | "unloaded" | "unplayable">("idle");
  const [source, setSource] = useState<string>();
  const gone = useRef(false);

  useEffect(() => {
    gone.current = false;
    return () => {
      gone.current = true;
    };
  }, []);
  useEffect(() => () => void (source && URL.revokeObjectURL(source)), [source]);

  // A video is large, so it only travels to this device when it is asked for.
  async function open() {
    setState("loading");
    try {
      const bytes = await load();
      if (gone.current) return;
      // iPadOS plays a blob only when it has a type. Players read the real format from the file.
      setSource(URL.createObjectURL(new Blob([bytes], { type: "video/mp4" })));
    } catch {
      if (!gone.current) setState("unloaded");
    }
  }

  if (state === "unplayable")
    return (
      <span className="action-approval-card__preview-problem" role="alert">
        This device can’t play the video.
      </span>
    );
  if (source)
    return (
      <video
        className="action-approval-card__video"
        aria-label={`Preview of ${name}`}
        src={source}
        controls
        autoPlay
        playsInline
        onError={() => setState("unplayable")}
      />
    );
  return (
    <span
      className="action-approval-card__preview-problem"
      role={state === "unloaded" ? "alert" : undefined}
    >
      {state === "unloaded" && "Couldn’t load the video. "}
      <Button
        type="button"
        variant="outline"
        size="sm"
        aria-label={`Play ${name}`}
        disabled={state === "loading"}
        onClick={() => void open()}
      >
        {state === "loading" ? "Loading…" : state === "unloaded" ? "Try again" : "Play video"}
      </Button>
    </span>
  );
}

function Attachments({
  files,
  loadFile,
}: {
  files: OutgoingMessage["attachments"];
  loadFile: LoadFile | undefined;
}) {
  if (files.length === 0) return null;
  return (
    <>
      <dt>Attached</dt>
      {files.map(({ name, size, preview }, index) => (
        <dd key={index}>
          <bdi>{name}</bdi>
          {size !== undefined && (
            <span className="action-approval-card__meta"> ({fileSize(size)})</span>
          )}
          {loadFile && preview === "image" && (
            <PicturePreview name={name} load={() => loadFile(index)} />
          )}
          {loadFile && preview === "audio" && (
            <VoicePreview name={name} load={() => loadFile(index)} />
          )}
          {loadFile && preview === "video" && (
            <VideoPreview name={name} load={() => loadFile(index)} />
          )}
        </dd>
      ))}
    </>
  );
}

function MessageText({ label, text }: { label: string; text: string }) {
  return (
    <pre className="action-approval-card__payload" aria-label={label} dir="auto" tabIndex={0}>
      {text}
    </pre>
  );
}

/** All of what is approved. Each line hangs, so a long one cannot pass for the next detail. */
function CallDetails({ summary }: { summary: string }) {
  return (
    <div className="action-approval-card__details" role="group" aria-label="Details" dir="auto">
      {summary.split("\n").map((line, index) => (
        <p key={index}>{line}</p>
      ))}
    </div>
  );
}

function MayArriveTwice({ check }: { check: string }) {
  return (
    <p className="action-approval-card__scope">
      An earlier try to send this may have worked. Check {check} first, or it could arrive twice.
    </p>
  );
}

function HiddenCharacters({ kind }: { kind: string }) {
  return (
    <p className="action-approval-card__scope">
      This {kind} contains invisible characters that can't be shown here.
    </p>
  );
}

/** Shows the whole message as plain text, so what is approved is what the reader has seen. */
function EmailDetails({ message, loadFile }: { message: OutgoingEmail; loadFile?: LoadFile }) {
  return (
    <>
      {message.mayAlreadyBeSent && <MayArriveTwice check="Sent" />}
      {message.hiddenCharacters && <HiddenCharacters kind="email" />}
      <dl>
        <People label="From" people={message.from} />
        <People label="To" people={message.to} />
        <People label="Cc" people={message.cc} />
        <People label="Bcc" people={message.bcc} />
        <People label="Replies go to" people={message.replyTo} />
        <dt>Subject</dt>
        <dd>
          <bdi>{message.subject || "(none)"}</bdi>
        </dd>
        <Attachments files={message.attachments} loadFile={loadFile} />
      </dl>
      <MessageText label="Email text" text={message.text || "(no text)"} />
      {message.plainText !== undefined && (
        <>
          <p>Mail apps that show plain text will show this version instead:</p>
          <MessageText label="Plain text version" text={message.plainText} />
        </>
      )}
    </>
  );
}

function duration(seconds: number): string {
  const [size, unit] =
    seconds % 86_400 === 0
      ? [seconds / 86_400, "day"]
      : seconds % 3_600 === 0
        ? [seconds / 3_600, "hour"]
        : [seconds, "second"];
  return `${size} ${unit}${size === 1 ? "" : "s"}`;
}

function QuotedMessage({
  label,
  message,
}: {
  label: string;
  message: OutgoingChat["replyTo"] | undefined;
}) {
  if (!message) return null;
  return (
    <>
      <dt>{label}</dt>
      <dd className="action-approval-card__verbatim">
        <bdi>{message.sender}</bdi>: <bdi>{message.text}</bdi>
      </dd>
    </>
  );
}

function ChatDetails({ message, loadFile }: { message: OutgoingChat; loadFile?: LoadFile }) {
  const { kind, name, number } = message.recipient;
  return (
    <>
      {message.mayAlreadyBeSent && <MayArriveTwice check="the chat" />}
      {message.hiddenCharacters && <HiddenCharacters kind="message" />}
      <dl>
        <dt>{kind === "group" ? "Group" : "To"}</dt>
        {name && (
          <dd>
            <bdi>{name}</bdi>
          </dd>
        )}
        {number && (
          <dd>
            <bdi>{number}</bdi>
          </dd>
        )}
        <QuotedMessage label="Reply to" message={message.replyTo} />
        <QuotedMessage label="Reacts to" message={message.reactionTo} />
        <Attachments files={message.attachments} loadFile={loadFile} />
        {message.disappearsAfterSeconds !== undefined && (
          <>
            <dt>Disappears</dt>
            <dd>after {duration(message.disappearsAfterSeconds)}</dd>
          </>
        )}
      </dl>
      <MessageText
        label={message.reactionTo ? "Reaction" : "Message text"}
        text={message.text || "(no text)"}
      />
    </>
  );
}

function messageHeading(message: OutgoingMessage): string {
  if (!("kind" in message)) return "Send this email?";
  return `Send this ${message.service} ${message.reactionTo ? "reaction" : "message"}?`;
}

function ApprovalActions({
  state,
  onDecide,
  labels = { deny: "Deny", approve: "Allow once" },
}: {
  state: ApprovalDecisionState;
  onDecide: (decision: ApprovalDecision) => void;
  labels?: Record<ApprovalDecision, string>;
}) {
  return (
    <>
      {state.error && <p role="alert">{state.error}</p>}
      {state.expired && !state.busy ? (
        <p role="status">Approval expired.</p>
      ) : (
        <div className="action-approval-card__actions">
          <Button
            type="button"
            variant="outline"
            disabled={state.busy}
            onClick={() => onDecide("deny")}
          >
            {labels.deny}
          </Button>
          <Button
            type="button"
            variant="destructive"
            disabled={state.busy}
            onClick={() => onDecide("approve")}
          >
            {labels.approve}
          </Button>
        </div>
      )}
    </>
  );
}

export function ActionApprovalCard({
  approval,
  respond,
  files,
  decided,
}: {
  approval: ActionApproval;
  respond: (approval: PendingApproval, decision: ApprovalDecision) => Promise<void>;
  files?: Pick<ApprovalFiles, "load">;
  /** What was decided elsewhere. It takes the place of the buttons. */
  decided?: string;
}) {
  const [expanded, setExpanded] = useState(false);
  const payloadId = useId();
  const expiresAt = approval.state === "pending" ? approval.expiresAt : undefined;
  const [expired, setExpired] = useState(() => expiresAt !== undefined && expiresAt <= Date.now());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const submitting = useRef(false);

  useEffect(() => {
    if (expiresAt === undefined) return;
    const timer = setTimeout(() => setExpired(true), Math.max(0, expiresAt - Date.now()));
    return () => clearTimeout(timer);
  }, [expiresAt]);

  async function decide(decision: ApprovalDecision) {
    if (approval.state !== "pending" || submitting.current || Date.now() >= approval.expiresAt)
      return;
    submitting.current = true;
    setBusy(true);
    setError("");
    try {
      await respond(approval, decision);
      // A receipt keeps the buttons locked until the daemon resolves or clears the card.
    } catch (failure) {
      submitting.current = false;
      setBusy(false);
      setError(failure instanceof Error ? failure.message : "The decision could not be confirmed.");
    }
  }

  const actionsWith = (labels?: Record<ApprovalDecision, string>) =>
    decided ? (
      <p role="status">{decided}</p>
    ) : (
      <ApprovalActions state={{ busy, expired, error }} onDecide={decide} labels={labels} />
    );
  const actions = actionsWith();

  if (approval.tool === "remove_watch_rule") {
    return (
      <section className="action-approval-card" aria-label="Remove watch rule" aria-live="polite">
        <h2>Remove watch rule</h2>
        <dl>
          {approval.state === "pending" && (
            <>
              <dt>Rule</dt>
              <dd>{approval.ruleName}</dd>
            </>
          )}
          <dt>Rule ID</dt>
          <dd>
            <code>{approval.args.ruleId}</code>
          </dd>
          <dt>Tool</dt>
          <dd>
            <code>{approval.tool}</code>
          </dd>
        </dl>
        {approval.state === "resolved" ? (
          <p role="status">{outcomeText[approval.outcome]}</p>
        ) : (
          <>
            <p>{approval.reason}</p>
            {actions}
          </>
        )}
      </section>
    );
  }

  if (approval.tool === "plugin_mcp_call" && approval.args.message) {
    const { message } = approval.args;
    const heading = messageHeading(message);
    const loadFile = files && ((index: number) => files.load(approval.approvalId, index));
    return (
      <section
        className="action-approval-card action-approval-card--whole action-approval-card--message"
        aria-label={heading}
      >
        <h2 aria-live="polite">{heading}</h2>
        <p aria-live="polite">{approval.reason}</p>
        {"kind" in message ? (
          <ChatDetails message={message} loadFile={loadFile} />
        ) : (
          <EmailDetails message={message} loadFile={loadFile} />
        )}
        {actionsWith({ deny: "Don't send", approve: "Send" })}
      </section>
    );
  }

  if (approval.tool === "plugin_mcp_call") {
    const ownTitle = ownCardTitle(approval.args);
    if (ownTitle)
      return (
        <section className="action-approval-card action-approval-card--whole" aria-label={ownTitle}>
          <h2 aria-live="polite">{ownTitle}</h2>
          <CallDetails summary={approval.args.summary} />
          <div className="action-approval-card__decision">
            <p className="action-approval-card__reason" tabIndex={0}>
              {approval.reason}
            </p>
            {approval.args.mcpTool === PURCHASE_CARD_TOOL
              ? actionsWith({ deny: "Don't buy", approve: "Buy" })
              : actions}
          </div>
        </section>
      );
    const heading = approval.args.destructive
      ? "Confirm destructive plugin action"
      : "Confirm plugin action";
    return (
      <section className="action-approval-card action-approval-card--whole" aria-label={heading}>
        <h2 aria-live="polite">{heading}</h2>
        <dl>
          <dt>Plugin</dt>
          <dd>
            <code>{approval.args.plugin}</code>
          </dd>
          <dt>Server</dt>
          <dd>
            <code>{approval.args.server}</code>
          </dd>
          <dt>Action</dt>
          <dd>
            <code>{approval.args.mcpTool}</code>
          </dd>
        </dl>
        <p>{approval.reason}</p>
        <CallDetails summary={approval.args.summary} />
        {actions}
      </section>
    );
  }

  const copy = codingCopy[approval.tool];
  const payload = codingPayload(approval);
  const longPayload = payload ? isLongPayload(payload.text) : false;

  return (
    <section
      className="action-approval-card action-approval-card--coding"
      aria-label={copy.heading}
      aria-live="polite"
    >
      <h2>{copy.heading}</h2>
      <dl>
        <dt>Tool</dt>
        <dd>
          <code>{approval.tool}</code>
        </dd>
        <dt>Project</dt>
        <dd>
          <code>{approval.target.projectId}</code>
        </dd>
        <dt>Model</dt>
        <dd>
          <code>{approval.target.model}</code>{" "}
          <span className="action-approval-card__meta">({approval.target.instanceId})</span>
        </dd>
        {approval.target.reasoningEffort && (
          <>
            <dt>Effort</dt>
            <dd>
              <code>{approval.target.reasoningEffort}</code>
            </dd>
          </>
        )}
        {"jobId" in approval.args && (
          <>
            <dt>Job ID</dt>
            <dd>
              <code>{approval.args.jobId}</code>
            </dd>
          </>
        )}
        <dt>Reason</dt>
        <dd className="action-approval-card__verbatim">{approval.reason}</dd>
      </dl>
      {payload && (
        <div className="action-approval-card__payload-group">
          <div className="action-approval-card__payload-header">
            <span className="action-approval-card__payload-label">{payload.label}</span>
            {longPayload && (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                aria-expanded={expanded}
                aria-controls={payloadId}
                onClick={() => setExpanded((current) => !current)}
              >
                {expanded ? "Collapse" : "Expand"}
              </Button>
            )}
          </div>
          <pre
            id={payloadId}
            className={`action-approval-card__payload${expanded ? " action-approval-card__payload--expanded" : ""}`}
            aria-label={payload.label}
            tabIndex={0}
          >
            {payload.text}
          </pre>
        </div>
      )}
      <p className="action-approval-card__scope">{copy.scope}</p>
      {actions}
    </section>
  );
}

export function mountActionApprovalCard(
  host: HTMLElement,
  respond: (
    approval: PendingApproval,
    decision: ApprovalDecision,
    stillUp: StillUp,
  ) => Promise<void>,
  files?: Pick<ApprovalFiles, "load">,
) {
  const root = createRoot(host);
  const answered = createAnsweredCard();
  let approval: ActionApproval | null = null;
  function show(next: ActionApproval | null) {
    approval = next;
    const { opening, stillUp } = answered.show(
      next?.state === "pending" ? next.approvalId : undefined,
    );
    host.hidden = next === null;
    root.render(
      next ? (
        <ActionApprovalCard
          key={`${next.approvalId} ${opening}`}
          approval={next}
          respond={(asked, decision) => respond(asked, decision, stillUp)}
          files={files}
        />
      ) : null,
    );
  }
  return {
    show,
    clearPending(taskId: string | undefined) {
      if (approval?.state !== "pending") return;
      // A message waits for its answer after the task that wrote it has ended. The daemon says when.
      const outlivesTask = approval.tool === "plugin_mcp_call" && approval.args.message;
      if (taskId && (approval.taskId !== taskId || outlivesTask)) return;
      show(null);
    },
  };
}
