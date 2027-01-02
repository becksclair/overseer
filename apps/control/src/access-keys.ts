/** What a key has behind its first letters and a name does not, such as `sk-hynix-platinum-p41-2tb`. */
const RUN = String.raw`(?:(?=[A-Za-z]*\d)[A-Za-z0-9]{16}|[A-Za-z0-9]{24})`;
/** Real credentials by how their issuer begins them, and those that a request signs in with. */
const CREDENTIALS = new RegExp(
  [
    String.raw`(?<![\w-])(?:(?:sk|ek|rk|pk|fw)[-_]|hf_|npm_|ops_)[\w-]*?${RUN}[\w-]*`,
    String.raw`(?<![\w-])(?:gh[opsur]_[A-Za-z0-9]{16}|github_pat_\w{16}|glpat-[\w-]{16}|ops_eyJ|AIza[\w-]{30}|xox[abeoprs]-[\w-]{10})[\w-]*`,
    // A signed link names the id of a key, which opens nothing by itself.
    String.raw`(?<![\w-]|Credential=|AccessKeyId=)(?:AKIA|ASIA)[A-Z0-9]{16}(?!\w)`,
    String.raw`-----BEGIN [A-Z ]*PRIVATE KEY-----(?:[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----)?`,
    String.raw`\b(?:[Bb]earer|BEARER)[\s+]+(?=[\w.~/=-]*\d|[A-Za-z]{24})[\w.~/=-]{12,}`,
    String.raw`\b(?:[Bb]asic|BASIC)[\s+]+(?<login>[A-Za-z0-9+/]{8,}={0,2})`,
  ].join("|"),
  "gu",
);
/** `Basic` is also an ordinary word. Only a name and a password decode to text with a colon. */
const isLogin = (encoded: string) =>
  /^[^\p{C}\uFFFD]*:[^\p{C}\uFFFD]*$/u.test(Buffer.from(encoded, "base64").toString());

/** A text without the real credentials in it. Everything else stays, such as a phone number. */
export const withoutAccessKeys = (text: string) =>
  text.replace(CREDENTIALS, (found, ...rest) => {
    const { login } = rest.at(-1) as { login?: string };
    return login && !isLogin(login) ? found : "[key]";
  });

export const holdsAccessKey = (text: string) => withoutAccessKeys(text) !== text;

/** A name and a password in an address. Only a request to its host may have them. */
const LOGIN_IN_ADDRESS = /(?<=:\/\/)[^\s/?#@"<>]+:[^\s/?#"<>]*@/gu;

/** A text for a result or a record, whose addresses still name the page but not the login for it. */
export const withoutLogins = (text: string) => text.replace(LOGIN_IN_ADDRESS, "");

/** What is stored and shown of what she writes by the way, where she can name either. */
export const withoutKeysAndLogins = (text: string) => withoutLogins(withoutAccessKeys(text));

export const holdsLogin = (text: string) => withoutLogins(text) !== text;
