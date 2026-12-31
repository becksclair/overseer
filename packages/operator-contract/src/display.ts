import {
  withoutApparition,
  apparitionFallback,
  EDITABLE_TABLE_FENCE,
  MEDIA_ENDING,
  mediaKind,
} from "@overseer/protocol";
import { basename } from "node:path";
import { fileURLToPath } from "node:url";
import { fromMarkdown } from "mdast-util-from-markdown";
import { gfmFromMarkdown } from "mdast-util-gfm";
import { mathFromMarkdown } from "mdast-util-math";
import { gfm } from "micromark-extension-gfm";
import { math } from "micromark-extension-math";

export const DISPLAY_SUMMARY = apparitionFallback;

export interface LocalMediaLink {
  start: number;
  end: number;
  path: string;
  label: string;
  image: boolean;
}

/** The files on the owner's machine that can be brought into the chat. */
const fileEnding = String.raw`\.(?:png|jpe?g|webp|gif|avif|wav|mp3|ogg|oga|flac|m4a|mp4|m4v|webm|weba|ogv|mov)`;
const mediaFile = new RegExp(`${fileEnding}$`, "i");
/**
 * Anything a table, fenced code, media, a formula or a scene needs, or that can disguise one of
 * them: a pipe or a colon at a dash, a fence, "$$", "![", "[[", a media ending, a file URL, an
 * escape or an entity. It may match plain prose, but whatever the parser finds rich has a match.
 */
const mayBeRich = new RegExp(
  String.raw`[|\\]|&#?\w+;|\$\$|:-|-:|\x60{3}|~{3}|!\[|\[\[|%[\da-f]{2}|file:|${MEDIA_ENDING}|${fileEnding}`,
  "i",
);

type MarkdownNode = ReturnType<typeof fromMarkdown>["children"][number];

function nodeText(node: MarkdownNode): string {
  if ("value" in node) return node.value;
  if ("alt" in node) return node.alt ?? "";
  return "children" in node ? node.children.map(nodeText).join("") : "";
}

/** Where each reference leads. The first definition of a name holds. */
function definitionsIn(tree: ReturnType<typeof fromMarkdown>): Map<string, string> {
  const definitions = new Map<string, string>();
  const visit = (node: MarkdownNode) => {
    if (node.type === "definition" && !definitions.has(node.identifier))
      definitions.set(node.identifier, node.url);
    else if ("children" in node) node.children.forEach(visit);
  };
  tree.children.forEach(visit);
  return definitions;
}

// Positions belong to the original Markdown; literals inside code fences and inline code are untouched.
function documentMediaLinks(
  tree: ReturnType<typeof fromMarkdown>,
  definitions: Map<string, string>,
): LocalMediaLink[] {
  const links: Array<
    Extract<MarkdownNode, { type: "link" | "image" | "linkReference" | "imageReference" }>
  > = [];
  const visit = (node: MarkdownNode) => {
    if (
      node.type === "image" ||
      node.type === "imageReference" ||
      node.type === "link" ||
      node.type === "linkReference"
    ) {
      // A linked thumbnail uses its image destination, even when the enclosing link goes elsewhere.
      if (
        "children" in node &&
        node.children.some((child) => child.type === "image" || child.type === "imageReference")
      )
        node.children.forEach(visit);
      else links.push(node);
    } else if ("children" in node) node.children.forEach(visit);
  };
  tree.children.forEach(visit);
  return links.flatMap((node) => {
    const url = "url" in node ? node.url : definitions.get(node.identifier);
    if (!url) return [];
    let path: string;
    try {
      if (/^file:\/\//i.test(url)) path = fileURLToPath(url);
      else if (/^[a-z][a-z\d+.-]*:|^\/\//i.test(url)) return [];
      else path = decodeURIComponent(url);
    } catch {
      return [];
    }
    if (!mediaFile.test(path)) return [];
    const start = node.position?.start.offset;
    const end = node.position?.end.offset;
    if (start === undefined || end === undefined) return [];
    return [
      {
        start,
        end,
        path,
        label: nodeText(node) || basename(path),
        image: node.type.startsWith("image"),
      },
    ];
  });
}

export function localMediaLinks(text: string): LocalMediaLink[] {
  if (!text.includes("[")) return [];
  const document = fromMarkdown(text);
  return documentMediaLinks(document, definitionsIn(document));
}

const parseSpoken = (text: string) =>
  fromMarkdown(text, {
    // Prose that is only indented is said aloud. Code that has to be seen comes in a fence.
    extensions: [gfm(), { disable: { null: ["codeIndented"] } }],
    mdastExtensions: [gfmFromMarkdown()],
  });

const isFormula = (text: string) => /^\s*\$\$[\s\S]*\$\$\s*$/.test(text);

/** A final containing visual content still has a separate, readable spoken result. */
export function spokenRichReply(text: string): string | undefined {
  if (!mayBeRich.test(text)) return;
  const projected = withoutApparition(text);
  const document = parseSpoken(projected);
  const paragraphs: string[] = [];
  const definitions = definitionsIn(document);
  const media = new Set(documentMediaLinks(document, definitions).map((link) => link.start));
  // The parser here knows no formulas, and may take what is in one for something else.
  let rich = media.size > 0 || text.trim() !== projected || projected.includes("$$");
  type Block = (typeof document.children)[number];
  function spoken(node: Block): string {
    const address =
      node.type === "link"
        ? node.url
        : node.type === "linkReference"
          ? definitions.get(node.identifier)
          : undefined;
    // A paragraph starts at its first link's offset, so only the link itself is omitted.
    if (
      ((node.type === "link" || node.type === "linkReference") &&
        media.has(node.position?.start.offset ?? -1)) ||
      node.type === "code" ||
      node.type === "table" ||
      node.type === "image" ||
      node.type === "imageReference" ||
      (address && mediaKind(address))
    ) {
      rich = true;
      return "";
    }
    if (node.type === "definition") return "";
    if (node.type === "text" && isFormula(node.value)) {
      rich = true;
      return "";
    }
    if (node.type === "break") return " ";
    if (!("children" in node)) return "value" in node ? node.value : "";
    const holdsBlocks =
      node.type === "blockquote" || node.type === "list" || node.type === "listItem";
    return node.children
      .map(spoken)
      .filter(Boolean)
      .join(holdsBlocks ? " " : "");
  }
  for (const node of document.children) {
    const paragraph = spoken(node).trim();
    if (paragraph) paragraphs.push(paragraph);
  }
  if (!rich) return;
  return paragraphs.join("\n\n") || DISPLAY_SUMMARY;
}

/** How a message links to a file that is attached to it. */
const ASSET = "overseer-asset:";
const webAddress = /\bhttps?:\/\/[^\s<>]*[^\s<>.,;:!?'"”’)\]]/giu;
/** Of a web address, the site is said. The rest is for the eye. */
const spokenAddress = (address: string) =>
  URL.canParse(address) ? new URL(address).hostname.replace(/^www\./u, "") : address;
const withSpokenAddresses = (text: string) => text.replace(webAddress, spokenAddress);

/** The chat's own Markdown: tables, tasks, footnotes and formulas, and indented code is code. */
const parseShown = (text: string) =>
  fromMarkdown(text, {
    extensions: [gfm(), math()],
    mdastExtensions: [gfmFromMarkdown(), mathFromMarkdown()],
  });
/** The same rule as Pandoc's, so that "$5 and $10" is two amounts and no formula. */
const isAmount = (source: string, after: string) =>
  /^\$\s|\s\$$/u.test(source) || /^\d/u.test(after);

/**
 * A chat message as it is read aloud: every word that is shown, without the marks of the Markdown.
 * `leftOut` says that something has to be looked at: a table, code, a formula, a file, a scene or
 * the ticks of a list.
 * `verbatim` text is shown as it is, so it is read as it is.
 */
export function readAloudText(
  text: string,
  { verbatim = false } = {},
): { text: string; leftOut: boolean } {
  if (verbatim) return { text: withSpokenAddresses(text).trim(), leftOut: false };

  // The spaces at the beginning can make it code.
  const indent = /^\s*/u.exec(text)![0];
  const projected = indent + withoutApparition(text);
  const document = parseShown(projected);
  const definitions = definitionsIn(document);
  const media = new Set(documentMediaLinks(document, definitions).map((link) => link.start));
  const footnotes = new Set<string>();
  const notes = new Map(
    document.children
      .flatMap((node) => (node.type === "footnoteDefinition" ? [node] : []))
      .toReversed()
      .map((node) => [node.identifier, node]),
  );
  let leftOut = projected !== text.trimEnd();
  const leave = () => {
    leftOut = true;
    return "";
  };
  const inline = (nodes: readonly MarkdownNode[]) => nodes.map(spoken).join("");
  const blocks = (nodes: readonly MarkdownNode[]) =>
    nodes
      .map((node) => spoken(node).trim())
      .filter(Boolean)
      .join("\n\n");

  function spoken(node: MarkdownNode): string {
    switch (node.type) {
      case "code":
      case "table":
      case "math":
      case "image":
      case "imageReference":
        return leave();
      case "inlineMath": {
        const { start, end } = node.position!;
        const source = projected.slice(start.offset, end.offset);
        const after = projected.slice(end.offset);
        return isAmount(source, after) ? withSpokenAddresses(source) : leave();
      }
      case "footnoteReference":
        footnotes.add(node.identifier);
        return "";
      // The chat shows the words between two tags, but no tag and no block of HTML.
      case "html":
      case "definition":
      case "footnoteDefinition":
      case "thematicBreak":
        return "";
      case "break":
        return "\n";
      case "text":
        return withSpokenAddresses(node.value);
      case "link":
      case "linkReference": {
        const address = node.type === "link" ? node.url : definitions.get(node.identifier);
        const isFile =
          media.has(node.position?.start.offset ?? -1) ||
          (address && (address.startsWith(ASSET) || mediaKind(address)));
        return isFile ? leave() : inline(node.children);
      }
      case "list":
        return node.children
          .map((item, index) => {
            // Which of them are done is only a sign.
            if (typeof item.checked === "boolean") leave();
            const words = blocks(item.children);
            return words && node.ordered ? `${(node.start ?? 1) + index}. ${words}` : words;
          })
          .filter(Boolean)
          .join("\n\n");
      case "blockquote":
        return blocks(node.children);
      default:
        return "children" in node ? inline(node.children) : "value" in node ? node.value : "";
    }
  }
  const paragraphs = [blocks(document.children)];
  // They are shown at the end, in the order in which the text comes to them.
  for (const id of footnotes) {
    const note = notes.get(id);
    if (note) paragraphs.push(blocks(note.children));
  }
  return { text: paragraphs.filter(Boolean).join("\n\n"), leftOut };
}

/**
 * A chat message as text alone, for a notification: every word that is shown, without the marks of
 * the Markdown. Its lines stay, a list keeps its signs, and a row of a table is a line.
 */
export function plainText(text: string): string {
  const source = withoutApparition(text);

  const inline = (nodes: readonly MarkdownNode[]) => nodes.map(plain).join("");
  const blocks = (nodes: readonly MarkdownNode[], between = "\n\n") =>
    nodes
      .map((node) => plain(node).trim())
      .filter(Boolean)
      .join(between);

  function plain(node: MarkdownNode): string {
    switch (node.type) {
      case "definition":
      case "footnoteReference":
      case "thematicBreak":
        return "";
      // The chat shows the words between two tags, but no tag and no block of HTML.
      case "html":
        return /^<br\s*\/?>$/iu.test(node.value.trim()) ? "\n" : "";
      case "break":
        return "\n";
      case "image":
      case "imageReference":
        return node.alt ?? "";
      case "link":
        return inline(node.children) || node.url;
      case "inlineMath":
        // Two amounts, as in "$5 and $10", look like one.
        return source.slice(node.position!.start.offset, node.position!.end.offset);
      case "code":
        if (node.lang === EDITABLE_TABLE_FENCE) return plainText(node.value);
        // The chat draws it.
        return node.lang === "mermaid" ? "" : node.value;
      case "table":
        return node.children
          .map((row) =>
            row.children
              // An empty cell stays, or what follows it would seem to be in its column.
              .map((cell) => inline(cell.children).replace(/\s+/gu, " ").trim() || "–")
              .join(" · "),
          )
          .join("\n");
      case "list":
        return node.children
          .map((item, index) => {
            const sign =
              typeof item.checked === "boolean"
                ? item.checked
                  ? "☑"
                  : "☐"
                : node.ordered
                  ? `${(node.start ?? 1) + index}.`
                  : "•";
            return `${sign} ${blocks(item.children, "\n").replaceAll("\n", "\n  ")}`;
          })
          .join("\n");
      case "blockquote":
      case "footnoteDefinition":
        return blocks(node.children);
      default:
        return "children" in node ? inline(node.children) : "value" in node ? node.value : "";
    }
  }
  return blocks(parseShown(source).children);
}
