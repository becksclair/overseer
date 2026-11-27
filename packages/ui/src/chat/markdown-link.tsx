import {
  useEffect,
  useId,
  useState,
  type ComponentProps,
  type MouseEventHandler,
  type ReactNode,
} from "react";
import {
  CircleCheck,
  CircleDot,
  ExternalLink,
  GitMerge,
  GitPullRequest,
  GitPullRequestClosed,
  GitPullRequestDraft,
} from "lucide-react";
import type { ChatTimelineOptions, GithubPreview } from "./model.ts";
import { parseWebLink } from "./web-link.ts";

const stateIcons = {
  open: GitPullRequest,
  closed: GitPullRequestClosed,
  merged: GitMerge,
  draft: GitPullRequestDraft,
};

function openedAgo(date: string) {
  const minutes = Math.floor((Date.now() - Date.parse(date)) / 60000);
  if (!Number.isFinite(minutes)) return;
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  if (days < 30) return `${days}d ago`;
  if (days < 365) return `${Math.floor(days / 30)}mo ago`;
  return `${Math.floor(days / 365)}y ago`;
}

function GithubMark() {
  return (
    <svg className="chat-link-icon" aria-hidden="true" viewBox="0 0 16 16" fill="currentColor">
      <path
        fillRule="evenodd"
        d="M8 0C3.58 0 0 3.58 0 8C0 11.54 2.29 14.53 5.47 15.59C5.87 15.66 6.02 15.42 6.02 15.21C6.02 15.02 6.01 14.39 6.01 13.72C4 14.09 3.48 13.23 3.32 12.78C3.23 12.55 2.84 11.84 2.5 11.65C2.22 11.5 1.82 11.13 2.49 11.12C3.12 11.11 3.57 11.7 3.72 11.94C4.44 13.15 5.59 12.81 6.05 12.6C6.12 12.08 6.33 11.73 6.56 11.53C4.78 11.33 2.92 10.64 2.92 7.58C2.92 6.71 3.23 5.99 3.74 5.43C3.66 5.23 3.38 4.41 3.82 3.31C3.82 3.31 4.49 3.1 6.02 4.13C6.66 3.95 7.34 3.86 8.02 3.86C8.7 3.86 9.38 3.95 10.02 4.13C11.55 3.09 12.22 3.31 12.22 3.31C12.66 4.41 12.38 5.23 12.3 5.43C12.81 5.99 13.12 6.7 13.12 7.58C13.12 10.65 11.25 11.33 9.47 11.53C9.76 11.78 10.01 12.26 10.01 13.01C10.01 14.08 10 14.94 10 15.21C10 15.42 10.15 15.67 10.55 15.59C13.71 14.53 16 11.53 16 8C16 3.58 12.42 0 8 0Z"
      />
    </svg>
  );
}

function GithubCardBody({
  detail,
  repo,
  number,
}: {
  detail: GithubPreview;
  repo: string;
  number: string;
}) {
  const State =
    detail.kind === "issue"
      ? detail.state === "closed"
        ? CircleCheck
        : CircleDot
      : stateIcons[detail.state];
  const opened = openedAgo(detail.createdAt);
  return (
    <>
      <span className="chat-github-card-meta">
        <span>
          {repo} #{number}
        </span>
        <span aria-hidden="true">·</span>
        <span className="chat-github-card-state" data-state={detail.state}>
          <State aria-hidden="true" />
          {detail.state}
        </span>
      </span>
      <strong>{detail.title}</strong>
      <span className="chat-github-card-meta">
        {detail.avatarUrl && (
          <img src={detail.avatarUrl} alt="" width={16} height={16} referrerPolicy="no-referrer" />
        )}
        <span>
          {detail.authorName && detail.authorName !== detail.author
            ? `${detail.authorName} (@${detail.author})`
            : detail.author}
        </span>
        {opened && (
          <>
            <span aria-hidden="true">·</span>
            <time dateTime={detail.createdAt}>opened {opened}</time>
          </>
        )}
      </span>
    </>
  );
}

type AnchorProps = Pick<
  ComponentProps<"a">,
  "title" | "onClick" | "onAuxClick" | "target" | "rel" | "className"
> & { href: string; children: ReactNode };
type Preview = NonNullable<ChatTimelineOptions["githubPreview"]>;

function GithubPreviewLink({
  preview,
  repo,
  number,
  ...anchor
}: AnchorProps & {
  preview: Preview;
  repo: string;
  number: string;
}) {
  const id = useId();
  const [open, setOpen] = useState(false);
  const [detail, setDetail] = useState<GithubPreview | null>(null);
  useEffect(() => {
    if (!open) return;
    let active = true;
    void preview(anchor.href).then(
      (value) => {
        if (active) setDetail(value);
      },
      () => {
        if (active) setDetail(null);
      },
    );
    return () => {
      active = false;
    };
  }, [open, anchor.href, preview]);
  return (
    <>
      <a {...anchor} {...{ interestfor: id }} aria-describedby={open ? id : undefined} />
      <span
        className="chat-github-card"
        id={id}
        role="tooltip"
        popover="hint"
        onToggle={(event) => setOpen(event.newState === "open")}
      >
        {detail ? <GithubCardBody detail={detail} repo={repo} number={number} /> : anchor.href}
      </span>
    </>
  );
}

export function MarkdownLink({
  href,
  title,
  children,
  containsMedia,
  openLink,
  preview,
}: {
  href: string;
  title?: string;
  children: ReactNode;
  containsMedia: boolean;
  openLink: MouseEventHandler<HTMLAnchorElement>;
  preview: ChatTimelineOptions["githubPreview"];
}) {
  const anchor = {
    href,
    title,
    target: "_blank",
    rel: "noreferrer noopener",
    onClick: openLink,
    onAuxClick: openLink,
  };
  const link = parseWebLink(href);
  if (!link || containsMedia || !children) return <a {...anchor}>{children}</a>;
  const { github, item: target } = link;
  const plainText = typeof children === "string" ? children : undefined;
  if (!target && !plainText?.trim())
    return (
      <a {...anchor} title={title ?? href}>
        {children}
      </a>
    );
  const labelUrl = plainText?.startsWith("www.") ? `http://${plainText}` : plainText;
  const label =
    target && labelUrl && (labelUrl === href || parseWebLink(labelUrl)?.href === link.href)
      ? `${target.pull ? "PR" : "Issue"} #${target.number}`
      : children;
  const content = (
    <>
      {github ? <GithubMark /> : <ExternalLink className="chat-link-icon" aria-hidden="true" />}
      {label}
    </>
  );
  if (target && preview)
    return (
      <GithubPreviewLink
        key={href}
        {...anchor}
        className="chat-github-link"
        repo={`${target.owner}/${target.repo}`}
        number={target.number}
        preview={preview}
      >
        {content}
      </GithubPreviewLink>
    );
  return (
    <a {...anchor} title={title ?? href} className={github ? "chat-github-link" : undefined}>
      {content}
    </a>
  );
}
