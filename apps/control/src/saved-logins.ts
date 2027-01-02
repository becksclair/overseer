import { parse } from "tldts";

export const loginFields = ["username", "password", "one_time_code"] as const;
export type LoginField = (typeof loginFields)[number];

/** A login in the owner's password manager, without its secrets. */
export type SavedLogin = {
  id: string;
  title: string;
  vault: string;
  websites: { url: string; autofillBehavior?: string }[];
};
export type SavedLogins = {
  list(): Promise<SavedLogin[]>;
  /** Logs already leave a password or code out when it is returned. Undefined if there is none. */
  read(login: SavedLogin, field: LoginField): Promise<string | undefined>;
};

export type LoginChoice = Pick<SavedLogin, "id" | "title" | "vault">;
export type FoundLogin =
  | { kind: "found"; login: SavedLogin; others: LoginChoice[] }
  | { kind: "refused"; reason: string; logins?: LoginChoice[] };

const choice = ({ id, title, vault }: SavedLogin): LoginChoice => ({ id, title, vault });
const names: Record<LoginField, string> = {
  username: "user name",
  password: "password",
  one_time_code: "one-time code",
};

/** The saved login for the page at this address, or why none was chosen. */
export async function findLogin(
  logins: SavedLogins,
  address: string,
  wanted: string | undefined,
): Promise<FoundLogin> {
  const page = webAddress(address);
  if (!page) return { kind: "refused", reason: "This is not a web page with a login of its own." };
  let saved: SavedLogin[];
  try {
    saved = await logins.list();
  } catch (error) {
    return { kind: "refused", reason: unreadable(error) };
  }

  const fitting = saved
    .map((login) => ({
      login,
      fit: Math.max(0, ...login.websites.map((site) => fitOf(site, page))),
    }))
    .filter(({ fit }) => fit > 0);
  const best = Math.max(...fitting.map(({ fit }) => fit));
  const chosen = wanted
    ? fitting.filter(({ login }) => login.id === wanted || login.title === wanted)
    : fitting.filter(({ fit }) => fit === best);
  const [only, another] = chosen;
  if (only && !another)
    return {
      kind: "found",
      login: only.login,
      others: fitting.filter((entry) => entry !== only).map(({ login }) => choice(login)),
    };
  if (!fitting.length)
    return {
      kind: "refused",
      reason: `None of the saved logins you can use belongs to ${page.host}.`,
    };
  return {
    kind: "refused",
    reason: wanted
      ? `That login does not belong to ${page.host}. Choose one of these by its id.`
      : `Several saved logins belong to ${page.host}. Choose one by its id, and ask the owner if you do not know which.`,
    logins: (another ? chosen : fitting).map(({ login }) => choice(login)),
  };
}

/** The value to fill in, or why there is none. */
export async function readLogin(
  logins: SavedLogins,
  login: SavedLogin,
  field: LoginField,
): Promise<{ value: string } | { reason: string }> {
  try {
    const value = await logins.read(login, field);
    return value ? { value } : { reason: `"${login.title}" has no ${names[field]} saved.` };
  } catch (error) {
    return { reason: unreadable(error) };
  }
}

const unreadable = (error: unknown) =>
  `1Password could not be read: ${error instanceof Error ? error.message : "unknown error"}`;

function webAddress(address: string) {
  const url = URL.parse(address);
  return url && (url.protocol === "https:" || url.protocol === "http:") ? url : undefined;
}

/**
 * How well a saved website fits the page, as 1Password fills it in itself: 2 for the same host, 1 for
 * another part of the same website, 0 for neither. Sites under a shared suffix, such as two users of
 * github.io, are different websites.
 */
function fitOf({ url, autofillBehavior }: SavedLogin["websites"][number], page: URL) {
  if (autofillBehavior === "Never") return 0;
  const hasScheme = /^[a-z][a-z\d+.-]*:\/\//iu.test(url);
  const site = webAddress(hasScheme ? url : `${page.protocol}//${url}`);
  if (!site) return 0;
  const domain = domainOf(page);
  // A login for an encrypted website never goes out over a page that is not. One saved without
  // http:// or https:// counts as encrypted, except for a device on the home network.
  if (page.protocol === "http:" && (hasScheme ? site.protocol === "https:" : domain)) return 0;
  if (autofillBehavior === "ExactDomain") return site.host === page.host ? 2 : 0;
  if (bare(site) === bare(page)) return 2;
  return domain && domain === domainOf(site) ? 1 : 0;
}

const bare = ({ hostname }: URL) => hostname.replace(/^www\./u, "");

/** The part that somebody registered, such as example.co.uk. Nothing for an IP address or a local name. */
function domainOf({ hostname }: URL) {
  const { domain, isIcann, isPrivate } = parse(hostname, { allowPrivateDomains: true });
  return isIcann || isPrivate ? domain : null;
}
