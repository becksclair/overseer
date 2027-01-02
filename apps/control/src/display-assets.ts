import { picturePath, pictureAsset } from "./picture-files.ts";
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { open, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import {
  MAX_DISPLAY_ASSET_BYTES,
  type AttachmentMetadata,
  type DisplayAsset,
} from "@overseer/protocol";
import type { OperatorAssetSource } from "@overseer/operator-contract";
import palette from "../../../packages/ui/src/theme.css" with { type: "text" };
import artifactTheme from "./artifact-theme.css" with { type: "text" };
import type { DisplayImages } from "./display-images.ts";
import type { Ledger } from "./ledger.ts";
import { LANES } from "./operator-lanes.ts";

export type DisplayAssetRoots = {
  workspace: string;
  t3Attachments: string;
  generatedImages: string;
};

export function localDisplayAssetRoots(): DisplayAssetRoots {
  return {
    workspace: process.env.OVERSEER_T3_WORKSPACE ?? join(homedir(), ".overseer", "operator"),
    t3Attachments:
      process.env.OVERSEER_T3_ATTACHMENTS ??
      join(process.env.T3CODE_HOME ?? join(homedir(), ".t3"), "userdata", "attachments"),
    generatedImages: join(process.env.CODEX_HOME ?? join(homedir(), ".codex"), "generated_images"),
  };
}

export function mediaMime(
  prefix: Uint8Array,
  filename: string,
): AttachmentMetadata["mime"] | undefined {
  const bytes = Buffer.from(prefix.buffer, prefix.byteOffset, Math.min(prefix.byteLength, 16));
  const tag = bytes.toString("latin1");
  const extension = extname(filename).toLowerCase();
  if (tag.startsWith("\x89PNG\r\n\x1a\n")) return "image/png";
  if (tag.startsWith("\xff\xd8\xff")) return "image/jpeg";
  if (tag.startsWith("GIF87a") || tag.startsWith("GIF89a")) return "image/gif";
  if (tag.startsWith("RIFF")) {
    if (tag.slice(8, 12) === "WEBP") return "image/webp";
    if (tag.slice(8, 12) === "WAVE") return "audio/wav";
  }
  if (tag.slice(4, 8) === "ftyp") {
    const brand = tag.slice(8, 12);
    if (brand === "avif" || brand === "avis") return "image/avif";
    // HEIF stills share the ISO container but are not playable video.
    if (/^(?:hei[cmsx]|hev[cmsx]|mif1|msf1)$/.test(brand)) return;
    if (brand === "qt  ") return "video/quicktime";
    if (brand.startsWith("M4A") || extension === ".m4a") return "audio/mp4";
    return "video/mp4";
  }
  if (tag.startsWith("OggS")) return extension === ".ogv" ? "video/ogg" : "audio/ogg";
  if (tag.startsWith("fLaC")) return "audio/flac";
  if (tag.startsWith("\x1a\x45\xdf\xa3"))
    return extension === ".weba" ? "audio/webm" : "video/webm";
  if (tag.startsWith("ID3") || (bytes[0] === 0xff && ((bytes[1] ?? 0) & 0xe6) === 0xe2))
    return "audio/mpeg";
  if (tag.startsWith("%PDF-")) return "application/pdf";
}

export function safeFilename(value: string): string {
  const filename = [...basename(value.replaceAll("\\", "/"))]
    .filter((character) => {
      const code = character.charCodeAt(0);
      return code > 31 && code !== 127;
    })
    .join("")
    .trim()
    .slice(0, 200);
  if (!filename) throw new Error("Attachment filename is required");
  return filename;
}

const beneath = (root: string, candidate: string) => {
  const path = relative(root, candidate);
  return path !== "" && path !== ".." && !path.startsWith(`..${sep}`) && !isAbsolute(path);
};

/** Read only the file published for this operator thread, under a host-configured root. */
async function readExport(root: string, candidate: string): Promise<Buffer> {
  const path = await realpath(candidate);
  if (!beneath(root, path)) throw new Error("File is outside the authorized output directory");
  const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
  try {
    const info = await file.stat();
    if (!info.isFile() || info.nlink !== 1 || info.size < 1 || info.size > MAX_DISPLAY_ASSET_BYTES)
      throw new Error("Unsupported display file or size");
    const bytes = Buffer.alloc(info.size);
    let offset = 0;
    while (offset < bytes.length) {
      const read = await file.read(bytes, offset, bytes.length - offset, offset);
      if (!read.bytesRead) throw new Error("Display file changed while reading");
      offset += read.bytesRead;
    }
    return bytes;
  } finally {
    await file.close();
  }
}

function assetKind(mime: string): DisplayAsset["kind"] {
  if (mime.startsWith("image/")) return "image";
  if (mime.startsWith("audio/")) return "audio";
  if (mime.startsWith("video/")) return "video";
  return mime === "text/html" ? "html" : "file";
}

export type DisplayAssetImport = {
  /** The session that shows it. */
  sessionId: string;
  /** The session that the thread works for, if that is not the one that shows it. */
  threadSession?: string;
  threadId: string;
  source: OperatorAssetSource;
};
export async function importDisplayAsset(
  ledger: Ledger,
  roots: DisplayAssetRoots,
  { sessionId, threadSession = sessionId, threadId, source }: DisplayAssetImport,
  images: DisplayImages,
): Promise<DisplayAsset> {
  // It names a folder or a file prefix below, except for bytes. The Brain's threads have a "/".
  if (source.type !== "bytes" && !/^[a-zA-Z0-9_][a-zA-Z0-9_:-]{0,255}$/.test(threadId))
    throw new Error("Invalid operator thread identity");
  const title = source.title.trim().slice(0, 200) || "Attachment";
  let bytes: Buffer;
  let mime: string | undefined;
  if (source.type === "bytes") {
    if (source.base64.length > 4 * Math.ceil(MAX_DISPLAY_ASSET_BYTES / 3))
      throw new Error("Display asset exceeds the size limit");
    bytes = Buffer.from(source.base64, "base64");
    if (
      bytes.length < 1 ||
      bytes.length > MAX_DISPLAY_ASSET_BYTES ||
      bytes.toString("base64") !== source.base64
    )
      throw new Error("Invalid display asset encoding");
    mime = mediaMime(bytes, title);
    // Ogg's capture pattern identifies the container. Tool output identifies its media type.
    if (
      (mime === "audio/ogg" || mime === "video/ogg") &&
      (source.mime === "video/ogg" || source.mime === "audio/ogg")
    )
      mime = source.mime;
    if (mime === "video/webm" && source.mime === "audio/webm") mime = source.mime;
  } else if (source.type === "t3-attachment") {
    // T3 html_render names published files <thread>-<uuid>-html.html.
    // MCP launches use mcp:launch:<hash>. T3 canonicalizes the attachment prefix,
    // while the operator's export directory retains the actual thread identity.
    const normalized = threadId
      .toLowerCase()
      .split(/[:-]+/)
      .filter(Boolean)
      .join("-")
      .replace(/^[-_]+|[-_]+$/g, "")
      .slice(0, 80)
      .replace(/[-_]+$/g, "");
    const prefix = normalized === "pending" ? "_pending" : normalized;
    const suffix = source.id.slice(prefix.length);
    if (
      !prefix ||
      !source.id.startsWith(prefix) ||
      !/^-[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}-html$/i.test(suffix)
    )
      throw new Error("HTML attachment belongs to another thread or is invalid");
    const root = await realpath(roots.t3Attachments);
    bytes = await readExport(root, join(root, source.id + ".html"));
    mime = "text/html";
  } else {
    const generated = source.generated === true;
    const workspace = generated ? "" : await realpath(roots.workspace);
    const root = generated
      ? await realpath(roots.generatedImages)
      : join(workspace, ".overseer-media", threadId);
    const path = isAbsolute(source.path)
      ? source.path
      : resolve(/^(?:\.\/)?\.overseer-media\//.test(source.path) ? workspace : root, source.path);
    bytes = await readExport(root, path);
    mime = mediaMime(bytes, path);
    if (!generated && /\.html?$/i.test(path)) mime = "text/html";
    if (generated && !mime?.startsWith("image/")) throw new Error("Unsupported generated image");
  }
  if (!mime) throw new Error("Unsupported display media type");
  if (
    !LANES.some(
      (lane) => ledger.operatorBinding(threadSession, lane)?.opencodeSessionId === threadId,
    )
  )
    throw new Error("Display asset belongs to another operator thread");
  const id = createHash("sha256")
    .update(sessionId)
    .update("\0")
    .update(mime)
    .update("\0")
    .update(bytes)
    .digest("hex");
  ledger.database
    .query(
      "INSERT INTO display_assets(session_id,id,mime,content) VALUES (?,?,?,?) ON CONFLICT DO NOTHING",
    )
    .run(sessionId, id, mime, bytes);
  if (mime === "image/png") void images.prepare(id, bytes.length, () => bytes);
  return {
    id,
    mime,
    title,
    kind: assetKind(mime),
    ...(source.type === "t3-attachment" &&
    typeof source.height === "number" &&
    Number.isFinite(source.height)
      ? { height: Math.min(4096, Math.max(1, Math.round(source.height))) }
      : {}),
  };
}

/** The client names its appearance in the fragment, since a frame only sees the system preference. */
const followAppearance = `<script data-overseer-theme>{
  const follow = () => {
    const choice = /^#appearance=(light|dark)$/.exec(location.hash)?.[1];
    if (choice) document.documentElement.dataset.appearance = choice;
  };
  addEventListener("hashchange", follow);
  follow();
}</script>`;

/** Theme the served representation so previously saved pages follow appearance changes too. */
function themedDocument(bytes: Uint8Array): Blob {
  const style = `<style data-overseer-theme>${palette}\n${artifactTheme}</style>${followAppearance}`;
  const source = new TextDecoder().decode(bytes);
  // Like T3's host theme, follow its bundled defaults and precede the page's own styles.
  let inserted = false;
  if (source.includes("t3-theme")) {
    const themed = new HTMLRewriter()
      .on("style#t3-theme", {
        element(element) {
          if (!inserted) element.after(style, { html: true });
          inserted = true;
        },
      })
      .transform(source);
    if (inserted) return new Blob([themed]);
  }
  const html = new HTMLRewriter()
    .on("*", {
      element(element) {
        if (inserted || element.tagName === "html") return;
        if (element.tagName === "head") element.prepend(style, { html: true });
        else element.before(style, { html: true });
        inserted = true;
      },
    })
    .onDocument({
      end(document) {
        if (!inserted) document.append(style, { html: true });
      },
    })
    .transform(source);
  return new Blob([html]);
}

function byteRange(range: string, size: number): [number, number] | null {
  const match = /^bytes=(\d*)-(\d*)$/i.exec(range.trim());
  if (!match || size < 1 || (!match[1] && !match[2])) return null;
  if (!match[1]) {
    const suffix = Number(match[2]);
    return Number.isSafeInteger(suffix) && suffix > 0 ? [Math.max(0, size - suffix), size] : null;
  }
  const start = Number(match[1]);
  const last = match[2] ? Number(match[2]) : size - 1;
  return Number.isSafeInteger(start) && Number.isSafeInteger(last) && start < size && start <= last
    ? [start, Math.min(size - 1, last) + 1]
    : null;
}

export async function sessionAssetResponse(
  ledger: Ledger,
  spool: string,
  sessionId: string,
  id: string,
  range: string | null,
  imageCache?: { ifNoneMatch: string | null },
  images?: DisplayImages,
  gallery = false,
): Promise<Response> {
  const generated = ledger.database
    .query<{ mime: string; size: number; html: Uint8Array | null }, [string, string]>(
      `SELECT mime, length(content) AS size, CASE WHEN mime = 'text/html' THEN content END AS html
       FROM display_assets WHERE session_id = ? AND id = ?`,
    )
    .get(sessionId, id);
  let file: Blob | undefined = generated?.html ? themedDocument(generated.html) : undefined;
  let metadata: { mime: string; size: number } | null = generated;
  const picture = picturePath(spool, sessionId, id);
  if (picture) {
    const asset = await pictureAsset(picture, gallery);
    const preview = images && range === null && (await Bun.file(asset.path + ".webp").exists());
    const stored = Bun.file(preview ? asset.path + ".webp" : asset.path);
    file = stored;
    if (!(await stored.exists())) return new Response(null, { status: 404 });
    metadata = { mime: preview ? "image/webp" : asset.mime, size: file.size };
  }
  if (!metadata) {
    const record = ledger.attachmentRecord(id);
    if (record?.sessionId !== sessionId || !record.boundCommandId)
      return new Response(null, { status: 404 });
    const uploaded = Bun.file(join(spool, id));
    if (!(await uploaded.exists()) || uploaded.size !== record.sizeBytes)
      return new Response(null, { status: 404 });
    file = uploaded;
    metadata = { mime: record.mime, size: record.sizeBytes };
  }
  const display = !picture && range === null && metadata.mime === "image/png" ? images : undefined;
  const copy = display?.get(id);
  const mime = copy?.type ?? metadata.mime;
  const webpTag = `W/"${id}.webp"`;
  // Imported images are addressed by a digest of session, MIME and bytes. Uploaded
  // files have a separate lifetime and HTML can be themed differently on each read.
  const validator =
    imageCache &&
    range === null &&
    generated &&
    mime.startsWith("image/") &&
    /^[a-f0-9]{64}$/.test(id)
      ? {
          ETag: copy ? webpTag : `"${id}"`,
          "Cache-Control": "private, no-cache, must-revalidate",
          Vary: "X-Overseer-Image-Cache, X-Overseer-Display",
        }
      : undefined;
  // Either exact representation can still be displayed after server eviction or restart.
  const tag = imageCache?.ifNoneMatch;
  if (validator && (tag === `"${id}"` || (display && tag === webpTag)))
    return new Response(null, { status: 304, headers: { ...validator, ETag: tag } });
  if (copy) file = copy;
  const size = file?.size ?? metadata.size;
  const interval = range === null ? ([0, size] as const) : byteRange(range, size);
  if (!interval)
    return new Response(null, { status: 416, headers: { "Content-Range": `bytes */${size}` } });
  const [start, end] = interval;
  const content = file
    ? file.slice(start, end)
    : ledger.database
        .query<{ chunk: Uint8Array<ArrayBuffer> }, [number, number, string, string]>(
          "SELECT substr(content, ?, ?) AS chunk FROM display_assets WHERE session_id = ? AND id = ?",
        )
        .get(start + 1, end - start, sessionId, id)?.chunk;
  if (!content) return new Response(null, { status: 404 });
  if (display && !copy)
    void display.prepare(id, size, () => (content instanceof Blob ? content.bytes() : content));
  return new Response(content, {
    status: range === null ? 200 : 206,
    headers: {
      "Content-Type": mime === "text/html" ? "text/html; charset=utf-8" : mime,
      "Content-Length": String(end - start),
      "Accept-Ranges": "bytes",
      "Cache-Control": "private, no-store",
      ...validator,
      "X-Content-Type-Options": "nosniff",
      "Content-Disposition": assetKind(mime) === "file" ? "attachment" : "inline",
      ...(mime === "text/html"
        ? {
            "Content-Security-Policy":
              "sandbox allow-scripts; default-src 'none'; img-src data: blob:; script-src 'unsafe-inline'; style-src 'unsafe-inline'",
          }
        : {}),
      ...(range === null ? {} : { "Content-Range": `bytes ${start}-${end - 1}/${size}` }),
    },
  });
}
