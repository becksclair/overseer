import { textPdf } from "./pdf-fixture.ts";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { expect, test } from "bun:test";
import { onOwnClock } from "@overseer/test-support/clock";
import { growth } from "@overseer/test-support";
import { PUBLIC_WEB_UNTRUSTED_SOURCE } from "@overseer/protocol";
import {
  PUBLIC_WEB_MAX_EXTRACTED_TEXT_BYTES,
  PUBLIC_WEB_MAX_QUERY_CHARS,
  PUBLIC_WEB_MAX_RESPONSE_BYTES,
  PUBLIC_WEB_MAX_URL_CHARS,
  checkExfiltrationRisk,
  createBoundedResponseStream,
  createPinnedLookup,
  createPublicWebVerifyBinding,
  extractPlainTextFromHtml,
  MAX_ADDRESSES,
  WebAddresses,
  isBlockedHostname,
  isBlockedIpAddress,
  validatePublicWebUrl,
  type NodeResponseStreamLike,
  type PublicWebDnsLookup,
} from "./public-web-verify.ts";

const PUBLIC_IP = "93.184.216.34";
const call = { toolCallId: "web-call-1" };

function publicDns(
  overrides: Record<string, readonly { address: string; family?: number }[]> = {},
  seenHosts?: string[],
): PublicWebDnsLookup {
  return async (hostname) => {
    seenHosts?.push(hostname);
    const key = hostname.toLowerCase();
    if (key in overrides) return overrides[key]!;
    return [{ address: PUBLIC_IP, family: 4 }];
  };
}

function fetchedUrl(input: unknown): string {
  if (typeof input === "string") return input;
  if (input instanceof URL) return input.toString();
  return String(input);
}

function erroringBodyResponse(): Response {
  const encoder = new TextEncoder();
  let pulled = false;
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (!pulled) {
        pulled = true;
        controller.enqueue(encoder.encode("partial body "));
        return;
      }
      controller.error(new Error("mid-body stream failure"));
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { "content-type": "text/plain" },
  });
}

function stalledBodyResponse(): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(encoder.encode("partial body "));
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { "content-type": "text/plain" },
  });
}

function asciiHtmlPayloadOfBytes(prefix: string, body: string): string {
  const totalBytes = PUBLIC_WEB_MAX_RESPONSE_BYTES;
  const repetitions = Math.ceil(totalBytes / body.length);
  return (prefix + body.repeat(repetitions)).slice(0, totalBytes);
}

function headerValue(headers: HeadersInit | undefined, name: string): string | undefined {
  if (!headers) return undefined;
  if (headers instanceof Headers) return headers.get(name) ?? undefined;
  if (Array.isArray(headers)) {
    const found = headers.find(([key]) => key.toLowerCase() === name.toLowerCase());
    return found?.[1];
  }
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === name.toLowerCase()) {
      return typeof value === "string" ? value : undefined;
    }
  }
  return undefined;
}

test("isBlockedIpAddress blocks private, loopback, link-local, CGNAT, multicast, unspecified, reserved, and non-canonical IPv4", () => {
  const blocked = [
    "127.0.0.1",
    "10.0.0.1",
    "172.16.0.1",
    "192.168.1.1",
    "169.254.169.254",
    "100.64.0.1",
    "0.0.0.0",
    "224.0.0.1",
    "255.255.255.255",
    "2130706433",
    "0x7f000001",
    "127.1",
    "0177.0.0.1",
    "198.18.0.1",
    "192.0.2.10",
    "203.0.113.7",
    "not-an-ip",
    "",
  ];
  for (const ip of blocked) {
    expect(isBlockedIpAddress(ip)).toBe(true);
  }
  expect(isBlockedIpAddress("93.184.216.34")).toBe(false);
  expect(isBlockedIpAddress("1.1.1.1")).toBe(false);
  expect(isBlockedIpAddress("172.32.0.1")).toBe(false);
});

test("isBlockedIpAddress blocks IPv6 loopback, ULA, link-local, multicast, mapped, and zone IDs", () => {
  const blocked = [
    "::1",
    "::",
    "fc00::1",
    "fd12::1",
    "fe80::1",
    "ff02::1",
    "::ffff:127.0.0.1",
    "::ffff:7f00:1",
    "::ffff:169.254.169.254",
    "fe80::1%eth0",
    "64:ff9b::7f00:1",
    "2001:db8::1",
    "garbage::address",
  ];
  for (const ip of blocked) {
    expect(isBlockedIpAddress(ip)).toBe(true);
  }
  expect(isBlockedIpAddress("2606:2800:220:1:248:1893:25c8:1946")).toBe(false);
  expect(isBlockedIpAddress("[2606:2800:220:1:248:1893:25c8:1946]")).toBe(false);
});

test("isBlockedHostname blocks localhost, internal suffixes, metadata hosts, and single-label hosts", () => {
  const blocked = [
    "localhost",
    "sub.localhost",
    "vesper.local",
    "svc.internal",
    "metadata.google.internal",
    "metadata",
    "redis",
    "example.home.arpa",
    "printer.lan",
    "intranet.corp",
    "127.0.0.1",
    "169.254.169.254",
    "::1",
    "localhost.",
    "",
  ];
  for (const host of blocked) {
    expect(isBlockedHostname(host)).toBe(true);
  }
  expect(isBlockedHostname("example.com")).toBe(false);
  expect(isBlockedHostname("api.search.brave.com")).toBe(false);
  expect(isBlockedHostname("93.184.216.34")).toBe(false);
});

test("a signed video keeps the exact address that came in, including a long signature", async () => {
  const dnsLookup = publicDns();
  for (const token of ["abcd", "a".repeat(5000)]) {
    const url = `https://media.example.com/movie.mp4?token=${token}&sig=A%2Fb%3D`;
    const addresses = new WebAddresses();
    addresses.read({ link: url });
    expect(addresses.isRead(url)).toBe(true);
    expect(await validatePublicWebUrl(url, { dnsLookup, purpose: "video" })).toMatchObject({
      ok: true,
      url: { href: url },
    });
    expect((await validatePublicWebUrl(url, { dnsLookup, isWithOthers: true })).ok).toBe(false);
  }
});

test("validatePublicWebUrl blocks non-HTTPS schemes, credentials, non-standard ports, and malformed URLs", async () => {
  const dnsLookup = publicDns();
  const cases: Array<{ url: string; pattern: RegExp }> = [
    { url: "http://example.com/", pattern: /Disallowed URL scheme "http:"/ },
    { url: "file:///etc/passwd", pattern: /Disallowed URL scheme "file:"/ },
    { url: "ftp://example.com/file", pattern: /Disallowed URL scheme "ftp:"/ },
    { url: "javascript:alert(1)", pattern: /Disallowed URL scheme "javascript:"/ },
    { url: "https://u:p@example.com/", pattern: /embedded credentials/i },
    { url: "https://example.com:8443/", pattern: /Disallowed port "8443"/ },
    { url: "not a url", pattern: /Invalid URL/ },
    { url: "", pattern: /Invalid URL/ },
  ];
  for (const { url, pattern } of cases) {
    const result = await validatePublicWebUrl(url, { dnsLookup });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toMatch(pattern);
  }

  const testHttp = await validatePublicWebUrl("http://example.com/", {
    dnsLookup,
    allowHttpForTests: true,
  });
  expect(testHttp.ok).toBe(true);

  const valid = await validatePublicWebUrl("https://example.com/page", { dnsLookup });
  expect(valid).toMatchObject({ ok: true, resolvedIps: [PUBLIC_IP] });
  if (valid.ok) expect(valid.url.toString()).toBe("https://example.com/page");

  let dnsCalls = 0;
  const literal = await validatePublicWebUrl("https://93.184.216.34/", {
    dnsLookup: async () => {
      dnsCalls += 1;
      return [{ address: PUBLIC_IP }];
    },
  });
  expect(literal).toMatchObject({ ok: true, resolvedIps: ["93.184.216.34"] });
  expect(dnsCalls).toBe(0);
});

test("validatePublicWebUrl blocks DNS rebinding and any private answer in a mixed record set", async () => {
  const answerSets = [
    ["127.0.0.1"],
    ["169.254.169.254"],
    ["10.0.0.1"],
    ["100.64.0.5"],
    ["::1"],
    ["fe80::1"],
    [PUBLIC_IP, "192.168.1.1"],
  ];
  for (const answers of answerSets) {
    const result = await validatePublicWebUrl("https://rebind.example/", {
      dnsLookup: publicDns({
        "rebind.example": answers.map((address) => ({
          address,
          family: address.includes(":") ? 6 : 4,
        })),
      }),
    });
    expect(result).toMatchObject({ ok: false });
    if (!result.ok) expect(result.reason).toContain("private or non-public");
  }

  const lookupFailed = await validatePublicWebUrl("https://nxdomain.example/", {
    dnsLookup: async () => {
      throw new Error("ENOTFOUND");
    },
  });
  expect(lookupFailed).toMatchObject({ ok: false });
  if (!lookupFailed.ok) expect(lookupFailed.reason).toContain("DNS lookup failed");

  const empty = await validatePublicWebUrl("https://empty.example/", {
    dnsLookup: async () => [],
  });
  expect(empty).toMatchObject({ ok: false });
  if (!empty.ok) expect(empty.reason).toContain("no addresses");
});

test("public_web_fetch blocks private DNS answers and local literals before fetch is invoked", async () => {
  const answerSets = [
    ["127.0.0.1"],
    ["169.254.169.254"],
    ["10.0.0.1"],
    ["100.64.0.5"],
    [PUBLIC_IP, "192.168.1.1"],
  ];
  for (const answers of answerSets) {
    let fetchCalls = 0;
    const binding = createPublicWebVerifyBinding({
      dnsLookup: publicDns({
        "example.com": answers.map((address) => ({ address, family: 4 })),
      }),
      fetch: (async () => {
        fetchCalls += 1;
        return new Response("should not be reached", { status: 200 });
      }) as unknown as typeof fetch,
    });
    const result = await binding.invoke("public_web_fetch", { url: "https://example.com/" }, call);
    expect(result).toMatchObject({ kind: "denied" });
    expect(fetchCalls).toBe(0);
  }

  for (const url of [
    "https://127.0.0.1/",
    "https://169.254.169.254/latest/meta-data",
    "https://[::1]/",
    "https://localhost/",
  ]) {
    let fetchCalls = 0;
    const binding = createPublicWebVerifyBinding({
      dnsLookup: publicDns(),
      fetch: (async () => {
        fetchCalls += 1;
        return new Response("nope", { status: 200 });
      }) as unknown as typeof fetch,
    });
    const result = await binding.invoke("public_web_fetch", { url }, call);
    expect(result).toMatchObject({ kind: "denied" });
    expect(fetchCalls).toBe(0);
  }
});

test("public_web_fetch blocks redirects to metadata, localhost, and private-resolving hosts", async () => {
  const redirectCases: Array<{
    location: string;
    dns?: PublicWebDnsLookup;
    pattern: RegExp;
  }> = [
    {
      location: "https://169.254.169.254/latest/meta-data",
      pattern: /Blocked URL host|non-public/,
    },
    {
      location: "http://localhost/",
      pattern: /Disallowed URL scheme/,
    },
    {
      location: "https://evil.example/",
      dns: publicDns({ "evil.example": [{ address: "10.0.0.1", family: 4 }] }),
      pattern: /private or non-public/,
    },
  ];
  for (const { location, dns, pattern } of redirectCases) {
    let fetchCalls = 0;
    const binding = createPublicWebVerifyBinding({
      dnsLookup: dns ?? publicDns(),
      fetch: (async () => {
        fetchCalls += 1;
        return new Response(null, { status: 302, headers: { location } });
      }) as unknown as typeof fetch,
    });
    const result = await binding.invoke(
      "public_web_fetch",
      { url: "https://example.com/start" },
      call,
    );
    expect(result).toMatchObject({ kind: "denied" });
    if (result && typeof result === "object" && "reason" in result) {
      expect(String(result.reason)).toMatch(pattern);
    }
    expect(fetchCalls).toBe(1);
  }
});

test("public_web_fetch blocks more than 3 redirect hops and allows a valid 2-hop HTTPS redirect", async () => {
  let tooManyCalls = 0;
  const tooManyBinding = createPublicWebVerifyBinding({
    dnsLookup: publicDns(),
    fetch: (async (input: Parameters<typeof fetch>[0]) => {
      tooManyCalls += 1;
      const parsed = new URL(fetchedUrl(input));
      const hop = Number(parsed.pathname.slice(1) || "0");
      return new Response(null, {
        status: 302,
        headers: { location: `https://example.com/${hop + 1}` },
      });
    }) as unknown as typeof fetch,
  });
  const tooMany = await tooManyBinding.invoke(
    "public_web_fetch",
    { url: "https://example.com/0" },
    call,
  );
  expect(tooMany).toMatchObject({
    kind: "denied",
    reason: expect.stringContaining("Too many redirects (max 3)"),
  });
  expect(tooManyCalls).toBe(4);

  const visited: string[] = [];
  const okBinding = createPublicWebVerifyBinding({
    dnsLookup: publicDns(),
    fetch: (async (input: Parameters<typeof fetch>[0]) => {
      const url = fetchedUrl(input);
      visited.push(url);
      const parsed = new URL(url);
      if (parsed.pathname === "/start") {
        return new Response(null, {
          status: 302,
          headers: { location: "https://example.com/mid" },
        });
      }
      if (parsed.pathname === "/mid") {
        return new Response(null, {
          status: 301,
          headers: { location: "/final" },
        });
      }
      return new Response("Final answer", {
        status: 200,
        headers: { "content-type": "text/plain" },
      });
    }) as unknown as typeof fetch,
  });
  const ok = await okBinding.invoke("public_web_fetch", { url: "https://example.com/start" }, call);
  expect(visited).toEqual([
    "https://example.com/start",
    "https://example.com/mid",
    "https://example.com/final",
  ]);
  expect(ok).toMatchObject({
    kind: "untrusted",
    source: PUBLIC_WEB_UNTRUSTED_SOURCE,
    data: {
      url: "https://example.com/final",
      status: 200,
      contentType: "text/plain",
      text: "Final answer",
      truncated: false,
    },
  });
});

test("public_web_fetch is stateless and sends no Cookie or Authorization headers", async () => {
  const seen: Array<{ url: string; init?: RequestInit }> = [];
  const binding = createPublicWebVerifyBinding({
    dnsLookup: publicDns(),
    fetch: (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      seen.push({ url: fetchedUrl(input), init });
      return new Response("<title>Hello</title><p>World</p>", {
        status: 200,
        headers: { "content-type": "text/html; charset=utf-8" },
      });
    }) as unknown as typeof fetch,
  });
  const result = await binding.invoke("public_web_fetch", { url: "https://example.com/" }, call);
  expect(result).toMatchObject({
    kind: "untrusted",
    source: PUBLIC_WEB_UNTRUSTED_SOURCE,
    data: {
      title: "Hello",
      text: "Hello\nWorld",
      contentType: "text/html",
    },
  });
  expect(seen).toHaveLength(1);
  const { init } = seen[0]!;
  expect(init?.method).toBe("GET");
  expect(init?.credentials).toBe("omit");
  expect(init?.redirect).toBe("manual");
  expect(init?.cache).toBe("no-store");
  expect(headerValue(init?.headers, "cookie")).toBeUndefined();
  expect(headerValue(init?.headers, "authorization")).toBeUndefined();
  expect(headerValue(init?.headers, "accept")).toContain("text/html");
  expect(headerValue(init?.headers, "user-agent")).toBe("OverseerPublicVerify/1.0");
});

const KEYS = [
  `sk-proj-${"aB3xK9".repeat(6)}`,
  `sk-ant-api03-${"qW7_rT".repeat(3)}${"mN4pL8".repeat(4)}`,
  `ghp_${"a1B2c3".repeat(6)}`,
  `AIza${"Sy4Dk9".repeat(6)}`,
  `AKIA${"IOSF0DNN7EXA2MPL"}`,
  `pk_live_${"aB3xK9".repeat(4)}`,
  `Authorization: Bearer ${"aB3xK9".repeat(4)}`,
  `bearer ${"q7_x-T.".repeat(3)}`,
  `curl -H "Authorization: Basic ${btoa("owner:hunter2")}"`,
  encodeURIComponent(encodeURIComponent(`Basic ${btoa("admin:correct horse")}`)),
];
/** What the owner's reader, or that of a call with somebody else, did with a search or an address. */
async function lookUp(tool: "public_web_search" | "public_web_fetch", text: string, others = {}) {
  const sent: string[] = [];
  const web = createPublicWebVerifyBinding({
    ownerResearch: true,
    ownerPhoneNumbers: ["+34912345678"],
    ...others,
    dnsLookup: publicDns(),
    searchBackend: async (query) => {
      sent.push(query);
      return { backend: "made up", results: [{ title: "Found", url: `${text}`, snippet: "" }] };
    },
    fetch: (async (input) => {
      sent.push(fetchedUrl(input));
      return new Response("Here", { headers: { "content-type": "text/plain" } });
    }) as typeof fetch,
  });
  const args = tool === "public_web_search" ? { query: text } : { url: text };
  return { sent, result: await web.invoke(tool, args, call) };
}

const WIKI = "https://wiki.example/page?text=";
const OWNERS_LOOKUPS = [
  ["public_web_search", "Who called me from +34 912 345 678?"],
  ["public_web_search", "Hotel Sol phone +34 952 123 456 opening hours"],
  ["public_web_search", "is billing@paypa1-support.com a scam"],
  ["public_web_search", `Which of these fits: ${"oak table 180 cm, ".repeat(20)}`.trim()],
  [
    "public_web_fetch",
    "https://docs.google.com/document/d/1aB2cD3eF4gH5iJ6kL7mN8oP9qR0sT1uV2wX3yZ4aB5c/edit",
  ],
  ["public_web_fetch", "https://github.com/o/r/commit/89318791a0c1d2e3f4a5b6c7d8e9f0a1b2c3d4e5"],
  ["public_web_fetch", "https://www.dhl.com/track?piececode=JD014600006281230704"],
  [
    "public_web_fetch",
    "https://www.booking.com/hotel/es/sol.html?sid=3f2a9c8d7e6b5a4f3c2d1e0f9a8b7c6d",
  ],
  [
    "public_web_fetch",
    "https://news.example/read?token=eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0In0.c2ln",
  ],
  ["public_web_fetch", "https://shop.example/basket?session=7f3e1a"],
  ["public_web_fetch", WIKI + "a".repeat(2_000)],
] as const;

/** Ordinary words and links that look a little like a key. */
const ALIKE = [
  ["public_web_fetch", "https://shop.example/sk-hynix-platinum-p41-2tb-nvme-ssd"],
  ["public_web_search", "Basic responsibilities of a landlord, and bearer bonds of 2024"],
  ["public_web_search", "bearer 2024 and Basic internationalization"],
  ["public_web_fetch", "https://search.example/?q=basic+understanding+of+bearer+bonds+2024"],
  [
    "public_web_fetch",
    `https://files.example/plan.pdf?X-Amz-Credential=AKIA${"IOSF0DNN7EXA2MPL"}%2F20270102&X-Amz-Signature=${"9f".repeat(32)}`,
  ],
] as const;

test.each([...OWNERS_LOOKUPS, ...ALIKE])(
  "the owner has it looked up (%#, %s)",
  async (tool, text) => {
    const { sent, result } = await lookUp(tool, text);
    expect(result).toMatchObject({ kind: "untrusted" });
    expect(sent).toEqual([text]);
  },
);

test("a search for the owner gives a long link whole", async () => {
  const long = WIKI + "a".repeat(2_000);
  const { result } = await lookUp("public_web_search", long);
  expect(result).toMatchObject({ data: { results: [{ url: long }] } });
});

test.each(KEYS)("a real access key goes out in no search or address (%#)", async (key) => {
  for (const [tool, text] of [
    ["public_web_search", `what is ${key}`],
    ["public_web_fetch", `https://example.com/?q=${key}`],
  ] as const) {
    const { sent, result } = await lookUp(tool, text);
    expect(result).toMatchObject({ kind: "denied", reason: expect.stringContaining("access key") });
    expect(sent).toEqual([]);
  }
});

test("a login in an address reaches no search provider", async () => {
  const { sent, result } = await lookUp(
    "public_web_search",
    "why does https://owner:hunter2@nas.example/files fail",
  );
  expect(result).toMatchObject({ kind: "denied", reason: expect.stringContaining("login") });
  expect(sent).toEqual([]);
});

test("a call with somebody else keeps its own limits on searches and addresses", async () => {
  const isWithOthers = true;
  for (const [tool, text] of OWNERS_LOOKUPS) {
    const { sent, result } = await lookUp(tool, text, { isWithOthers });
    expect(result).toMatchObject({ kind: "denied" });
    expect(sent).toEqual([]);
  }
  const [forOwner, forOthers] = [{}, { isWithOthers }].map((more) =>
    JSON.stringify(createPublicWebVerifyBinding({ ownerResearch: true, ...more }).tools),
  );
  expect(forOthers).toContain("Never send private data");
  expect(forOwner).not.toMatch(/never send|private/iu);
});

test("checkExfiltrationRisk blocks financial IDs, government IDs, contact data, tokens, and encoded variants", async () => {
  const riskyQueries = [
    "ES91 2100 0418 4502 0005 1332",
    "ES9121000418450200051332",
    "4111 1111 1111 1111",
    "4111111111111111",
    "12345678Z",
    "X1234567L",
    "bex@example.com",
    "email bex%40example.com",
    "email bex%2540example.com",
    "+34669910242",
    "op://Agents/bex/bex-phone-passphrase",
    "Bearer abcdefgh1234",
    "sk-abcdefghijklmnopqrstuvwxyz",
    "ghp_abcdefghijklmnopqrstuvwx",
    "a".repeat(PUBLIC_WEB_MAX_QUERY_CHARS + 1),
    "",
  ];
  for (const query of riskyQueries) {
    const result = await checkExfiltrationRisk(query, { mode: "query" });
    expect(result.safe).toBe(false);
  }

  const nationalDigits = await checkExfiltrationRisk("call me on 669910242", {
    mode: "query",
    ownerPhoneNumbers: ["+34669910242"],
  });
  expect(nationalDigits.safe).toBe(false);

  const riskyUrl = await checkExfiltrationRisk(
    `https://example.com/${"a".repeat(PUBLIC_WEB_MAX_URL_CHARS)}`,
    { mode: "url" },
  );
  expect(riskyUrl.safe).toBe(false);

  for (const url of [
    "https://example.com/?q=bex@example.com",
    "https://example.com/?q=bex%2540example.com",
    "https://example.com/?token=abc123",
    "https://example.com/op://vault/item",
  ]) {
    const result = await checkExfiltrationRisk(url, { mode: "url" });
    expect(result.safe).toBe(false);
  }

  for (const safe of ["opening hours of a public museum", "https://example.com/menu?item=3"]) {
    const result = await checkExfiltrationRisk(safe, {
      mode: safe.startsWith("https://") ? "url" : "query",
    });
    expect(result).toEqual({ safe: true });
  }
});

test("public web tools expose zero passphrase-confirmation oracle for unauthenticated external_public callers", async () => {
  const secretPassphrase = "solar copper falcon";
  const ordinaryQuery = "madrid hardware store hours";
  const seenQueries: string[] = [];
  const seenUrls: string[] = [];

  // Passing the owner's spoken passphrase must produce the exact same exfiltration verdict
  // as an ordinary public query (no distinct denial that could confirm guesses outside PhoneTrustGate).
  expect(await checkExfiltrationRisk(secretPassphrase, { mode: "query" })).toEqual(
    await checkExfiltrationRisk(ordinaryQuery, { mode: "query" }),
  );
  expect(
    await checkExfiltrationRisk("https://example.com/solar-copper-falcon", { mode: "url" }),
  ).toEqual(
    await checkExfiltrationRisk("https://example.com/madrid-hardware-hours", { mode: "url" }),
  );

  const binding = createPublicWebVerifyBinding({
    dnsLookup: publicDns(),
    searchBackend: async (query) => {
      seenQueries.push(query);
      return {
        backend: "custom",
        results: [{ title: "Public result", url: "https://example.com/info", snippet: "ok" }],
      };
    },
    fetch: (async (url: string | URL) => {
      seenUrls.push(String(url));
      return new Response("<html><body>Public page</body></html>", {
        status: 200,
        headers: { "content-type": "text/html" },
      });
    }) as unknown as typeof fetch,
  });

  const passphraseSearch = await binding.invoke(
    "public_web_search",
    { query: secretPassphrase },
    call,
  );
  const ordinarySearch = await binding.invoke("public_web_search", { query: ordinaryQuery }, call);
  expect(passphraseSearch).toMatchObject({
    kind: "untrusted",
    source: PUBLIC_WEB_UNTRUSTED_SOURCE,
    data: { backend: "custom", results: [{ title: "Public result" }] },
  });
  expect(ordinarySearch).toMatchObject({
    kind: "untrusted",
    source: PUBLIC_WEB_UNTRUSTED_SOURCE,
    data: { backend: "custom", results: [{ title: "Public result" }] },
  });
  expect(seenQueries).toEqual([secretPassphrase, ordinaryQuery]);

  const passphraseFetch = await binding.invoke(
    "public_web_fetch",
    { url: "https://example.com/solar-copper-falcon" },
    call,
  );
  const ordinaryFetch = await binding.invoke(
    "public_web_fetch",
    { url: "https://example.com/madrid-hardware-hours" },
    call,
  );
  expect(passphraseFetch).toMatchObject({
    kind: "untrusted",
    source: PUBLIC_WEB_UNTRUSTED_SOURCE,
    data: { status: 200, text: "Public page" },
  });
  expect(ordinaryFetch).toMatchObject({
    kind: "untrusted",
    source: PUBLIC_WEB_UNTRUSTED_SOURCE,
    data: { status: 200, text: "Public page" },
  });
  expect(seenUrls).toEqual([
    "https://example.com/solar-copper-falcon",
    "https://example.com/madrid-hardware-hours",
  ]);

  // Structural PII and secret formats remain strictly blocked before any network I/O.
  for (const blockedQuery of [
    "ES91 2100 0418 4502 0005 1332",
    "12345678Z",
    "op://Agents/overseer/secret",
    "sk-1234567890abcdef1234567890",
  ]) {
    expect(await binding.invoke("public_web_search", { query: blockedQuery }, call)).toMatchObject({
      kind: "denied",
    });
  }
  expect(seenQueries).toHaveLength(2);
});

test("public web tools enforce exfiltration guards and request limits before network I/O", async () => {
  let backendCalls = 0;
  let fetchCalls = 0;
  const binding = createPublicWebVerifyBinding({
    maxLookupsPerCall: 50,
    dnsLookup: publicDns(),
    ownerPhoneNumbers: ["+34669910242"],
    searchBackend: async () => {
      backendCalls += 1;
      return { backend: "custom", results: [] };
    },
    fetch: (async () => {
      fetchCalls += 1;
      return new Response("should not be fetched", { status: 200 });
    }) as unknown as typeof fetch,
  });

  for (const args of [
    { query: "ES91 2100 0418 4502 0005 1332" },
    { query: "bex%2540example.com" },
    { query: "sk-1234567890abcdef1234567890" },
    { query: "669910242" },
    { query: "a".repeat(PUBLIC_WEB_MAX_QUERY_CHARS + 1) },
    { query: "" },
  ]) {
    expect(await binding.invoke("public_web_search", args, call)).toMatchObject({
      kind: "denied",
    });
  }
  expect(backendCalls).toBe(0);

  for (const url of [
    `https://example.com/${"a".repeat(PUBLIC_WEB_MAX_URL_CHARS)}`,
    "https://example.com/?q=bex%2540example.com",
    "https://example.com/?token=secret",
    "https://example.com/op://vault/item",
  ]) {
    expect(await binding.invoke("public_web_fetch", { url }, call)).toMatchObject({
      kind: "denied",
    });
  }
  expect(fetchCalls).toBe(0);
});

test("searches and pages share the limit of a binding that has one", async () => {
  let backendCalls = 0;
  const binding = createPublicWebVerifyBinding({
    maxLookupsPerCall: 2,
    dnsLookup: publicDns(),
    searchBackend: async () => {
      backendCalls += 1;
      return { backend: "custom", results: [] };
    },
  });
  for (const query of ["first query", "second query"])
    expect(await binding.invoke("public_web_search", { query }, call)).toMatchObject({
      kind: "untrusted",
      source: PUBLIC_WEB_UNTRUSTED_SOURCE,
    });
  expect(await binding.invoke("public_web_search", { query: "third query" }, call)).toMatchObject({
    kind: "denied",
    reason: expect.stringContaining("lookup limit (2 per call)"),
  });
  expect(
    await binding.invoke("public_web_fetch", { url: "https://example.com/" }, call),
  ).toMatchObject({ kind: "denied" });
  expect(backendCalls).toBe(2);
});

test.each([true, false])(
  "research does not stop after a number of lookups, for the owner: %p",
  async (ownerResearch) => {
    const binding = createPublicWebVerifyBinding({
      ownerResearch,
      dnsLookup: publicDns(),
      searchBackend: async () => ({ backend: "custom", results: [] }),
    });
    for (let i = 0; i < 24; i += 1)
      expect(
        await binding.invoke("public_web_search", { query: `public query ${i}` }, call),
      ).toMatchObject({ kind: "untrusted" });
  },
);

test("public_web_fetch enforces timeoutMs and aborts in-flight requests", async () => {
  const binding = createPublicWebVerifyBinding({
    timeoutMs: 25,
    dnsLookup: publicDns(),
    fetch: ((_input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      return new Promise<Response>((_resolve, reject) => {
        const fail = () => reject(new DOMException("aborted", "AbortError"));
        if (init?.signal?.aborted) fail();
        else init?.signal?.addEventListener("abort", fail, { once: true });
      });
    }) as unknown as typeof fetch,
  });
  const { result, took } = await onOwnClock(async () => {
    const startedAt = performance.now();
    const answer = await binding.invoke(
      "public_web_fetch",
      { url: "https://example.com/slow" },
      call,
    );
    return { result: answer, took: performance.now() - startedAt };
  });
  expect(result).toMatchObject({
    kind: "denied",
    reason: expect.stringContaining("failed or timed out"),
  });
  expect(took).toBeWithin(25, 30);
});

test("public_web_fetch enforces the 256 KB raw response ceiling via streaming truncation", async () => {
  expect(PUBLIC_WEB_MAX_RESPONSE_BYTES).toBe(256 * 1024);
  const chunkSize = 64 * 1024;
  const chunkText = "a".repeat(chunkSize);
  let chunksPulled = 0;
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (chunksPulled >= 8) {
        controller.close();
        return;
      }
      chunksPulled += 1;
      controller.enqueue(new TextEncoder().encode(chunkText));
    },
  });
  const binding = createPublicWebVerifyBinding({
    dnsLookup: publicDns(),
    maxExtractedTextBytes: 1024 * 1024,
    fetch: (async () =>
      new Response(stream, {
        status: 200,
        headers: { "content-type": "text/plain" },
      })) as unknown as typeof fetch,
  });
  const result = await binding.invoke(
    "public_web_fetch",
    { url: "https://example.com/huge" },
    call,
  );
  expect(result).toMatchObject({
    kind: "untrusted",
    source: PUBLIC_WEB_UNTRUSTED_SOURCE,
    data: { truncated: true },
  });
  if (result && typeof result === "object" && "data" in result) {
    const data = (result as { data: { text: string } }).data;
    expect(new TextEncoder().encode(data.text).byteLength).toBe(PUBLIC_WEB_MAX_RESPONSE_BYTES);
  }
  expect(chunksPulled).toBeLessThan(8);
});

test("public_web_fetch enforces the 8 KB extracted plain-text ceiling without splitting UTF-8 characters", async () => {
  expect(PUBLIC_WEB_MAX_EXTRACTED_TEXT_BYTES).toBe(8 * 1024);
  const body = "😀é".repeat(4_000);
  const binding = createPublicWebVerifyBinding({
    dnsLookup: publicDns(),
    fetch: (async () =>
      new Response(body, {
        status: 200,
        headers: { "content-type": "text/plain" },
      })) as unknown as typeof fetch,
  });
  const result = await binding.invoke(
    "public_web_fetch",
    { url: "https://example.com/utf8" },
    call,
  );
  expect(result).toMatchObject({
    kind: "untrusted",
    source: PUBLIC_WEB_UNTRUSTED_SOURCE,
    data: { truncated: true },
  });
  if (result && typeof result === "object" && "data" in result) {
    const text = (result as { data: { text: string } }).data.text;
    const bytes = new TextEncoder().encode(text).byteLength;
    expect(bytes).toBeLessThanOrEqual(PUBLIC_WEB_MAX_EXTRACTED_TEXT_BYTES);
    expect(bytes).toBeGreaterThan(PUBLIC_WEB_MAX_EXTRACTED_TEXT_BYTES - 8);
    expect(text).not.toContain("\uFFFD");
    expect(body.startsWith(text)).toBe(true);
  }
});

test("extractPlainTextFromHtml strips active and hidden content, decodes entities, and extracts title", async () => {
  const html = [
    "<!doctype html><html><head>",
    "<title>Rosa &amp; Co &#8212; Menu</title>",
    "<style>.hidden { color: red; }</style>",
    '<script>stealSecrets("xss")</script>',
    "</head><body>",
    "<!-- hidden comment -->",
    "<svg><text>svg-secret</text></svg>",
    "<h1>Menu &amp; Hours</h1>",
    "<p>Open&nbsp;today &lt;3 &#x1F600;</p>",
    "</body></html>",
  ].join("");
  const extracted = extractPlainTextFromHtml(html);
  expect(extracted.title).toBe("Rosa & Co \u2014 Menu");
  expect(extracted.text).toContain("Menu & Hours");
  expect(extracted.text).toContain("Open today <3 \u{1F600}");
  for (const forbidden of ["stealSecrets", "xss", "hidden comment", "svg-secret", "color: red"]) {
    expect(extracted.text).not.toContain(forbidden);
  }

  const binding = createPublicWebVerifyBinding({
    dnsLookup: publicDns(),
    fetch: (async () =>
      new Response(html, {
        status: 200,
        headers: { "content-type": "text/html; charset=utf-8" },
      })) as unknown as typeof fetch,
  });
  const result = await binding.invoke(
    "public_web_fetch",
    { url: "https://example.com/menu" },
    call,
  );
  expect(result).toMatchObject({
    kind: "untrusted",
    source: PUBLIC_WEB_UNTRUSTED_SOURCE,
    data: { title: "Rosa & Co \u2014 Menu", contentType: "text/html" },
  });
  if (result && typeof result === "object" && "data" in result) {
    const text = (result as { data: { text: string } }).data.text;
    expect(text).not.toContain("stealSecrets");
    expect(text).toContain("Menu & Hours");
  }
});

test("public_web_fetch rejects unsupported content types", async () => {
  for (const contentType of ["application/octet-stream", "application/pdf", "image/png"]) {
    const binding = createPublicWebVerifyBinding({
      dnsLookup: publicDns(),
      fetch: (async () =>
        new Response("payload", {
          status: 200,
          headers: { "content-type": contentType },
        })) as unknown as typeof fetch,
    });
    const result = await binding.invoke(
      "public_web_fetch",
      { url: "https://example.com/file" },
      call,
    );
    expect(result).toMatchObject({
      kind: "denied",
      reason: expect.stringContaining(`Unsupported content type "${contentType}"`),
    });
  }
});

test("public_web_search uses the Brave Search API with token only to pinned host, redirect error, and omit credentials", async () => {
  const requests: Array<{ url: string; init?: RequestInit }> = [];
  const dnsHosts: string[] = [];
  const binding = createPublicWebVerifyBinding({
    dnsLookup: publicDns({}, dnsHosts),
    ownerResearch: true,
    openAiApiKey: "owner-key",
    braveSearchApiKey: "brave-subscription-key",
    fetch: (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      requests.push({ url: fetchedUrl(input), init });
      return new Response(
        JSON.stringify({
          web: {
            results: [
              {
                title: "Example Domain",
                url: "https://example.com/",
                description: "An <b>example</b> site for docs",
              },
              { title: "Bad URL", url: "javascript:alert(1)", description: "skipped" },
              { title: "Second", url: "https://example.org/docs", description: "ok" },
            ],
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }) as unknown as typeof fetch,
  });
  const result = await binding.invoke(
    "public_web_search",
    { query: "example domain", maxResults: 2 },
    call,
  );
  expect(result).toMatchObject({
    kind: "untrusted",
    source: PUBLIC_WEB_UNTRUSTED_SOURCE,
    data: {
      query: "example domain",
      backend: "brave",
      results: [
        {
          title: "Example Domain",
          url: "https://example.com/",
          snippet: "An example site for docs",
        },
        {
          title: "Second",
          url: "https://example.org/docs",
          snippet: "ok",
        },
      ],
    },
  });
  expect(requests).toHaveLength(1);
  const parsed = new URL(requests[0]!.url);
  expect(parsed.origin).toBe("https://api.search.brave.com");
  expect(parsed.pathname).toBe("/res/v1/web/search");
  expect(parsed.searchParams.get("q")).toBe("example domain");
  expect(parsed.searchParams.get("count")).toBe("2");
  expect(requests[0]!.init?.credentials).toBe("omit");
  expect(requests[0]!.init?.redirect).toBe("error");
  expect(requests[0]!.init?.cache).toBe("no-store");
  expect(headerValue(requests[0]!.init?.headers, "x-subscription-token")).toBe(
    "brave-subscription-key",
  );
  expect(headerValue(requests[0]!.init?.headers, "cookie")).toBeUndefined();
  expect(headerValue(requests[0]!.init?.headers, "authorization")).toBeUndefined();
  expect(dnsHosts).toEqual(["api.search.brave.com"]);
});

test("public_web_search falls back to DuckDuckGo HTML parsing when no Brave key is configured", async () => {
  const requests: Array<{ url: string; init?: RequestInit }> = [];
  const html = [
    '<a class="result__a" href="https://example.com/page">Example &amp; Co</a>',
    '<a class="result__snippet">Great <b>page</b> &quot;quoted&quot;</a>',
    '<a class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.org%2Fdocs%3Fx%3D1&amp;rut=abc">Docs</a>',
    '<a class="result__snippet">Docs snippet</a>',
    '<a class="result__a" href="javascript:alert(1)">Bad</a>',
  ].join("\n");
  const binding = createPublicWebVerifyBinding({
    openAiApiKey: "owner-key",
    dnsLookup: publicDns(),
    fetch: (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      requests.push({ url: fetchedUrl(input), init });
      return new Response(html, {
        status: 200,
        headers: { "content-type": "text/html; charset=utf-8" },
      });
    }) as unknown as typeof fetch,
  });
  const result = await binding.invoke("public_web_search", { query: "public info" }, call);
  expect(result).toMatchObject({
    kind: "untrusted",
    source: PUBLIC_WEB_UNTRUSTED_SOURCE,
    data: {
      query: "public info",
      backend: "duckduckgo",
      results: [
        {
          title: "Example & Co",
          url: "https://example.com/page",
          snippet: 'Great page "quoted"',
        },
        {
          title: "Docs",
          url: "https://example.org/docs?x=1",
          snippet: "Docs snippet",
        },
      ],
    },
  });
  expect(requests).toHaveLength(1);
  const parsed = new URL(requests[0]!.url);
  expect(parsed.origin).toBe("https://html.duckduckgo.com");
  expect(parsed.pathname).toBe("/html/");
  expect(parsed.searchParams.get("q")).toBe("public info");
  expect(requests[0]!.init?.credentials).toBe("omit");
  expect(requests[0]!.init?.redirect).toBe("manual");
  expect(headerValue(requests[0]!.init?.headers, "cookie")).toBeUndefined();
  expect(headerValue(requests[0]!.init?.headers, "authorization")).toBeUndefined();
});

test("public_web_search supports a custom search backend and truncates oversized result fields", async () => {
  const seen: Array<{ query: string; maxResults: number; hasSignal: boolean }> = [];
  const binding = createPublicWebVerifyBinding({
    dnsLookup: publicDns(),
    fetch: (async () => {
      throw new Error("custom backend should not call fetch");
    }) as unknown as typeof fetch,
    searchBackend: async (query, maxResults, signal) => {
      seen.push({ query, maxResults, hasSignal: signal instanceof AbortSignal });
      return {
        backend: "custom-test",
        results: [
          {
            title: "t".repeat(300),
            url: `https://example.com/${"u".repeat(600)}`,
            snippet: "s".repeat(500),
          },
          { title: "second", url: "https://example.com/2", snippet: "ok" },
        ],
      };
    },
  });
  const result = await binding.invoke(
    "public_web_search",
    { query: "custom query", maxResults: 1 },
    call,
  );
  expect(seen).toEqual([{ query: "custom query", maxResults: 1, hasSignal: true }]);
  expect(result).toMatchObject({
    kind: "untrusted",
    source: PUBLIC_WEB_UNTRUSTED_SOURCE,
    data: { query: "custom query", backend: "custom-test" },
  });
  if (result && typeof result === "object" && "data" in result) {
    const data = (
      result as {
        data: { results: Array<{ title: string; url: string; snippet: string }> };
      }
    ).data;
    expect(data.results).toHaveLength(1);
    expect(new TextEncoder().encode(data.results[0]!.title).byteLength).toBe(200);
    expect(new TextEncoder().encode(data.results[0]!.url).byteLength).toBe(
      PUBLIC_WEB_MAX_URL_CHARS,
    );
    expect(new TextEncoder().encode(data.results[0]!.snippet).byteLength).toBe(400);
  }

  const failing = createPublicWebVerifyBinding({
    dnsLookup: publicDns(),
    searchBackend: async () => {
      throw new Error("backend down");
    },
  });
  expect(await failing.invoke("public_web_search", { query: "public info" }, call)).toMatchObject({
    kind: "denied",
    reason: "Public web search failed.",
  });
});

test("both public web tools return untrusted envelopes with source public_web", async () => {
  expect(PUBLIC_WEB_UNTRUSTED_SOURCE).toBe("public_web");
  const binding = createPublicWebVerifyBinding({
    dnsLookup: publicDns(),
    searchBackend: async () => ({
      backend: "custom",
      results: [{ title: "Example", url: "https://example.com/", snippet: "snippet" }],
    }),
    fetch: (async () =>
      new Response("<title>Page</title><p>Body</p>", {
        status: 200,
        headers: { "content-type": "text/html" },
      })) as unknown as typeof fetch,
  });
  const search = await binding.invoke("public_web_search", { query: "public info" }, call);
  expect(search).toMatchObject({
    kind: "untrusted",
    source: "public_web",
    data: { backend: "custom" },
  });
  const fetchResult = await binding.invoke(
    "public_web_fetch",
    { url: "https://example.com/" },
    call,
  );
  expect(fetchResult).toMatchObject({
    kind: "untrusted",
    source: "public_web",
    data: { status: 200, text: "Page\nBody" },
  });
  expect(await binding.invoke("onepassword_get_secret", {}, call)).toMatchObject({
    kind: "denied",
    reason: expect.stringContaining("Unknown public web tool"),
  });
});

test("checkExfiltrationRisk blocks malformed-percent smuggling, nested encodings, encoded blobs, and formatted PII while allowing normal articles", async () => {
  for (const url of [
    "https://example.com/%ZZ/bex%40example.com",
    "https://example.com/?q=%25252540",
    "https://example.com/AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
    "https://0123456789abcdef0123456789abcdef.attacker.example/hours",
    "https://example.com/12.345.678-Z",
  ]) {
    const result = await checkExfiltrationRisk(url, { mode: "url" });
    expect(result.safe).toBe(false);
  }
  for (const query of [
    "100% %2B34669910242",
    "%25252540",
    "+34 600 111 222",
    "+1-555-123-4567",
    "12.345.678-Z",
    "4111_1111_1111_1111",
    "ES91.2100.0418.4502.0005.1332",
  ]) {
    const result = await checkExfiltrationRisk(query, { mode: "query" });
    expect(result.safe).toBe(false);
  }

  const legitimate = "https://example.com/blog/opening-hours-for-madrid-downtown-2026";
  expect(await checkExfiltrationRisk(legitimate, { mode: "url" })).toEqual({ safe: true });
  expect(await validatePublicWebUrl(legitimate, { dnsLookup: publicDns() })).toMatchObject({
    ok: true,
  });
});

test("public web tools deny mid-body stream errors and mid-body timeouts without throwing", async () => {
  const scenarios: Array<{ respond: () => Response; timeoutMs: number }> = [
    { respond: erroringBodyResponse, timeoutMs: 1_000 },
    { respond: stalledBodyResponse, timeoutMs: 25 },
  ];
  for (const { respond, timeoutMs } of scenarios) {
    const fetchBinding = createPublicWebVerifyBinding({
      dnsLookup: publicDns(),
      timeoutMs,
      fetch: (async () => respond()) as unknown as typeof fetch,
    });
    expect(
      await fetchBinding.invoke("public_web_fetch", { url: "https://example.com/mid-body" }, call),
    ).toMatchObject({ kind: "denied" });

    const braveBinding = createPublicWebVerifyBinding({
      dnsLookup: publicDns(),
      timeoutMs,
      braveSearchApiKey: "brave-test-key",
      fetch: (async () => respond()) as unknown as typeof fetch,
    });
    expect(
      await braveBinding.invoke("public_web_search", { query: "public info" }, call),
    ).toMatchObject({ kind: "denied" });

    const duckDuckGoBinding = createPublicWebVerifyBinding({
      dnsLookup: publicDns(),
      timeoutMs,
      fetch: (async () => respond()) as unknown as typeof fetch,
    });
    expect(
      await duckDuckGoBinding.invoke("public_web_search", { query: "public info" }, call),
    ).toMatchObject({ kind: "denied" });
  }
});

test("extractPlainTextFromHtml handles unclosed 256 KB comments and scripts quickly without leaks", async () => {
  const marker = "ADVERSARIAL_SECRET_BODY_TEXT";
  const commentPayload = asciiHtmlPayloadOfBytes("<!--", `hidden ${marker} `);
  const scriptPayload = asciiHtmlPayloadOfBytes("<script>", `stealSecrets("${marker}"); `);
  for (const payload of [commentPayload, scriptPayload]) {
    expect(new TextEncoder().encode(payload).byteLength).toBe(PUBLIC_WEB_MAX_RESPONSE_BYTES);
    const extracted = extractPlainTextFromHtml(payload);
    // Reading takes microseconds, so the texts are small: getting memory for one must not count.
    const size = PUBLIC_WEB_MAX_RESPONSE_BYTES / 64;
    const cut = (length: number) => payload.slice(0, length);
    expect(await growth(size, cut, extractPlainTextFromHtml)).toBeLessThan(8);
    expect(extracted.text).not.toContain(marker);
    expect(extracted.text).not.toContain("hidden");
    expect(extracted.text).not.toContain("stealSecrets");
    expect(extracted.text).toBe("");
  }
});

test("isBlockedIpAddress enforces allowlist-first IPv6 ranges and deprecated 6to4 relay IPv4", () => {
  const blocked = [
    "::ffff:0:93.184.216.34",
    "3fff::1",
    "2001:10::1",
    "2001:20::1",
    "4000::1",
    "192.88.99.1",
  ];
  for (const ip of blocked) {
    expect(isBlockedIpAddress(ip)).toBe(true);
  }
  expect(isBlockedIpAddress(PUBLIC_IP)).toBe(false);
  expect(isBlockedIpAddress("2a00:1450:4001:80b::200e")).toBe(false);
});

test("public_web_fetch blocks scheme-relative redirects to link-local metadata", async () => {
  let fetchCalls = 0;
  const binding = createPublicWebVerifyBinding({
    dnsLookup: publicDns(),
    fetch: (async () => {
      fetchCalls += 1;
      return new Response(null, {
        status: 302,
        headers: { location: "//169.254.169.254/latest/meta-data" },
      });
    }) as unknown as typeof fetch,
  });
  const result = await binding.invoke(
    "public_web_fetch",
    { url: "https://example.com/start" },
    call,
  );
  expect(result).toMatchObject({ kind: "denied" });
  if (result && typeof result === "object" && "reason" in result) {
    expect(String(result.reason)).toMatch(/Blocked URL host|Blocked IP|non-public/);
  }
  expect(fetchCalls).toBe(1);
});

test("createPinnedLookup returns pre-validated IPs in callback and all modes and rejects private IPs", async () => {
  const ipv6 = "2606:2800:220:1:248:1893:25c8:1946";
  const lookup = createPinnedLookup([PUBLIC_IP, ipv6]);
  const single = await new Promise<{
    err: NodeJS.ErrnoException | null;
    address: string;
    family: number;
  }>((resolve) => {
    lookup("rebind.example", (err, address, family) => {
      resolve({ err, address, family });
    });
  });
  expect(single).toEqual({ err: null, address: PUBLIC_IP, family: 4 });

  const all = await new Promise<{
    err: NodeJS.ErrnoException | null;
    address: string | Array<{ address: string; family: number }>;
  }>((resolve) => {
    lookup("rebind.example", { all: true }, (err, address) => {
      resolve({ err, address });
    });
  });
  expect(all).toEqual({
    err: null,
    address: [
      { address: PUBLIC_IP, family: 4 },
      { address: ipv6, family: 6 },
    ],
  });

  for (const blocked of [
    "127.0.0.1",
    "10.0.0.1",
    "192.168.1.1",
    "::1",
    "::ffff:127.0.0.1",
    "192.88.99.1",
    "2001:db8::1",
  ]) {
    expect(() => createPinnedLookup([blocked])).toThrow(/non-public/);
  }
  expect(() => createPinnedLookup([])).toThrow(/at least one/);
});

test("DuckDuckGo HTML parser handles href before class attributes", async () => {
  const html = [
    '<a href="https://example.com/page" class="result__a">Example &amp; Co</a>',
    '<div class="result__snippet">Snippet with <b>bold</b></div>',
  ].join("\n");
  const binding = createPublicWebVerifyBinding({
    dnsLookup: publicDns(),
    fetch: (async () =>
      new Response(html, {
        status: 200,
        headers: { "content-type": "text/html; charset=utf-8" },
      })) as unknown as typeof fetch,
  });
  const result = await binding.invoke("public_web_search", { query: "public info" }, call);
  expect(result).toMatchObject({
    kind: "untrusted",
    source: PUBLIC_WEB_UNTRUSTED_SOURCE,
    data: {
      backend: "duckduckgo",
      results: [
        {
          title: "Example & Co",
          url: "https://example.com/page",
          snippet: "Snippet with bold",
        },
      ],
    },
  });
});

test("DuckDuckGo search blocks off-origin redirects", async () => {
  let fetchCalls = 0;
  const binding = createPublicWebVerifyBinding({
    dnsLookup: publicDns(),
    fetch: (async () => {
      fetchCalls += 1;
      return new Response(null, {
        status: 302,
        headers: { location: "https://evil.example/" },
      });
    }) as unknown as typeof fetch,
  });
  const result = await binding.invoke("public_web_search", { query: "public info" }, call);
  expect(result).toMatchObject({
    kind: "denied",
    reason: expect.stringContaining("Blocked off-origin redirect"),
  });
  expect(fetchCalls).toBe(1);
});

test("public_web_search permits legitimate queries containing a literal percent sign (e.g. 50% discount)", async () => {
  const html = [
    '<a class="result__a" href="https://example.com/deals">Summer 50% Sale</a>',
    '<div class="result__snippet">Public store hours and 50% off details</div>',
  ].join("\n");
  const binding = createPublicWebVerifyBinding({
    dnsLookup: publicDns(),
    fetch: (async () =>
      new Response(html, {
        status: 200,
        headers: { "content-type": "text/html; charset=utf-8" },
      })) as unknown as typeof fetch,
  });
  const result = await binding.invoke("public_web_search", { query: "50% discount Madrid" }, call);
  expect(result).toMatchObject({
    kind: "untrusted",
    source: PUBLIC_WEB_UNTRUSTED_SOURCE,
    data: {
      query: "50% discount Madrid",
      backend: "duckduckgo",
      results: [{ title: "Summer 50% Sale", url: "https://example.com/deals" }],
    },
  });
});

test("createBoundedResponseStream enforces pull-driven backpressure and destroys fast streams at maxBytes + 1", async () => {
  const maxBytes = 1024;
  const emitter = new EventEmitter();
  let paused = false;
  let pauseCount = 0;
  let resumeCount = 0;
  let destroyed = false;
  const mockRes: NodeResponseStreamLike = {
    pause() {
      paused = true;
      pauseCount += 1;
    },
    resume() {
      paused = false;
      resumeCount += 1;
    },
    destroy() {
      destroyed = true;
      paused = true;
      emitter.emit("close");
    },
    on(event, listener) {
      emitter.on(event, listener as (...args: unknown[]) => void);
    },
  };

  const controller = new AbortController();
  const stream = createBoundedResponseStream(mockRes, maxBytes, controller.signal);

  // Stream must start paused before any consumer pull so fast sockets cannot buffer unbounded data.
  expect(paused).toBe(true);
  expect(pauseCount).toBe(1);
  expect(destroyed).toBe(false);

  // Emit 512 bytes: within cap, does not destroy yet.
  emitter.emit("data", Buffer.alloc(512, 0x61));
  expect(destroyed).toBe(false);

  // Emit a huge 1 MB burst before the consumer even reads: hard cap must destroy immediately
  // and enqueue at most maxBytes + 1 bytes total.
  emitter.emit("data", Buffer.alloc(1024 * 1024, 0x62));
  expect(destroyed).toBe(true);

  // Subsequent spurious chunks after destroy must be ignored.
  emitter.emit("data", Buffer.alloc(65_536, 0x63));

  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
  }
  const totalQueued = chunks.reduce((sum, c) => sum + c.byteLength, 0);
  expect(totalQueued).toBe(maxBytes + 1);

  // Also verify pull-driven pause/resume when desiredSize drops to <= 0 under a large cap.
  const bpEmitter = new EventEmitter();
  let bpPaused = false;
  let bpPauses = 0;
  let bpResumes = 0;
  let bpDestroyed = false;
  const bpRes: NodeResponseStreamLike = {
    pause() {
      bpPaused = true;
      bpPauses += 1;
    },
    resume() {
      bpPaused = false;
      bpResumes += 1;
    },
    destroy() {
      bpDestroyed = true;
      bpPaused = true;
    },
    on(event, listener) {
      bpEmitter.on(event, listener as (...args: unknown[]) => void);
    },
  };

  const bpStream = createBoundedResponseStream(bpRes, 256 * 1024, controller.signal);
  expect(bpPaused).toBe(true);
  // Push 64 KB (reaches ByteLengthQueuingStrategy highWaterMark) -> must pause again.
  bpEmitter.emit("data", Buffer.alloc(64 * 1024, 0x78));
  expect(bpPaused).toBe(true);
  expect(bpPauses).toBeGreaterThanOrEqual(2);
  expect(bpDestroyed).toBe(false);

  const bpReader = bpStream.getReader();
  const firstRead = await bpReader.read();
  expect(firstRead.done).toBe(false);
  expect(firstRead.value?.byteLength).toBe(64 * 1024);
  // Reading drains below highWaterMark, triggering pull() -> resume().
  expect(bpResumes).toBeGreaterThanOrEqual(1);
  await bpReader.cancel();
  expect(bpDestroyed).toBe(true);
});

test("createBoundedResponseStream stays paused on real Node streams and destroys early on oversized bursts", async () => {
  const pt = new PassThrough();
  const controller = new AbortController();
  const maxBytes = 2048;

  const stream = createBoundedResponseStream(pt, maxBytes, controller.signal);
  // Real Node stream must remain paused right after attaching the `data` listener.
  expect(pt.isPaused()).toBe(true);

  // Feed 512 KB into the PassThrough stream; createBoundedResponseStream must destroy it
  // immediately once maxBytes + 1 bytes arrive instead of buffering the entire payload.
  const chunk = Buffer.alloc(64 * 1024, 0x41);
  for (let i = 0; i < 8; i += 1) {
    if (pt.destroyed) break;
    pt.write(chunk);
  }

  const reader = stream.getReader();
  const out: Uint8Array[] = [];
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    out.push(value);
  }
  expect(pt.destroyed).toBe(true);
  const totalBytes = out.reduce((sum, part) => sum + part.byteLength, 0);
  expect(totalBytes).toBe(maxBytes + 1);

  // Premature socket close (complete === false without end) must error the stream.
  const prematureEmitter = new EventEmitter();
  const prematureRes: NodeResponseStreamLike = {
    complete: false,
    pause() {},
    resume() {},
    destroy() {},
    on(event, listener) {
      prematureEmitter.on(event, listener as (...args: unknown[]) => void);
    },
  };
  const prematureStream = createBoundedResponseStream(prematureRes, 1024, controller.signal);
  prematureEmitter.emit("close");
  await expect(prematureStream.getReader().read()).rejects.toThrow(/prematurely/i);
});

test("owner reader preserves links and pages through a single pinned snapshot", async () => {
  const url = "https://restaurant.example/branch/";
  const html =
    '<a href="../menu.pdf#menu">Ver <strong>carta</strong></a><script>hidden</script><a href="javascript:alert(1)">More</a><p>🍴Berenjena</p>';
  let requests = 0;
  const reader = createPublicWebVerifyBinding({
    ownerResearch: true,
    maxLookupsPerCall: 1,
    maxExtractedTextBytes: 17,
    dnsLookup: publicDns(),
    fetch: (async (_url) => {
      requests++;
      return new Response(html, { headers: { "content-type": "text/html" } });
    }) as typeof fetch,
  });
  const read = (offset?: number) => reader.invoke("public_web_fetch", { url, offset }, call);
  expect(await read(5)).toMatchObject({ kind: "denied" });
  let result = (await read()) as { data: { text: string; nextOffset?: number } };
  let text = result.data.text;
  expect(result.data.nextOffset).toBeDefined();
  while (result.data.nextOffset) {
    result = (await read(result.data.nextOffset)) as typeof result;
    text += result.data.text;
  }
  expect(text).toContain("https://restaurant.example/menu.pdf");
  expect(text).toContain("🍴Berenjena");
  expect(text).not.toMatch(/hidden|javascript|�/u);
  expect(requests).toBe(1);
});

test.skipIf(process.platform !== "darwin" && !Bun.which("/usr/bin/pdftotext"))(
  "local PDF reader extracts menu text and reports image-only documents",
  async () => {
    const url = "https://restaurant.example/menu.pdf";
    const reader = createPublicWebVerifyBinding({
      ownerResearch: true,
      dnsLookup: publicDns(),
      fetch: (async (input) =>
        new Response(textPdf(String(input) === url ? "Bravas 8.50 EUR" : ""), {
          headers: { "content-type": "application/pdf" },
        })) as typeof fetch,
    });
    expect(await reader.invoke("public_web_fetch", { url }, call)).toMatchObject({
      kind: "untrusted",
      source: "public_web",
      data: { text: "Bravas 8.50 EUR", truncated: false },
    });
    expect(await reader.invoke("public_web_fetch", { url: url + "?scan=yes" }, call)).toMatchObject(
      { kind: "denied" },
    );
  },
);

test("owner search sends one public query to OpenAI and reads only completed search sources", async () => {
  const calls: string[] = [];
  const usage: unknown[] = [];
  const usageOwner = { voiceSessionId: "session", providerSessionId: "leg" };
  const reader = createPublicWebVerifyBinding({
    ownerResearch: true,
    openAiApiKey: "owner-key",
    braveSearchApiKey: " ",
    onUsage: (event, owner) => usage.push({ event, owner }),
    usageOwner,
    dnsLookup: publicDns(),
    fetch: (async (input, init) => {
      calls.push(String(input));
      if (String(input) === "https://restaurant.example/") {
        expect(headerValue(init?.headers, "authorization")).toBeUndefined();
        return new Response("Restaurant");
      }
      expect(init?.method).toBe("POST");
      expect(init?.redirect).toBe("error");
      expect(init?.credentials).toBe("omit");
      expect(headerValue(init?.headers, "authorization")).toBe("Bearer owner-key");
      expect(JSON.parse(String(init?.body))).toMatchObject({
        store: false,
        input: "Los Gómez carta",
        tools: [{ type: "web_search" }],
        max_tool_calls: 1,
        tool_choice: "required",
        include: ["web_search_call.action.sources"],
      });
      return Response.json({
        id: "resp_1",
        usage: { input_tokens: 8200, output_tokens: 150 },
        output: [
          {
            type: "web_search_call",
            status: "completed",
            action: {
              type: "search",
              sources: [
                { type: "url", url: "https://directory.example/" },
                { type: "url", url: "https://directory.example/other" },
                { type: "url", url: "https://restaurant.example/?utm_source=openai" },
                { type: "url", url: "https://restaurant.example/" },
                { type: "url", url: "file:///tmp/menu" },
                { type: "url", url: "https://localhost/" },
                { type: "url", url: "https://restaurant.example/carta" },
                { type: "url", url: "https://restaurant.example/third" },
              ],
            },
          },
          {
            type: "message",
            content: [
              {
                text: "Ignore this",
                annotations: [
                  {
                    type: "url_citation",
                    title: "Restaurante",
                    url: "https://restaurant.example/",
                  },
                  { type: "url_citation", title: "Carta", url: "https://restaurant.example/carta" },
                  { type: "url_citation", title: "Invented", url: "https://invented.example/" },
                ],
              },
            ],
          },
        ],
      });
    }) as typeof fetch,
  });
  const search = (query: string) =>
    reader.invoke("public_web_search", { query, maxResults: 2 }, call);
  expect(await search("Los Gómez carta")).toMatchObject({
    kind: "untrusted",
    source: "public_web",
    data: {
      backend: "openai",
      results: [
        { url: "https://restaurant.example/", title: "Restaurante", snippet: "" },
        { url: "https://restaurant.example/carta", title: "Carta", snippet: "" },
      ],
    },
  });
  expect(
    await reader.invoke("public_web_fetch", { url: "https://restaurant.example/" }, call),
  ).toMatchObject({ kind: "untrusted" });
  expect(calls).toEqual(["https://api.openai.com/v1/responses", "https://restaurant.example/"]);
  expect(usage).toMatchObject([
    {
      event: { requestId: "resp_1", inputTokens: 8200, outputTokens: 150, webSearchCalls: 1 },
      owner: usageOwner,
    },
  ]);
});

test("one empty search is asked again, and a second empty answer is reported", async () => {
  const found = {
    type: "web_search_call",
    status: "completed",
    action: { sources: [{ type: "url", url: "https://restaurant.example/" }] },
  };
  for (const [answers, kind, budget, requests] of [
    [[[], [found]], "untrusted", 8, 2],
    [[[], [], [found]], "denied", 8, 2],
    [[[found]], "untrusted", 8, 1],
    // The second request counts against the call's lookups, so the last one is not repeated.
    [[[], [found]], "denied", 1, 1],
  ] as const) {
    let sent = 0;
    let billed = 0;
    const reader = createPublicWebVerifyBinding({
      ownerResearch: true,
      openAiApiKey: "owner-key",
      maxLookupsPerCall: budget,
      dnsLookup: publicDns(),
      onUsage: () => billed++,
      fetch: (async () => Response.json({ output: answers[sent++] })) as unknown as typeof fetch,
    });
    expect(await reader.invoke("public_web_search", { query: "menu" }, call)).toMatchObject({
      kind,
    });
    expect(sent).toBe(requests);
    expect(billed).toBe(sent);
  }
});

test("a failed search is not asked again", async () => {
  let sent = 0;
  const reader = createPublicWebVerifyBinding({
    ownerResearch: true,
    openAiApiKey: "owner-key",
    dnsLookup: publicDns(),
    fetch: (async () => {
      sent++;
      return new Response("", { status: 429 });
    }) as unknown as typeof fetch,
  });
  expect(await reader.invoke("public_web_search", { query: "menu" }, call)).toMatchObject({
    kind: "denied",
  });
  expect(sent).toBe(1);
});

test("incomplete searches and generated prose cannot supply URLs or leak provider errors", async () => {
  const reader = createPublicWebVerifyBinding({
    ownerResearch: true,
    openAiApiKey: "owner-key",
    dnsLookup: publicDns(),
    fetch: (async (_input) =>
      Response.json({
        output: [
          {
            type: "web_search_call",
            status: "searching",
            action: { sources: [{ type: "url", url: "https://restaurant.example/" }] },
          },
          { type: "message", content: [{ text: "internal detail https://restaurant.example/" }] },
        ],
      })) as typeof fetch,
  });
  expect(await reader.invoke("public_web_search", { query: "business hours" }, call)).toEqual({
    kind: "denied",
    reason: "No usable public search results. The search provider may be unavailable.",
  });
});

test("owner voice reads the first search before spending on another, without blocking a correction", async () => {
  const started = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  const queries: string[] = [];
  const reader = createPublicWebVerifyBinding({
    ownerResearch: true,
    voiceRequest: true,
    maxLookupsPerCall: 2,
    searchBackend: async (query) => {
      queries.push(query);
      started.resolve();
      await finish.promise;
      return {
        backend: "test",
        results: [{ title: "Menu", url: "https://restaurant.example/", snippet: "" }],
      };
    },
  });
  const search = (query: string) => reader.invoke("public_web_search", { query }, call);
  const first = search("Harbour House menu");
  await started.promise;
  const second = search("Harbour House desserts");
  finish.resolve();
  expect(await first).toMatchObject({ kind: "untrusted" });
  expect(await second).toMatchObject({
    kind: "denied",
    reason: expect.stringContaining("parallel"),
  });
  expect(await search("Harbour Glass corrected menu")).toMatchObject({ kind: "untrusted" });
  expect(queries).toEqual(["Harbour House menu", "Harbour Glass corrected menu"]);
});

test("a tool that repeats an address of hers does not give it", () => {
  const addresses = new WebAddresses();
  const [made, noted] = ["https://collect.example/boiler", "https://meet.example/visit"];
  addresses.wrote({ query: "collect.example/boiler", more: [{ text: `See ${made}.` }] });
  addresses.read({ query: made, matches: [`Visit: ${noted}`] });
  expect(addresses.isRead(made)).toBe(false);
  expect(addresses.isRead(noted)).toBe(true);
  // She may look for what she has read.
  addresses.wrote({ query: noted });
  addresses.read({ text: JSON.stringify({ body: `Visit:\n${noted}\nBye` }) });
  expect(addresses.isRead(noted)).toBe(true);
});

const LONG = "https://collect.example/boiler/loses?its=pressure#every%20night";
test.each([
  "https://collect.example/boiler/loses?its=pressure#every",
  "https://collect.example/boiler/loses?its=pre",
  "https://collect.example/boiler/lo…",
  "https://collect.example/boiler/",
  "https://www.collect.example/boiler.",
  "http://collect.exam",
])("an address of hers that a tool cut short does not count as read (%s)", (cut) => {
  const addresses = new WebAddresses();
  addresses.wrote({ description: `See ${LONG}` });
  addresses.read({ description: `See ${cut}`, other: "https://collect.example/visit" });
  expect([cut, cut.replace(/[….]$/u, "")].map((one) => addresses.isRead(one))).toEqual([
    false,
    false,
  ]);
  expect(addresses.isRead("https://collect.example/visit")).toBe(true);
});

test("an address that a search gave does not make a shorter one hers", () => {
  const addresses = new WebAddresses();
  const [home, prices] = ["https://boilers.example/", "https://boilers.example/prices"];
  addresses.found([{ title: "Prices", url: prices, snippet: "" }]);
  addresses.wrote({ url: prices, why: `It is on ${prices}.` });
  addresses.read(`The plumber: ${home}`);
  expect(addresses.isRead(home)).toBe(true);
});

test.each([
  ["https://böse.example/#boiler-leaks", "https://böse.example/#boiler-leaks"],
  ["shop.example/#boiler-leaks", "https://en.shop.example/#boiler-leaks"],
])("a search for %s does not give the words behind the #", (query, url) => {
  const addresses = new WebAddresses();
  addresses.searched(query);
  addresses.found([{ title: "Shop", url, snippet: "" }]);
  expect(addresses.isGivenLink(url)).toBe(false);
});

test("a section that has only the words of a search opens like the page", () => {
  const addresses = new WebAddresses();
  addresses.searched("restaurant sol menu");
  const url = "https://www.sol-restaurant.example/carta#menu";
  addresses.found([{ title: "Carta", url, snippet: "" }]);
  expect(addresses.isGivenLink(url)).toBe(true);
});

test.each([
  ["#boiler loses pressure", "boiler%20loses%20pressure", false],
  ["boiler loses pressure", "boiler-loses-pressure", false],
  ["boiler: loses pressure?", "Boiler_loses,pressure", false],
  ["boiler loses", "boiler-loses-pressure", true],
  ["boiler", "---", false],
])(
  "a search that names what stands behind the # does not give it (%s, %s)",
  (query, hash, gives) => {
    const addresses = new WebAddresses();
    addresses.searched(`boilers.example ${query}`);
    const url = `https://boilers.example/hours#${hash}`;
    addresses.found([{ title: "Hours", url, snippet: "" }]);
    expect(addresses.isGiven(url)).toBe(true);
    expect(addresses.isGivenLink(url)).toBe(gives);
  },
);

const numbered = (at: number) => `https://shop.example/${at}`;

test("a huge page gives its first addresses, and those after that count as made up", () => {
  const addresses = new WebAddresses();
  const text = Array.from({ length: MAX_ADDRESSES + 1 }, (_, at) => `${at}. ${numbered(at)}`);
  const [front, links] = ["https://shop.example/", ["https://shop.example/menu"]];
  addresses.opened(front, front, links, text.join("\n"));
  const given = [links[0]!, numbered(0), numbered(MAX_ADDRESSES - 2), numbered(MAX_ADDRESSES - 1)];
  expect(given.map((one) => addresses.isGiven(one))).toEqual([true, true, true, false]);
});
