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
