import { afterAll, beforeAll, expect, test } from "bun:test";
import {
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const mac = test.skipIf(process.platform !== "darwin");
const helper = new URL("../native/mac-snapshot/SnapShot.swift", import.meta.url);

let source = "";
let root = "";
beforeAll(async () => {
  source = await Bun.file(helper).text();
  root = realpathSync(mkdtempSync(join(tmpdir(), "finder-selection-")));
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

function between(start: string, end: string) {
  const first = source.indexOf(start);
  const last = source.indexOf(end, first);
  expect(first).toBeGreaterThan(-1);
  expect(last).toBeGreaterThan(first);
  return source.slice(first, last);
}

/** A Swift array of strings. */
const list = (values: string[]) => `[${values.map((value) => JSON.stringify(value)).join(", ")}]`;

/** Runs the helper's own functions on synthetic input. Accessibility and the screen are never read. */
async function swift(...program: string[]) {
  const proc = Bun.spawn(["xcrun", "swift", "-"], {
    stdin: new TextEncoder().encode(program.join("\n")),
    stdout: "pipe",
    stderr: "pipe",
  });
  const [exit, diagnostic] = await Promise.all([proc.exited, new Response(proc.stderr).text()]);
  expect(exit, diagnostic).toBe(0);
}

const sha256 = (text: string) => new Bun.CryptoHasher("sha256").update(text).digest("hex");

const stamp = "69413a80";
const page = "https://example.org/";
const blob = `blob:${page}0f8fad5b-d9cb-469f-a165-70867728950e`;

function xattr(...args: string[]) {
  expect(Bun.spawnSync(["/usr/bin/xattr", ...args]).exitCode).toBe(0);
}

/** A synthetic file with the two attributes Safari leaves on a page's own export. */
function exported(path: string, quarantine = `0083;${stamp};Safari;synthetic`) {
  writeFileSync(path, "synthetic");
  const plist = Bun.spawnSync(["/usr/bin/plutil", "-convert", "binary1", "-o", "-", "-"], {
    stdin: new TextEncoder().encode(
      `<plist version="1.0"><array><string>${blob}</string><string>${page}</string></array></plist>`,
    ),
  });
  expect(plist.exitCode).toBe(0);
  xattr("-w", "com.apple.quarantine", quarantine, path);
  const hex = plist.stdout.toString("hex");
  xattr("-wx", "com.apple.metadata:kMDItemWhereFroms", hex, path);
}

/** A stand-in for Accessibility elements, which takes the place of the system type. */
const fakeAccessibility = `
import AppKit
import ApplicationServices
final class AXUIElement: NSObject {
    var attributes: [String: Any]
    init(_ attributes: [String: Any]) { self.attributes = attributes }
}
let maxAxDepth = 14
let maxAxNodes = 600
func axAttribute(_ element: AXUIElement, _ name: String) -> AnyObject? {
    element.attributes[name] as AnyObject?
}
func axFrame(_ element: AXUIElement) -> CGRect? { element.attributes["frame"] as? CGRect }
`;

const tree = `
let inside = CGRect(x: 10, y: 10, width: 20, height: 20)
func node(_ role: String, _ children: [AXUIElement] = [], _ more: [String: Any] = [:]) -> AXUIElement {
    AXUIElement(["AXRole": role, "AXChildren": children, "frame": inside].merging(more) { $1 })
}
func file(_ path: String, _ more: [String: Any] = [:]) -> AXUIElement {
    let url = URL(fileURLWithPath: path, isDirectory: false)
    return node("AXTextField", [], ["AXFilename": url.lastPathComponent, "AXURL": url].merging(more) { $1 })
}
func row(_ item: AXUIElement, _ more: [String: Any] = [:]) -> AXUIElement {
    node("AXRow", [node("AXCell", [item])], more)
}
func window(_ children: [AXUIElement]) -> AXUIElement {
    node("AXWindow", children, ["frame": CGRect(x: 0, y: 0, width: 400, height: 300)])
}
func rows(_ selected: [AXUIElement]) -> AXUIElement {
    node("AXOutline", [row(file("/d/unselected.txt"))], ["AXSelectedRows": selected])
}
func icons(_ children: [AXUIElement], _ selected: [AXUIElement]) -> AXUIElement {
    node("AXList", children, ["AXSelectedChildren": selected])
}
func check(_ children: AXUIElement...) -> String? { finderSelectedFile(window(children))?.path }
`;

mac(
  "one selected file is found in a list or icon view, and anything ambiguous is refused",
  async () => {
    await swift(
      fakeAccessibility,
      between("func localFinderURL(", "// Finder's path bar consists"),
      between("func finderSelectedFile(", "func extendedAttribute("),
      tree,
      'let a = file("/d/a.txt")',
      'let b = file("/d/b.txt")',
      'precondition(check(rows([row(a)])) == "/d/a.txt")',
      "// In Finder List view the selected sidebar shortcut is a second AXOutline.",
      'let sidebar = node("AXOutline", [], ["AXDescription":"sidebar","AXSelectedRows":[row(node("AXStaticText"))]])',
      'precondition(check(sidebar,rows([row(a)])) == "/d/a.txt")',
      "precondition(check(sidebar,rows([row(a),row(b)])) == nil)",
      "precondition(check(sidebar) == nil)",
      'precondition(check(rows([row(node("AXStaticText"))]),rows([row(a)])) == nil)',
      'precondition(check(node("AXGroup", [icons([a, b], [a])])) == "/d/a.txt")',
      "// An icon can be named by its group, by the list and by its own selected flag at once.",
      'let flagged = file("/d/a.txt", ["AXSelected": true])',
      'let group = node("AXGroup", [flagged])',
      'precondition(check(icons([icons([group], [group])], [])) == "/d/a.txt")',

      "// Nothing selected, several selected, or a selection in two columns.",
      "precondition(check(rows([])) == nil)",
      "precondition(check(rows([row(a), row(b)])) == nil)",
      "precondition(check(icons([a, b], [a, b])) == nil)",
      "precondition(check(icons([flagged, b], [b])) == nil)",
      'precondition(check(node("AXBrowser", [icons([a], [a]), icons([b], [b])])) == nil)',

      "// A sidebar, an open search, and items that are not plain local files.",
      'precondition(check(node("AXOutline", [], ["AXSubrole": "AXSourceList", "AXSelectedRows": [row(a)]])) == nil)',
      'func search(_ text: String) -> AXUIElement { node("AXToolbar", [node("AXTextField", [], ["AXSubrole": "AXSearchField", "AXValue": text])]) }',
      'precondition(check(search("kind:pdf"), rows([row(a)])) == nil)',
      'precondition(check(search(""), rows([row(a)])) == "/d/a.txt")',
      'precondition(check(rows([row(node("AXTextField"))])) == nil)',
      'precondition(check(rows([row(file("/d/a.txt", ["AXFilename": "other.txt"]))])) == nil)',
      'precondition(check(rows([row(file("/d/a.txt", ["AXURL": URL(string: "https://example.invalid/a.txt")!]))])) == nil)',
      'precondition(check(rows([row(file("/d/a", ["AXURL": URL(fileURLWithPath: "/d/a", isDirectory: true)]))])) == nil)',

      "// Scrolled out of the window, or a window too large to read in full.",
      'precondition(check(rows([row(a, ["frame": CGRect(x: 0, y: 900, width: 9, height: 9)])])) == nil)',
      'let many = (0..<700).map { file("/d/\\($0).txt") }',
      "precondition(check(icons(many, [many[0]])) == nil)",
    );
  },
  60_000,
);

mac(
  "only an owned, visible Safari export directly in the real Downloads folder has an identity",
  async () => {
    const downloads = join(root, "Downloads");
    const outside = join(root, "outside.txt");
    const at = (name: string) => join(downloads, name);
    mkdirSync(at("Folder"), { recursive: true });
    for (const path of [
      at("report 😀.txt"),
      at("linked.txt"),
      at(".secret"),
      at("Folder/in.txt"),
      at("flagged.txt"),
      outside,
    ])
      exported(path);
    writeFileSync(at("plain.txt"), "synthetic");
    exported(at("chrome.txt"), `0083;${stamp};Chrome;`);
    exported(at("no-source.txt"));
    xattr("-d", "com.apple.metadata:kMDItemWhereFroms", at("no-source.txt"));
    linkSync(at("linked.txt"), at("second-link.txt"));
    symlinkSync(outside, at("alias.txt"));
    mkdirSync(join(root, "moved"));
    symlinkSync(downloads, join(root, "moved", "Downloads"));
    expect(Bun.spawnSync(["/usr/bin/chflags", "hidden", at("flagged.txt")]).exitCode).toBe(0);

    const folder = lstatSync(downloads, { bigint: true });
    const file = lstatSync(at("report 😀.txt"), { bigint: true });
    const expected = {
      path: downloads,
      dev: folder.dev,
      ino: folder.ino,
      name: "report 😀.txt",
      fileDev: file.dev,
      fileIno: file.ino,
    };
    const quoted = JSON.stringify;
    await swift(
      "import CryptoKit",
      "import Foundation",
      between("func extendedAttribute(", "struct FinderSelection"),
      `let home = ${quoted(root)}`,
      'let downloads = home + "/Downloads"',
      "func check(_ path: String, folder: String = downloads, home: String = home, uid: uid_t = geteuid()) -> DownloadIdentity? {",
      "    finderDownloadIdentity(folder: URL(fileURLWithPath: folder, isDirectory: true),",
      "        file: URL(fileURLWithPath: path, isDirectory: false), home: home, uid: uid)",
      "}",
      `precondition(check(downloads + "/report 😀.txt") == DownloadIdentity(${Object.entries(
        expected,
      )
        .map(([key, value]) => `${key}: ${quoted(String(value))}`)
        .join(", ")}, quarantinedAt: 0x${stamp}, originHash: "${sha256("https://example.org")}"))`,
      ...[
        "linked.txt",
        "second-link.txt",
        "alias.txt",
        ".secret",
        "flagged.txt",
        "Folder",
        "Folder/in.txt",
        "missing.txt",
        "plain.txt",
        "chrome.txt",
        "no-source.txt",
      ].map(
        (name) => `precondition(check(downloads + ${quoted(`/${name}`)}) == nil, ${quoted(name)})`,
      ),
      'precondition(check(home + "/outside.txt") == nil)',
      'precondition(check(home + "/outside.txt", folder: home) == nil)',
      'precondition(check(downloads + "/report 😀.txt", uid: geteuid() + 1) == nil)',
      'let moved = home + "/moved"',
      'precondition(check(moved + "/Downloads/report 😀.txt", folder: moved + "/Downloads", home: moved) == nil)',
    );
  },
  60_000,
);

mac(
  "provenance is Safari's record and one page's own blob on the same HTTPS origin",
  async () => {
    const id = "0f8fad5b-d9cb-469f-a165-70867728950e";
    const accepted = [
      [blob, page, "https://example.org"],
      [
        `blob:https://example.org:443/${id}`,
        "https://EXAMPLE.org/board?tab=1#part",
        "https://example.org",
      ],
      [
        `blob:https://example.org:8443/${id}`,
        "https://example.org:8443/",
        "https://example.org:8443",
      ],
      [
        `blob:https://xn--bcher-kva.example/${id}`,
        "https://Bücher.example/",
        "https://xn--bcher-kva.example",
      ],
    ];
    const rejected = [
      [],
      [blob],
      [blob, page, page],
      [page, blob],
      [page, page],
      [blob, ""],
      [blob, "https://other.example.org/"],
      [blob, "https://example.org:8443/"],
      [blob, "http://example.org/"],
      [blob, "https://user@example.org/"],
      [blob, "https://example.org\\@other.example/"],
      [`blob:http://example.org/${id}`, "http://example.org/"],
      [`blob:https://user:pass@example.org/${id}`, page],
      [`blob:https:///${id}`, "https:///"],
      [`blob:https://example.org/not-a-uuid`, page],
      [`blob:https://example.org/${id}/more`, page],
      [`blob:https://example.org/${id}?q=1`, page],
      [`blob:null/${id}`, page],
      [`blob:https://ex%61mple.org/${id}`, "https://ex%61mple.org/"],
    ];
    await swift(
      "import CryptoKit",
      "import Foundation",
      between("func safariQuarantineTime(", "struct DownloadIdentity"),
      "func time(_ text: String) -> Int? { safariQuarantineTime(Data(text.utf8)) }",
      `precondition(time("0083;${stamp};Safari;any") == 0x${stamp})`,
      `for text in ${list([
        "",
        `;${stamp};Safari;any`,
        "0083;;Safari;any",
        "0083;0;Safari;any",
        "0083;+9413a80;Safari;any",
        "0083;169413a80;Safari;any",
        "zz;69413a80;Safari;any",
        `0083;${stamp};safari;any`,
        `0083;${stamp};Safari Technology Preview;any`,
        `0083;${stamp};Safari`,
        `0083;${stamp};Safari;any;more`,
      ])} { precondition(time(text) == nil, text) }`,
      "precondition(safariQuarantineTime(Data([0xff, 0xfe])) == nil)",
      "func plist(_ value: Any, _ format: PropertyListSerialization.PropertyListFormat = .binary) -> Data {",
      "    try! PropertyListSerialization.data(fromPropertyList: value, format: format, options: 0)",
      "}",
      ...accepted.map(
        ([from, to, origin]) =>
          `precondition(exportOrigin(plist(${list([from!, to!])})) == ${JSON.stringify(origin)}, ${JSON.stringify(to)})`,
      ),
      `precondition(originDigest("https://example.com") == "${sha256("https://example.com")}")`,
      ...rejected.map(
        (urls) =>
          `precondition(exportOrigin(plist(${list(urls)} as [String])) == nil, ${JSON.stringify(urls.join(" "))})`,
      ),
      `precondition(exportOrigin(plist(${list([blob, page])}, .xml)) == nil)`,
      `precondition(exportOrigin(plist(["a": "b"])) == nil)`,
      `precondition(exportOrigin(plist([1, 2])) == nil)`,
      "precondition(exportOrigin(Data([1, 2, 3])) == nil)",
    );
  },
  60_000,
);

mac(
  "arguments are exact and two reads must agree",
  async () => {
    await swift(
      between("func finderSelectionWindowId(", "/// The one file selected"),
      between("func steady<", "func extractOriginHost("),
      "func id(_ raw: String) -> Int? {",
      '    finderSelectionWindowId(["finder-selection", "--window-id", raw], ["--window-id": raw])',
      "}",
      'precondition(id("42") == 42)',
      'for raw in ["", "0", "-1", "+42", "042", "0x2a", " 42", "4.2", "4294967296", "any"] { precondition(id(raw) == nil, raw) }',
      'let denied = ["--window-id": "42", "--denied-titles": "payroll"]',
      'let full = ["finder-selection", "--window-id", "42", "--denied-titles", "payroll"]',
      "precondition(finderSelectionWindowId(full, denied) == 42)",
      "// A deny flag without its value, a repeated flag, and a flag this mode does not take.",
      'precondition(finderSelectionWindowId(["finder-selection", "--window-id", "42", "--denied-titles"], ["--window-id": "42"]) == nil)',
      'precondition(finderSelectionWindowId(full + ["--denied-titles", ""], denied) == nil)',
      'precondition(finderSelectionWindowId(["finder-selection", "--window-id", "42", "--path", "/d"], ["--window-id": "42", "--path": "/d"]) == nil)',
      'precondition(finderSelectionWindowId(["finder-selection"], [:]) == nil)',

      "func reads(_ values: [Int?]) -> Int? { var left = values[...]; return steady { left.removeFirst() } }",
      "precondition(reads([7, 7]) == 7)",
      "precondition(reads([7, 8]) == nil)",
      "precondition(reads([7, nil]) == nil)",
      "precondition(reads([nil]) == nil)",
    );
  },
  60_000,
);

test("the mode only reads: no input, scan, file content, Apple events, prompt or HOME", () => {
  const mode =
    between("func finderSelectionWindowId(", "func extractOriginHost(") +
    between('case "finder-selection":', 'case "preflight":');
  for (const forbidden of [
    "AXUIElementPerformAction",
    "AXUIElementSetAttributeValue",
    "AXIsProcessTrustedWithOptions",
    "CGEvent",
    "NSAppleScript",
    "NSAppleEventDescriptor",
    "FileManager",
    "FileHandle",
    "contentsOf",
    "opendir",
    "read(",
    "mmap",
    "activate(",
    "NSHomeDirectory",
    "homeDirectory",
    "ProcessInfo",
    "getenv",
    "screencapture",
  ])
    expect(mode).not.toContain(forbidden);
  expect(mode.match(/\bopen\(/gu)).toHaveLength(1);
  expect(mode).toContain("O_RDONLY | O_NOFOLLOW_ANY");
  expect(mode).toContain("getpwuid(geteuid())");

  // Only the origin's digest can leave the helper.
  const output = between("struct DownloadIdentity", "/// A plain file that Safari exported");
  expect([...output.matchAll(/let (\w+):/gu)].map(([, field]) => field)).toEqual([
    "path",
    "dev",
    "ino",
    "name",
    "fileDev",
    "fileIno",
    "quarantinedAt",
    "originHash",
  ]);
});
