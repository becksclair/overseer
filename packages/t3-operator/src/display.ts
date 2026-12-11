import { basename } from "node:path";
import type { OperatorAssetSource, OperatorDisplay } from "@overseer/operator-contract";

export function displayInstructions(threadId: string): string {
  return [
    "Overseer presents your results as part of the user's conversation with their voice assistant.",
    "For visual answers, publish a self-contained interactive page with html_render, including its scripts and styles. Use the T3 HTML theme variables (--background, --foreground, --card, --accent, --chart-1 through --chart-6) so the page follows the active light or dark theme. Use send_to_user for Markdown, tables, code, or Mermaid diagrams. Your final reply is the short spoken conclusion.",
    "A completed Codex image generation appears in the conversation automatically. For other local images, audio, or video to show, save or copy the requested media into " +
      `the operator project folder .overseer-media/${threadId}/ and use a Markdown image or file link to the exported file in send_to_user. ` +
      "If send_to_user is unavailable, include the Markdown in your final reply. To show a child thread’s result, copy its local media into this export folder or call html_render here.",
  ].join(" ");
}

function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function t3Tool(name: string, tool: string) {
  return (
    name === "execute" ||
    name.replace(/^(?:mcp__)?t3[-_]?code(?:[-_]direct)?(?:__|[.:/])/i, "") === tool ||
    (name.startsWith("t3-code-") && name.endsWith(`_${tool}`))
  );
}

function failed(result: Record<string, unknown>) {
  return (
    result.isError === true ||
    result.is_error === true ||
    result["_tag"] === "OrchestratorMcpFailure" ||
    result.error != null
  );
}

function previewMeasurements(value: unknown): boolean {
  if (typeof value === "string") {
    if (!value.includes('"capturedHeight"')) return false;
    try {
      value = JSON.parse(value);
    } catch {
      return false;
    }
  }
  const metadata = record(value);
  return (
    typeof metadata.contentHeight === "number" &&
    typeof metadata.capturedHeight === "number" &&
    record(metadata.screenshot).mimeType === "image/png"
  );
}

// MCP providers envelope structured results as objects, JSON text blocks, or terminal stdout.
function readerResult(value: unknown, depth = 0): Record<string, unknown> | undefined {
  if (depth > 6) return;
  if (typeof value === "string") {
    if (value.length > 64_000) return;
    try {
      return readerResult(JSON.parse(value), depth + 1);
    } catch {
      return;
    }
  }
  if (Array.isArray(value)) {
    for (const block of value.slice(0, 32)) {
      const text = record(block).text;
      const result = readerResult(record(text).text ?? text, depth + 1);
      if (result) return result;
    }
    return;
  }
  const output = record(value);
  if (failed(output)) return;
  if (output.htmlRender || typeof output.sentMessage === "string") return output;
  if (output.structuredContent || output.content)
    return readerResult(output.structuredContent ?? output.content, depth + 1);
  const marker = "\nCommand output:\n";
  if (typeof output.output === "string" && output.output.includes(marker))
    return readerResult(
      output.output.slice(output.output.indexOf(marker) + marker.length),
      depth + 1,
    );
}

const raster = /^image\/(?:png|jpeg|webp|gif|avif)$/;
const playable =
  /^(?:audio\/(?:wav|x-wav|mpeg|mp4|ogg|flac|webm)|video\/(?:mp4|webm|ogg|quicktime))$/;

export function readDisplayTool(text: string): OperatorDisplay | undefined {
  let tool: Record<string, unknown>;
  try {
    tool = record(JSON.parse(text));
  } catch {
    return;
  }
  if (typeof tool.toolName !== "string" || tool.output == null) return;
  const name = tool.toolName;
  const output = record(tool.output);
  if (failed(output)) return;
  if (t3Tool(name, "html_render") || t3Tool(name, "send_to_user")) {
    const result = readerResult(tool.output);
    const html = record(result?.htmlRender);
    if (
      t3Tool(name, "html_render") &&
      typeof html.attachmentId === "string" &&
      html.attachmentId.length > 0 &&
      html.attachmentId.length <= 256 &&
      typeof html.height === "number" &&
      Number.isFinite(html.height) &&
      typeof html.title === "string"
    ) {
      return {
        text: "",
        assets: [
          {
            type: "t3-attachment",
            id: html.attachmentId,
            mime: "text/html",
            height: Math.max(80, Math.min(2000, Math.round(html.height))),
            title: html.title.trim().slice(0, 200) || "Visualization",
          },
        ],
      };
    }
    if (
      t3Tool(name, "send_to_user") &&
      typeof result?.sentMessage === "string" &&
      result.sentMessage.trim() &&
      result.sentMessage.length <= 4_000
    )
      return { text: result.sentMessage, assets: [] };
  }
  if (
    name === "image_gen.imagegen" &&
    typeof output.savedPath === "string" &&
    output.status === "completed" &&
    output.failure == null
  ) {
    return {
      text: "",
      assets: [{ type: "path", path: output.savedPath, title: "Generated image", generated: true }],
    };
  }
  // html_preview takes a private measurement screenshot before html_render publishes the actual page.
  if (name !== "execute" && t3Tool(name, "html_preview")) return;
  const blocks = Array.isArray(tool.output)
    ? tool.output
    : Array.isArray(output.content)
      ? output.content
      : [output];
  // execute can forward the PNG alone, or the MCP measurement block followed by its PNG.
  const measurementBlocks = new Set(
    name === "execute"
      ? blocks.filter((item) => {
          const block = record(item);
          return block.type === "text" && previewMeasurements(block.text);
        })
      : [],
  );
  const code = record(tool.input).code;
  let nextPreviewPng = name === "execute" && previewMeasurements(output.structuredContent);
  const unlabelledPreview =
    name === "execute" &&
    !nextPreviewPng &&
    measurementBlocks.size === 0 &&
    typeof code === "string" &&
    /(?:^|[\W_])html_preview\b/.test(code);
  const assets: OperatorAssetSource[] = [];
  for (const item of blocks) {
    const block = record(item);
    if (measurementBlocks.has(item)) {
      nextPreviewPng = true;
      continue;
    }
    if (block.type !== "image" && block.type !== "audio" && block.type !== "video") continue;
    const source = record(block.source);
    if (block.source != null && source.type !== "base64") continue;
    const mime = block.mimeType ?? source.media_type;
    if (mime === "image/png" && (unlabelledPreview || nextPreviewPng)) {
      nextPreviewPng = false;
      continue;
    }
    const data = block.data ?? source.data;
    if (
      typeof mime !== "string" ||
      !(raster.test(mime) || playable.test(mime)) ||
      typeof data !== "string" ||
      !data.length
    )
      continue;
    const title =
      typeof block.name === "string" && block.name.trim()
        ? basename(block.name).slice(0, 200)
        : mime.startsWith("image/")
          ? "Image"
          : mime.startsWith("audio/")
            ? "Audio"
            : "Video";
    assets.push({ type: "bytes", mime, base64: data, title });
    if (assets.length === 8) break;
  }
  return assets.length ? { text: "", assets } : undefined;
}
