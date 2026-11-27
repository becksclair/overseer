import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { parseWebLink, type GithubItem } from "@overseer/ui/web-link";
import type { GithubPreview } from "@overseer/ui/chat";
import { readBoundedResponseText } from "./control-routing.ts";

const execFileAsync = promisify(execFile);
const timeout = 5_000;

async function runGh(args: string[]): Promise<string> {
  const { HOME, PATH, GH_CONFIG_DIR, XDG_CONFIG_HOME, XDG_RUNTIME_DIR, DBUS_SESSION_BUS_ADDRESS } =
    process.env;
  const { stdout } = await execFileAsync("gh", args, {
    timeout,
    maxBuffer: 32 * 1024,
    windowsHide: true,
    env: {
      HOME,
      GH_CONFIG_DIR,
      XDG_CONFIG_HOME,
      XDG_RUNTIME_DIR,
      DBUS_SESSION_BUS_ADDRESS,
      // Finder launches usually omit Homebrew from PATH. gh reads its own stored sign-in.
      PATH:
        process.platform === "darwin"
          ? [PATH, "/opt/homebrew/bin", "/usr/local/bin"].filter(Boolean).join(":")
          : PATH,
      GH_PROMPT_DISABLED: "1",
      GH_NO_UPDATE_NOTIFIER: "1",
    },
  });
  return stdout;
}

function parsePreview(
  item: {
    title?: unknown;
    created_at?: unknown;
    state?: unknown;
    draft?: unknown;
    merged?: unknown;
    pull_request?: { merged_at?: string | null } | null;
    kind?: string;
    user?: { login?: unknown; name?: unknown; avatar_url?: unknown } | null;
  } | null,
): GithubPreview | null {
  if (
    !item ||
    typeof item.title !== "string" ||
    typeof item.created_at !== "string" ||
    !Number.isFinite(Date.parse(item.created_at)) ||
    typeof item.state !== "string"
  )
    return null;
  const state = item.state.toLowerCase();
  if (state !== "merged" && state !== "open" && state !== "closed") return null;
  const user = item.user;
  const avatar = typeof user?.avatar_url === "string" ? URL.parse(user.avatar_url) : null;
  return {
    kind: item.kind === "PullRequest" || item.pull_request ? "pull" : "issue",
    title: item.title,
    createdAt: item.created_at,
    state:
      item.merged === true || typeof item.pull_request?.merged_at === "string"
        ? "merged"
        : state === "open" && item.draft === true
          ? "draft"
          : state,
    author: typeof user?.login === "string" ? user.login : "ghost",
    ...(typeof user?.name === "string" && user.name ? { authorName: user.name } : {}),
    ...(avatar?.origin === "https://avatars.githubusercontent.com" &&
    !avatar.username &&
    !avatar.password
      ? { avatarUrl: avatar.href }
      : {}),
  };
}

async function loadItem(
  target: GithubItem,
  gh: typeof runGh,
  fetchPublic: (href: string, options: RequestInit) => Promise<Response>,
) {
  const { owner, repo, number } = target;
  // GitHub redirects /issues/N and /pull/N to whichever kind N really is, so resolve either.
  const fields =
    "title state created_at:createdAt user:author{login avatar_url:avatarUrl(size:64) ... on User{name}}";
  const query = `query($owner:String!,$repo:String!,$number:Int!){
    repository(owner:$owner,name:$repo){item:issueOrPullRequest(number:$number){ kind:__typename
      ... on Issue{${fields}}
      ... on PullRequest{${fields} draft:isDraft merged}
    }}
  }`;
  try {
    const stdout = await gh([
      "api",
      "--hostname",
      "github.com",
      "graphql",
      "-f",
      `query=${query}`,
      "-f",
      `owner=${owner}`,
      "-f",
      `repo=${repo}`,
      "-F",
      `number=${number}`,
    ]);
    return parsePreview(JSON.parse(stdout)?.data?.repository?.item);
  } catch (error) {
    const failure = error as { code?: string | number; stderr?: string };
    if (
      failure.code !== "ENOENT" &&
      failure.code !== 4 &&
      !/HTTP 401|gh auth login/i.test(failure.stderr ?? "")
    )
      return null;
  }
  const response = await fetchPublic(
    `https://api.github.com/repos/${owner}/${repo}/issues/${number}`,
    {
      credentials: "omit",
      redirect: "error",
      headers: {
        Accept: "application/vnd.github+json",
        "User-Agent": "Overseer",
      },
      signal: AbortSignal.timeout(timeout),
    },
  );
  if (!response.ok) {
    await response.body?.cancel();
    return null;
  }
  return parsePreview(JSON.parse(await readBoundedResponseText(response, 512 * 1024)));
}

export function createGithubPreviewLookup({
  gh = runGh,
  fetchPublic = (href: string, options: RequestInit) => fetch(href, options),
  now = Date.now,
} = {}) {
  const cache = new Map<string, { preview: GithubPreview | null; expires: number }>();
  const pending = new Map<string, Promise<GithubPreview | null>>();
  return async (href: unknown) => {
    const target = parseWebLink(href)?.item;
    if (!target) return null;
    const key = `${target.owner}/${target.repo}/${target.number}`.toLowerCase();
    const hit = cache.get(key);
    if (hit && hit.expires > now()) return hit.preview;
    const existing = pending.get(key);
    if (existing) return existing;
    if (pending.size >= 8) return null;
    const request = loadItem(target, gh, fetchPublic).catch(() => null);
    pending.set(key, request);
    const preview = await request;
    pending.delete(key);
    cache.delete(key);
    if (cache.size >= 128) cache.delete(cache.keys().next().value!);
    cache.set(key, { preview, expires: now() + (preview ? 300_000 : 30_000) });
    return preview;
  };
}
