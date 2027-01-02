import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { lookupEvidence } from "./objective-evidence.ts";
import { createPublicWebVerifyBinding, validateWebUrl } from "./public-web-verify.ts";
import { watchVideo } from "./watch-video.ts";

const PAGES: Record<string, string> = {
  "/": '<title>Router</title><p>Firmware 7.2, up to date</p><a href="/devices">Devices</a><a href="http://nas:5000/">NAS</a>',
  "/devices": "<table><tr><td>printer</td><td>192.168.1.20</td></tr></table>",
  "/login": '<title>Printer</title><form><input name="pw" type="password"></form>',
  "/app": "<title>Camera</title><div id=app></div><script>draw()</script>",
};
const html = (body: string) => new Response(body, { headers: { "content-type": "text/html" } });

let plain: Bun.Server<undefined>;
let secure: Bun.Server<undefined>;
let directory: string;
const asked: string[] = [];
/** As it stands in an address, and as it is sent. */
const PASSWORD = "s3cret%21";
const LOGIN = `Basic ${Buffer.from("admin:s3cret!").toString("base64")}`;
/** The logins that came with the requests. */
const logins: (string | null)[] = [];

beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), "home-pages-"));
  const [key, cert] = ["key.pem", "cert.pem"].map((name) => join(directory, name));
  const made = Bun.spawnSync(
    `openssl req -x509 -newkey rsa:2048 -nodes -days 2 -subj /CN=router -keyout ${key} -out ${cert}`.split(
      " ",
    ),
  );
  expect(made.exitCode).toBe(0);
  const answer = (request: Request) => {
    const { pathname, protocol } = new URL(request.url);
    asked.push(pathname);
    logins.push(request.headers.get("authorization"));
    if (pathname === "/leaves") return Response.redirect(`http://nas.lan:${plain.port}/devices`);
    if (pathname === "/to-https") return Response.redirect(`https://router.lan:${secure.port}/`);
    if (pathname === "/to-http") return Response.redirect(`http://127.0.0.1:${plain.port}/devices`);
    if (pathname === "/locked") return new Response("Unauthorized", { status: 401 });
    if (pathname === "/")
      return html(PAGES["/"]!.replace("7.2", protocol === "https:" ? "7.2s" : "7.2"));
    return html(PAGES[pathname] ?? "");
  };
  plain = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: answer });
  secure = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    tls: { key: Bun.file(key!), cert: Bun.file(cert!) },
    fetch: answer,
  });
});
afterAll(async () => {
  await Promise.all([plain.stop(true), secure.stop(true)]);
  await rm(directory, { recursive: true, force: true });
});

const looked: string[] = [];
const dnsLookup = async (hostname: string) => {
  looked.push(hostname);
  return [{ address: "127.0.0.1", family: 4 }];
};
async function read(url: string, others: object = {}) {
  const reader = createPublicWebVerifyBinding({ ownerResearch: true, dnsLookup, ...others });
  return (await reader.invoke("public_web_fetch", { url }, { toolCallId: "page" })) as {
    kind: string;
    reason?: string;
    data: Record<string, unknown>;
  };
}

test("she reads the router's own page, by address or by name", async () => {
  for (const host of ["127.0.0.1", "localhost", "router", "router.local", "router.lan", "nas.home"])
    expect(await read(`http://${host}:${plain.port}/`)).toMatchObject({
      kind: "untrusted",
      source: "public_web",
      data: { title: "Router", text: expect.stringContaining("Firmware 7.2, up to date") },
    });
  expect(looked).toContain("router");

  const { data } = await read(`http://router:${plain.port}/`);
  expect(data.text).toContain(`(http://router:${plain.port}/devices)`);
  expect(data.text).toContain("(http://nas:5000/)");
  expect(data.asksForLogin ?? data.noText).toBeUndefined();
});

test("a device that signs its own certificate is read, also behind a redirect there and back", async () => {
  for (const url of [
    `https://127.0.0.1:${secure.port}/`,
    `https://router:${secure.port}/`,
    `http://router:${plain.port}/to-https`,
  ])
    expect(await read(url)).toMatchObject({
      data: { text: expect.stringContaining("Firmware 7.2s") },
    });
  expect(await read(`https://router:${secure.port}/to-http`)).toMatchObject({
    data: {
      url: `http://127.0.0.1:${plain.port}/devices`,
      text: expect.stringContaining("192.168.1.20"),
    },
  });
});

test("every kind of address at home is open to the owner", async () => {
  for (const host of [
    "10.0.0.1",
    "172.16.0.1",
    "192.168.1.1",
    "169.254.3.4",
    "100.101.102.103",
    "[::1]",
    "[fd12::1]",
    "[fe80::1]",
  ])
    expect(await validateWebUrl(`http://${host}:8080/`)).toMatchObject({ ok: true });
});

const atPrinter = (path: string) => read(`http://printer:${plain.port}${path}`);
test("a page that needs a login or its scripts goes on in the browser", async () => {
  expect(await atPrinter("/locked")).toMatchObject({
    kind: "denied",
    reason: expect.stringMatching(/HTTP 401.*login.*browser/u),
  });
  expect(await atPrinter("/login")).toMatchObject({
    data: { title: "Printer", asksForLogin: true },
  });
  expect(await atPrinter("/app")).toMatchObject({ data: { title: "Camera", noText: true } });
});

test("a login in an address opens the page there, and goes nowhere else", async () => {
  const open = async (url: string) => {
    logins.length = 0;
    return read(url);
  };
  const page = await open(`http://admin:${PASSWORD}@router:${plain.port}/`);
  expect(page).toMatchObject({ data: { url: `http://router:${plain.port}/`, title: "Router" } });
  expect(logins).toEqual([LOGIN]);
  expect(JSON.stringify(page)).not.toContain("s3cret");

  await open(`http://admin:${PASSWORD}@router.lan:${plain.port}/to-https`);
  expect(logins).toEqual([LOGIN, LOGIN]);
  await open(`http://admin:${PASSWORD}@router:${plain.port}/leaves`);
  expect(logins).toEqual([LOGIN, null]);
  // What was sent over a secure connection does not go on in the open.
  await open(`https://admin:${PASSWORD}@127.0.0.1:${secure.port}/to-http`);
  expect(logins).toEqual([LOGIN, null]);
});

test("a device that does not answer is named as the reason", async () => {
  const gone = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => html("") });
  const { port } = gone;
  await gone.stop(true);
  expect(await read(`http://router:${port}/`)).toMatchObject({
    kind: "denied",
    reason: expect.stringContaining("ECONNREFUSED"),
  });
});

test("nothing at home is asked on a call with somebody else", async () => {
  asked.length = 0;
  for (const others of [{ isWithOthers: true }, { ownerResearch: false }])
    for (const url of [
      `http://127.0.0.1:${plain.port}/`,
      `https://127.0.0.1:${secure.port}/`,
      "https://router/",
      "https://router.local/",
      "https://192.168.1.1/",
      "https://looks-public.example/",
      "https://me:word@looks-public.example/",
    ])
      expect(await read(url, others)).toMatchObject({ kind: "denied" });
  expect(asked).toEqual([]);
});

const source = (isWithOthers: boolean) =>
  watchVideo({
    ledger: join(directory, "ledger.sqlite"),
    current: () => true,
    isWithOthers,
    phone: async () => undefined,
    upload: async () => undefined,
    read: async () => ({ watched: true, costUsd: 0 }) as never,
    pool: { listTools: async () => [], callReadOnlyTool: async () => ({}) as never },
  });

test.skipIf(!Bun.which("yt-dlp") || !Bun.which("ffmpeg"))(
  "a recording on a device at home is opened for the owner, and not on a call with others",
  async () => {
    const clip = join(directory, "clip.mp4");
    Bun.spawnSync(
      `ffmpeg -v error -f lavfi -i color=black:s=64x64:r=5:d=1 -c:v mpeg4 ${clip}`.split(" "),
    );
    let opened = 0;
    using camera = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      tls: {
        key: Bun.file(join(directory, "key.pem")),
        cert: Bun.file(join(directory, "cert.pem")),
      },
      fetch: ({ url, headers }) => {
        opened++;
        if (new URL(url).pathname === "/locked.mp4" && headers.get("authorization") !== LOGIN)
          return new Response("Unauthorized", { status: 401 });
        return new Response(Bun.file(clip));
      },
    });
    const args = { url: `https://127.0.0.1:${camera.port}/clip.mp4` };
    const watch = (isWithOthers: boolean) =>
      source(isWithOthers).invoke("watch_video", args, { toolCallId: "clip" });

    expect(await watch(true)).toMatchObject({ data: { watched: false } });
    expect(opened).toBe(0);
    expect(await watch(false)).toMatchObject({ data: { watched: true } });

    const at = (login: string) => `https://${login}127.0.0.1:${camera.port}/locked.mp4`;
    for (const [password, watched] of [
      // yt-dlp sends a password as it stands in the address.
      ["s3cret!", true],
      ["s3cret-but-wrong", false],
    ] as const) {
      const url = at(`admin:${password}@`);
      const result = await source(false).invoke("watch_video", { url }, { toolCallId: "clip" });
      expect(result).toMatchObject({ data: { watched, source: at("") } });
      expect(JSON.stringify(result)).not.toContain("s3cret");
    }
  },
);

test("the evidence of a goal names the page that it read, without the login for it", () => {
  const url = `http://admin:${PASSWORD}@router:8080/status`;
  const { text } = lookupEvidence(
    "public_web_fetch",
    { url },
    { text: "Ask nora@example.com", port: "http://router:8080", to: "nora@example.com" },
  );
  expect(text).not.toContain("s3cret");
  expect(text).toBe(
    `Lookup from public_web_fetch {"url":"http://router:8080/status"}
{"text":"Ask nora@example.com","port":"http://router:8080","to":"nora@example.com"}`,
  );
});
