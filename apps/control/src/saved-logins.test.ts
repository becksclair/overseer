import { expect, test } from "bun:test";
import { findLogin, type SavedLogin, type SavedLogins } from "./saved-logins.ts";

const login = (id: string, url: string, autofillBehavior = "AnywhereOnWebsite"): SavedLogin => ({
  id,
  title: `Login ${id}`,
  vault: "Home",
  websites: [{ url, autofillBehavior }],
});
const holding = (...saved: SavedLogin[]): SavedLogins => ({
  list: async () => saved,
  read: async () => undefined,
});
const fits = async (saved: SavedLogin, page: string) =>
  (await findLogin(holding(saved), page, undefined)).kind === "found";

test.each([
  ["https://www.library.example.com/login", "https://library.example.com"],
  ["https://library.example.com/login", "library.example.com"],
  // Saved at one address of a website and asked for at another.
  ["https://account.example.co.uk/signin", "https://mail.example.co.uk"],
  ["https://idp.example.com/", "https://example.com/start?x=1"],
  // Devices at home.
  ["http://192.168.1.20:8123/auth", "http://192.168.1.20:8123"],
  ["http://192.168.1.20:8123/auth", "192.168.1.20:8123"],
  ["http://nas.local/", "nas.local"],
  ["http://localhost:3000/", "http://localhost:3000"],
  // A website that was saved without encryption before it had any.
  ["https://example.com/", "http://example.com"],
])("a page at %s gets the login saved for %s", async (page, site) => {
  expect(await fits(login("a", site), page)).toBe(true);
});

test.each([
  ["https://example.com.login.test/", "https://example.com"],
  ["https://notexample.com/", "https://example.com"],
  ["https://other.co.uk/", "https://example.co.uk"],
  ["https://someone.github.io/", "https://another.github.io"],
  ["http://example.com/login", "https://example.com"],
  ["http://example.com/login", "example.com"],
  ["http://192.168.1.21/", "http://192.168.1.20"],
  ["http://pi.local/", "nas.local"],
  ["about:blank", "https://example.com"],
  ["file:///home/example.com/login.html", "https://example.com"],
])("a page at %s does not get the login saved for %s", async (page, site) => {
  expect(await fits(login("a", site), page)).toBe(false);
});

test("a login keeps the filling rule that it has in 1Password", async () => {
  const page = "https://mail.example.com:8443/login";
  expect(await fits(login("a", "https://example.com", "ExactDomain"), page)).toBe(false);
  expect(await fits(login("a", "https://mail.example.com", "ExactDomain"), page)).toBe(false);
  expect(await fits(login("a", "https://mail.example.com:8443", "ExactDomain"), page)).toBe(true);
  expect(await fits(login("a", "mail.example.com:8443", "ExactDomain"), page)).toBe(true);
  expect(await fits(login("a", "https://mail.example.com:8443", "Never"), page)).toBe(false);
});

test("the login for exactly this host comes first, and the others stay within reach", async () => {
  const logins = holding(
    login("photos", "https://photos.example.com"),
    login("music", "https://music.example.com"),
    login("bank", "https://bank.test"),
  );
  const page = "https://photos.example.com/login";
  expect(await findLogin(logins, page, undefined)).toMatchObject({
    kind: "found",
    login: { id: "photos" },
    others: [{ id: "music", title: "Login music", vault: "Home" }],
  });
  expect(await findLogin(logins, page, "music")).toMatchObject({ login: { id: "music" } });
  const other = await findLogin(logins, page, "bank");
  expect(other).toMatchObject({ kind: "refused", logins: [{ id: "photos" }, { id: "music" }] });
});

test("two logins for one site are named, so that she can choose or ask", async () => {
  const logins = holding(login("hers", "https://example.com"), login("ana", "https://example.com"));
  const found = await findLogin(logins, "https://example.com/", undefined);
  expect(found).toMatchObject({ kind: "refused", logins: [{ id: "hers" }, { id: "ana" }] });
});

test("says why 1Password could not be read", async () => {
  const logins = { ...holding(), list: () => Promise.reject(new Error("Token file is missing.")) };
  const found = await findLogin(logins, "https://example.com/", undefined);
  expect(found).toEqual({
    kind: "refused",
    reason: "1Password could not be read: Token file is missing.",
  });
});
