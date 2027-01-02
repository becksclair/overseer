import { execFile } from "node:child_process";

const pdfKit = `
ObjC.import("PDFKit");
const bytes = $.NSFileHandle.fileHandleWithStandardInput.readDataToEndOfFile;
const document = $.PDFDocument.alloc.initWithData(bytes);
if (document.isNil() || document.isLocked) throw Error("Unreadable PDF");
ObjC.unwrap(document.string) || "";
`;

export function readPublicPdf(bytes: Uint8Array, signal: AbortSignal): Promise<string> {
  const mac = process.platform === "darwin";
  return new Promise((resolve, reject) => {
    const child = execFile(
      mac ? "/usr/bin/osascript" : "/usr/bin/pdftotext",
      mac ? ["-l", "JavaScript", "-e", pdfKit] : ["-enc", "UTF-8", "-", "-"],
      { env: {}, signal, timeout: 5000, maxBuffer: 4 * 1024 * 1024, encoding: "utf8" },
      (error, stdout) => (error ? reject(error) : resolve(stdout.trim())),
    );
    child.stdin?.on("error", reject);
    child.stdin?.end(bytes);
  });
}

// PDFKit can open a file by URL. Emit one page at a time, as pdftotext does on Linux.
const filePdfKit = `
ObjC.import("PDFKit");
function run(argv) {
  const document = $.PDFDocument.alloc.initWithURL($.NSURL.fileURLWithPath(argv[0]));
  if (document.isNil() || document.isLocked) throw Error("Unreadable PDF");
  for (let i=0; i<document.pageCount; i++) {
    const text = (ObjC.unwrap(document.pageAtIndex(i).string) || "") + "\\n";
    $.NSFileHandle.fileHandleWithStandardOutput.writeData($(text).dataUsingEncoding($.NSUTF8StringEncoding));
  }
}
`;

export function pdfTextStream(path: string, signal?: AbortSignal) {
  const command =
    process.platform === "darwin"
      ? ["/usr/bin/osascript", "-l", "JavaScript", "-e", filePdfKit, path]
      : ["/usr/bin/pdftotext", "-enc", "UTF-8", path, "-"];
  return Bun.spawn(command, { stdin: "ignore", stdout: "pipe", stderr: "ignore", signal });
}
