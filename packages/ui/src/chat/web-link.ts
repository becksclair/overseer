export interface GithubItem {
  owner: string;
  repo: string;
  number: string;
  pull: boolean;
}

/** Recognize the same GitHub targets when formatting a link and when reading its metadata. */
export function parseWebLink(
  href: unknown,
): { href: string; github: boolean; item: GithubItem | null } | null {
  if (typeof href !== "string") return null;
  let url: URL;
  try {
    url = new URL(href);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  const github =
    (url.host === "github.com" || url.host === "www.github.com") && !url.username && !url.password;
  const match =
    github && /^\/([\w.-]+)\/([\w.-]+)\/(issues|pull)\/([1-9]\d{0,9})(?:\/|$)/.exec(url.pathname);
  const item =
    match && Number(match[4]) <= 2_147_483_647
      ? { owner: match[1]!, repo: match[2]!, pull: match[3] === "pull", number: match[4]! }
      : null;
  return { href: url.href, github, item };
}
