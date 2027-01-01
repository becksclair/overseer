import {
  type ActionApproval,
  type OutgoingChat,
  type OutgoingEmail,
  type OutgoingMessage,
  ownCardTitle,
  PURCHASE_CARD_TOOL,
  type VoiceLocale,
} from "@overseer/protocol";
import { useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { type CardTexts, cardTexts, lasts } from "./card-texts.ts";
import type { ApprovalFiles } from "./approval-files.ts";
import type { OwnCards, StillUp } from "./own-cards";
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

function fileSize(bytes: number, language: VoiceLocale): string {
  const units = ["B", "KB", "MB", "GB"];
  const step = Math.min(units.length - 1, Math.floor(Math.log10(Math.max(1, bytes)) / 3));
  const size = (bytes / 1000 ** step).toLocaleString(language, { maximumFractionDigits: 1 });
  return `${size} ${units[step]}`;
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

type PreviewProps = { name: string; load: () => ReturnType<LoadFile>; texts: CardTexts };

function PicturePreview({ name, load, texts }: PreviewProps) {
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
        {texts.noPicture}{" "}
        <Button type="button" variant="outline" size="sm" onClick={() => setAttempt(attempt + 1)}>
          {texts.tryAgain}
        </Button>
      </span>
    );
  return (
    <span className="action-approval-card__picture" aria-busy={!source}>
      {source && <img src={source} alt={texts.previewOf(name)} onError={() => setFailed(true)} />}
    </span>
  );
}

function VoicePreview({
  name,
  load,
  language,
}: Omit<PreviewProps, "texts"> & { language: VoiceLocale }) {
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
      <AudioPlayer label={name} onLoad={loadClip} language={language} />
    </div>
  );
}

function VideoPreview({ name, load, texts }: PreviewProps) {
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
        {texts.unplayable}
      </span>
    );
  if (source)
    return (
      <video
        className="action-approval-card__video"
        aria-label={texts.previewOf(name)}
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
      {state === "unloaded" && `${texts.noVideo} `}
      <Button
        type="button"
        variant="outline"
        size="sm"
        aria-label={texts.play(name)}
        disabled={state === "loading"}
        onClick={() => void open()}
      >
        {state === "loading"
          ? texts.loading
          : state === "unloaded"
            ? texts.tryAgain
            : texts.playVideo}
      </Button>
    </span>
  );
}

function Attachments({
  files,
  loadFile,
  language,
}: {
  files: OutgoingMessage["attachments"];
  loadFile: LoadFile | undefined;
  language: VoiceLocale;
}) {
  if (files.length === 0) return null;
  const texts = cardTexts(language);
  return (
    <>
      <dt>{texts.attached}</dt>
      {files.map(({ name, size, preview }, index) => (
        <dd key={index}>
          <bdi>{name}</bdi>
          {size !== undefined && (
            <span className="action-approval-card__meta"> ({fileSize(size, language)})</span>
          )}
          {loadFile && preview === "image" && (
            <PicturePreview name={name} load={() => loadFile(index)} texts={texts} />
          )}
          {loadFile && preview === "audio" && (
            <VoicePreview name={name} load={() => loadFile(index)} language={language} />
          )}
          {loadFile && preview === "video" && (
            <VideoPreview name={name} load={() => loadFile(index)} texts={texts} />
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
function CallDetails({ summary, label }: { summary: string; label: string }) {
  return (
    <div className="action-approval-card__details" role="group" aria-label={label} dir="auto">
      {summary.split("\n").map((line, index) => (
        <p key={index}>{line}</p>
      ))}
    </div>
  );
}

const Warning = ({ text }: { text: string }) => (
  <p className="action-approval-card__scope">{text}</p>
);

type MessageProps<Message> = { message: Message; loadFile?: LoadFile; language: VoiceLocale };

/** Shows the whole message as plain text, so what is approved is what the reader has seen. */
function EmailDetails({ message, loadFile, language }: MessageProps<OutgoingEmail>) {
  const texts = cardTexts(language);
  return (
    <>
      {message.mayAlreadyBeSent && <Warning text={texts.emailMayArriveTwice} />}
      {message.hiddenCharacters && <Warning text={texts.hiddenInEmail} />}
      <dl>
        <People label={texts.from} people={message.from} />
        <People label={texts.to} people={message.to} />
        <People label={texts.cc} people={message.cc} />
        <People label={texts.bcc} people={message.bcc} />
        <People label={texts.repliesTo} people={message.replyTo} />
        <dt>{texts.subject}</dt>
        <dd>
          <bdi>{message.subject || texts.noSubject}</bdi>
        </dd>
        <Attachments files={message.attachments} loadFile={loadFile} language={language} />
      </dl>
      <MessageText label={texts.emailText} text={message.text || texts.noText} />
      {message.plainText !== undefined && (
        <>
          <p>{texts.plainTextNote}</p>
          <MessageText label={texts.plainText} text={message.plainText} />
        </>
      )}
    </>
  );
}

function duration(seconds: number, language: VoiceLocale): string {
  if (seconds % 86_400 === 0) return lasts(seconds / 86_400, "day", language);
  if (seconds % 3_600 === 0) return lasts(seconds / 3_600, "hour", language);
  return lasts(seconds, "second", language);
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

function ChatDetails({ message, loadFile, language }: MessageProps<OutgoingChat>) {
  const { kind, name, number } = message.recipient;
  const texts = cardTexts(language);
  return (
    <>
      {message.mayAlreadyBeSent && <Warning text={texts.chatMayArriveTwice} />}
      {message.hiddenCharacters && <Warning text={texts.hiddenInMessage} />}
      <dl>
        {message.account && (
          <>
            <dt>{texts.from}</dt>
            <dd>
              <bdi>{message.account}</bdi>
            </dd>
          </>
        )}
        <dt>{kind === "group" ? texts.group : texts.to}</dt>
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
        <QuotedMessage label={texts.replyTo} message={message.replyTo} />
        <QuotedMessage label={texts.reactsTo} message={message.reactionTo} />
        <Attachments files={message.attachments} loadFile={loadFile} language={language} />
        {message.disappearsAfterSeconds !== undefined && (
          <>
            <dt>{texts.disappears}</dt>
            <dd>{texts.after(duration(message.disappearsAfterSeconds, language))}</dd>
          </>
        )}
      </dl>
      <MessageText
        label={message.reactionTo ? texts.reaction : texts.messageText}
        text={message.text || texts.noText}
      />
    </>
  );
}

function messageHeading(message: OutgoingMessage, texts: CardTexts): string {
  if (!("kind" in message)) return texts.sendEmail;
  return (message.reactionTo ? texts.sendReaction : texts.sendMessage)(message.service);
}

function ApprovalActions({
  state,
  onDecide,
  texts,
  labels = texts.buttons,
}: {
  state: ApprovalDecisionState;
  onDecide: (decision: ApprovalDecision) => void;
  texts: CardTexts;
  labels?: Record<ApprovalDecision, string>;
}) {
  return (
    <>
      {state.error && <p role="alert">{state.error}</p>}
      {state.expired && !state.busy ? (
        <p role="status">{texts.expired}</p>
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

type CardProps = {
  approval: ActionApproval;
  respond: (approval: PendingApproval, decision: ApprovalDecision) => Promise<void>;
  files?: Pick<ApprovalFiles, "load">;
  /** What was decided elsewhere. It takes the place of the buttons. */
  decided?: string;
  /** Of the persona that asks. An older service does not name it. */
  language?: VoiceLocale | undefined;
};

export function ActionApprovalCard({
  approval,
  respond,
  files,
  decided,
  language = "en",
}: CardProps) {
  const texts = cardTexts(language);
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
      setError(failure instanceof Error ? failure.message : texts.unconfirmed);
    }
  }

  const actionsWith = (labels?: Record<ApprovalDecision, string>) =>
    decided ? (
      <p role="status">{decided}</p>
    ) : (
      <ApprovalActions
        state={{ busy, expired, error }}
        onDecide={decide}
        texts={texts}
        labels={labels}
      />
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

  if (approval.args.message) {
    const { message } = approval.args;
    const heading = messageHeading(message, texts);
    const loadFile = files && ((index: number) => files.load(approval.approvalId, index));
    return (
      <section
        className="action-approval-card action-approval-card--whole action-approval-card--message"
        aria-label={heading}
      >
        <h2 aria-live="polite">{heading}</h2>
        <p aria-live="polite">{approval.reason}</p>
        {"kind" in message ? (
          <ChatDetails message={message} loadFile={loadFile} language={language} />
        ) : (
          <EmailDetails message={message} loadFile={loadFile} language={language} />
        )}
        {actionsWith(texts.sending)}
      </section>
    );
  }

  const ownTitle = ownCardTitle(approval.args, language);
  if (ownTitle)
    return (
      <section className="action-approval-card action-approval-card--whole" aria-label={ownTitle}>
        <h2 aria-live="polite">{ownTitle}</h2>
        <CallDetails summary={approval.args.summary} label={texts.details} />
        <div className="action-approval-card__decision">
          <p className="action-approval-card__reason" tabIndex={0}>
            {approval.reason}
          </p>
          {approval.args.mcpTool === PURCHASE_CARD_TOOL ? actionsWith(texts.buying) : actions}
        </div>
      </section>
    );
  const heading = approval.args.destructive ? texts.destructiveAction : texts.pluginAction;
  return (
    <section className="action-approval-card action-approval-card--whole" aria-label={heading}>
      <h2 aria-live="polite">{heading}</h2>
      <dl>
        <dt>{texts.plugin}</dt>
        <dd>
          <code>{approval.args.plugin}</code>
        </dd>
        <dt>{texts.server}</dt>
        <dd>
          <code>{approval.args.server}</code>
        </dd>
        <dt>{texts.action}</dt>
        <dd>
          <code>{approval.args.mcpTool}</code>
        </dd>
      </dl>
      <p>{approval.reason}</p>
      <CallDetails summary={approval.args.summary} label={texts.details} />
      {actions}
    </section>
  );
}

export function mountActionApprovalCard(
  host: HTMLElement,
  ownCards: OwnCards,
  respond: (
    approval: PendingApproval,
    decision: ApprovalDecision,
    stillUp: StillUp,
  ) => Promise<void>,
  files?: Pick<ApprovalFiles, "load">,
) {
  const root = createRoot(host);
  const place = ownCards.place(() => show(null));
  let approval: ActionApproval | null = null;
  function show(next: ActionApproval | null) {
    approval = next;
    const { opening, stillUp } = place.show(next?.approvalId, next?.state === "pending");
    host.hidden = next === null;
    root.render(
      next ? (
        <ActionApprovalCard
          key={`${next.approvalId} ${opening}`}
          approval={next}
          respond={(asked, decision) => respond(asked, decision, stillUp)}
          files={files}
          language={ownCards.language()}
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
