import { memo, useEffect, useMemo, useRef, useState, type MouseEvent, type ReactNode } from "react";
import Markdown, { defaultUrlTransform, type Components } from "react-markdown";
import remarkGfm from "remark-gfm";
import remarkMath from "remark-math";
import highlight from "highlight.js/lib/common";
import katex from "katex";
import type { Element, Nodes, Root } from "hast";
import { Code2, Link, Network, WrapText } from "lucide-react";
import { EDITABLE_TABLE_FENCE, mediaKind, parseEditableMarkdownTable } from "@overseer/protocol";
import { EditableTableCard } from "../editable-table-card.tsx";
import { embedApparitionScenes } from "./apparition-scene.tsx";
import { CopyButton } from "./copy-button.tsx";
import { MarkdownLink } from "./markdown-link.tsx";
import { drawings, FOLLOWS_APPEARANCE } from "./media-actions.tsx";
import { Media, PreviewableImage } from "./media.tsx";
import { assetId, type ChatTimelineOptions, type ChatTimelineRow } from "./model.ts";

function MarkdownTable({ children }: { children: ReactNode }) {
  const ref = useRef<HTMLTableElement>(null);
  const asCsv = () =>
    [...ref.current!.rows]
      .map((row) =>
        [...row.cells].map((cell) => `"${cell.innerText.replaceAll('"', '""')}"`).join(","),
      )
      .join("\n");
  return (
    <div className="chat-table">
      <div>
        <table ref={ref}>{children}</table>
      </div>
      <div className="chat-table-actions">
        <CopyButton label="Copy table as CSV" value={asCsv} />
      </div>
    </div>
  );
}

function MathExpression({ value, block }: { value: string; block: boolean }) {
  const markup = useMemo(() => {
    try {
      return katex.renderToString(value, {
        displayMode: block,
        output: "mathml",
        trust: false,
        maxExpand: 1000,
        maxSize: 20,
        throwOnError: true,
      });
    } catch {
      return undefined;
    }
  }, [value, block]);
  if (!markup) return <code>{value}</code>;
  return (
    <span
      className={block ? "chat-math-block" : "chat-math"}
      dangerouslySetInnerHTML={{ __html: markup }}
    />
  );
}

// Blob images cannot inherit the host's CSS variables. Keep T3's diagram colors in
// the SVG so the existing image (including an open gallery) follows system appearance.
const diagramTheme = `<style>:root {
  ${FOLLOWS_APPEARANCE}
  --pele-bg: light-dark(#f5ecf9, #1f1a24);
  --pele-fg: light-dark(#501854, #f9f8fb);
  --pele-accent: light-dark(#d62675, #c66290);
  --pele-muted: color-mix(in srgb, var(--pele-fg) 65%, var(--pele-bg));
  --pele-line: color-mix(in srgb, var(--pele-fg) 55%, var(--pele-bg));
  --pele-surface: color-mix(in srgb, var(--pele-fg) 6%, var(--pele-bg));
  --pele-surface-alt: color-mix(in srgb, var(--pele-fg) 12%, var(--pele-bg));
  --pele-border: color-mix(in srgb, var(--pele-fg) 28%, var(--pele-bg));
  background: var(--pele-bg);
}</style>`;

function Diagram({
  code,
  fallback,
  options,
}: {
  code: string;
  fallback: ReactNode;
  options: ChatTimelineOptions;
}) {
  const [image, setImage] = useState<{ source: string; url: string } | "failed">();
  useEffect(() => {
    let alive = true;
    let url: string | undefined;
    void import("pele/lazy")
      .then((pele) =>
        pele.renderAsync(code, {
          fontFamily: "sans-serif",
          responsive: false,
          links: false,
          images: false,
        }),
      )
      .then(
        ({ svg }) => {
          if (!alive) return;
          // Keep generated SVG in the browser's script-free image document mode.
          const themedSvg = svg.replace(">", `>${diagramTheme}`);
          url = URL.createObjectURL(new Blob([themedSvg], { type: "image/svg+xml" }));
          drawings.set(url, themedSvg);
          setImage({ source: code, url });
        },
        () => {
          if (alive) setImage("failed");
        },
      );
    return () => {
      alive = false;
      if (!url) return;
      URL.revokeObjectURL(url);
      drawings.delete(url);
    };
  }, [code]);
  if (image === "failed")
    return (
      <>
        <span className="chat-diagram-status">Unable to render diagram</span>
        {fallback}
      </>
    );
  if (!image || image.source !== code)
    return (
      <span className="chat-diagram-status" role="status">
        Rendering diagram…
      </span>
    );
  return <PreviewableImage url={image.url} title="Mermaid diagram" options={options} />;
}

function Fence({
  node,
  options,
  row: { id: rowId, sessionId, createdAt },
}: {
  node: Element | undefined;
  options: ChatTimelineOptions;
  row: ChatTimelineRow;
}) {
  const codeElement = node?.children.find(
    (child) => child.type === "element" && child.tagName === "code",
  );
  const code =
    codeElement?.type === "element"
      ? codeElement.children
          .map((child) => (child.type === "text" ? child.value : ""))
          .join("")
          .replace(/\n$/, "")
      : "";
  const classes = codeElement?.type === "element" ? codeElement.properties.className : undefined;
  const language = Array.isArray(classes)
    ? String(classes.find((item) => String(item).startsWith("language-")) ?? "")
        .slice(9)
        .toLowerCase()
    : "";
  const [source, setSource] = useState(false);
  const [wrap, setWrap] = useState(false);
  const markup = useMemo(() => {
    if (!language || !highlight.getLanguage(language)) return undefined;
    return highlight.highlight(code, { language, ignoreIllegals: true }).value;
  }, [language, code]);
  if (["math", "latex", "tex"].includes(language)) return <MathExpression value={code} block />;
  if (language === EDITABLE_TABLE_FENCE) {
    const table = parseEditableMarkdownTable(code);
    const elsewhere = options.elsewhere?.(sessionId);
    if (table && (options.readOnly || options.writesTo?.(sessionId) === false))
      return (
        <MarkdownTable>
          {(table.title || elsewhere) && (
            <caption>
              {table.title}
              {elsewhere && (
                <span className="chat-table-place">You can edit this table {elsewhere}.</span>
              )}
            </caption>
          )}
          <thead>
            <tr>
              {table.headers.map((header, column) => (
                <th key={column}>{header}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {table.rows.map((row, index) => (
              <tr key={index}>
                {table.headers.map((_, column) => (
                  <td key={column}>{row[column]}</td>
                ))}
              </tr>
            ))}
          </tbody>
        </MarkdownTable>
      );
    if (table) {
      const onSubmit = options.onSubmitEditableTable;
      return (
        <EditableTableCard
          table={table}
          onSubmit={onSubmit ? (markdown) => onSubmit(markdown, sessionId) : undefined}
          edits={options.tableEdits}
          place={{
            key: `${rowId}:${node?.position?.start.offset}`,
            rowId,
            sessionId,
            at: Date.parse(createdAt ?? "") || undefined,
          }}
        />
      );
    }
  }
  const content = (
    <pre className={wrap ? "chat-code-wrap" : undefined}>
      {markup ? <code dangerouslySetInnerHTML={{ __html: markup }} /> : <code>{code}</code>}
    </pre>
  );
  const diagram = language === "mermaid";
  return (
    <div className="chat-code">
      <div className="chat-block-toolbar">
        <span>{language || "Code"}</span>
        {diagram && (
          <button
            type="button"
            aria-label={source ? "Show diagram" : "Show source"}
            title={source ? "Show diagram" : "Show source"}
            onClick={() => setSource(!source)}
          >
            {source ? <Network /> : <Code2 />}
          </button>
        )}
        {(!diagram || source) && (
          <button
            type="button"
            aria-pressed={wrap}
            aria-label="Wrap lines"
            title="Wrap lines"
            onClick={() => setWrap(!wrap)}
          >
            <WrapText />
          </button>
        )}
        <CopyButton label="Copy code" value={() => code} />
      </div>
      {diagram && !source ? <Diagram code={code} fallback={content} options={options} /> : content}
    </div>
  );
}

function containsImage(node: Nodes): boolean {
  return (
    (node.type === "element" && node.tagName === "img") ||
    ("children" in node && node.children.some(containsImage))
  );
}

function referencedAssets(tree: Nodes, ids: Set<string>) {
  if (tree.type === "element" && (tree.tagName === "a" || tree.tagName === "img")) {
    const id = assetId(String(tree.properties.href ?? tree.properties.src ?? ""));
    if (id !== undefined) ids.add(id);
  }
  if ("children" in tree) for (const child of tree.children) referencedAssets(child, ids);
}

export function ChatMarkdown({
  row,
  options,
}: {
  row: ChatTimelineRow;
  options: ChatTimelineOptions;
}) {
  const { apparition } = options;
  const { id: eventId, sessionId: sourceSession } = row;
  const request = useMemo<ChatTimelineOptions["apparition"]>(() => {
    if (!apparition || !sourceSession || !eventId) return apparition;
    return (input, signal) => apparition(input, signal, { sessionId: sourceSession, eventId });
  }, [apparition, sourceSession, eventId]);
  const latest = useRef({ row, options, request });
  latest.current = { row, options, request };
  // The same components with every change, so that nothing the reader has open or edits is lost.
  const renderers = useMemo<Components>(() => {
    const now = () => latest.current;
    const openLink = (event: MouseEvent<HTMLAnchorElement>) => {
      const { openLink: open } = now().options;
      if (!open || event.button > 1) return;
      event.preventDefault();
      open(event.currentTarget.href);
    };
    const showMedia = (source: string, label: string, imageSyntax: boolean) => {
      const { assets, sessionId } = now().row;
      const id = assetId(source);
      const asset = assets?.find((item) => item.id === id);
      if (id !== undefined && !asset) return <span>{label || "Attachment"} · Unavailable</span>;
      const kind = asset?.kind ?? mediaKind(source) ?? (imageSyntax ? "image" : undefined);
      if (!kind) return undefined;
      return (
        <Media
          asset={asset}
          source={source}
          kind={kind}
          title={asset?.title || label || source.split("/").at(-1) || "Attachment"}
          options={now().options}
          sessionId={sessionId}
        />
      );
    };
    return {
      p: ({ children, className }) => (
        <p className={className}>
          {now().row.role === "assistant"
            ? embedApparitionScenes(children, now().request, now().options.sceneActivity)
            : children}
        </p>
      ),
      pre: ({ node }) => <Fence node={node} {...now()} />,
      code: ({ className, children }) =>
        className?.includes("math-inline") ? (
          <MathExpression value={String(children)} block={false} />
        ) : (
          <code>{children}</code>
        ),
      img: ({ src, alt }) => showMedia(typeof src === "string" ? src : "", alt ?? "", true),
      a: ({ href = "", title, children, node }) =>
        showMedia(href, typeof children === "string" ? children : "", false) ??
        (/^(https?:\/\/|mailto:)/i.test(href) ? (
          <MarkdownLink
            href={href}
            title={title}
            containsMedia={node !== undefined && containsImage(node)}
            openLink={openLink}
            preview={now().options.githubPreview}
          >
            {children}
          </MarkdownLink>
        ) : (
          <span title={href}>{children}</span>
        )),
      table: ({ children }) => <MarkdownTable>{children}</MarkdownTable>,
    };
  }, []);

  // Append unmentioned attachments after parsing, so code examples and escaped Markdown
  // never hide a real attachment and reference-style links resolve like inline links.
  const appendAttachments = useMemo(
    () => () => (tree: Root) => {
      if (!row.assets?.length) return;
      const mentioned = new Set<string>();
      referencedAssets(tree, mentioned);
      for (const asset of row.assets) {
        if (mentioned.has(asset.id)) continue;
        tree.children.push({
          type: "element",
          tagName: "p",
          properties: { className: ["chat-attachment"] },
          children: [
            {
              type: "element",
              tagName: "a",
              properties: { href: `overseer-asset:${asset.id}` },
              children: [{ type: "text", value: asset.title }],
            },
          ],
        });
      }
    },
    [row.assets],
  );

  return (
    <Markdown
      remarkPlugins={[remarkGfm, remarkMath]}
      rehypePlugins={[appendAttachments]}
      components={renderers}
      skipHtml
      urlTransform={(url) => (assetId(url) !== undefined ? url : defaultUrlTransform(url))}
    >
      {row.text}
    </Markdown>
  );
}

const words = (node: Nodes): string =>
  node.type === "text" ? node.value : "children" in node ? node.children.map(words).join("") : "";

/** What can format text, wherever it stands or at the beginning of a line. */
const MARKUP = /[*_`~[\]<>\\&#|$]|^\s*(?:[-+=]|\d+[.)])/mu;

/** The words that the reader sees, without the signs that format them. */
export function plainText(text: string): string {
  if (!MARKUP.test(text)) return text;
  let plain = "";
  Markdown({
    children: text,
    remarkPlugins: [remarkGfm, remarkMath],
    rehypePlugins: [() => (tree: Root) => void (plain = words(tree))],
    skipHtml: true,
  });
  return plain;
}

const hasLink = (node: Nodes): boolean =>
  (node.type === "element" && node.tagName === "a") ||
  ("children" in node && node.children.some(hasLink));

/** Leaves the words of the first block, and one link without words if there is any in the text. */
const openingOnly = () => (tree: Root) => {
  const linked = hasLink(tree);
  const opening = tree.children.map(words).find((text) => text.trim()) ?? "";
  tree.children = [
    {
      type: "element",
      tagName: "span",
      properties: { className: ["chat-call-begins"], dir: "auto" },
      children: [{ type: "text", value: opening }],
    },
  ];
  if (linked) tree.children.push({ type: "element", tagName: "a", properties: {}, children: [] });
};
const openingParts: Components = {
  a: () => <Link className="chat-call-link" role="img" aria-label="Has links" />,
};

/** How an answer begins, for a single line, and a sign if there are links in it. */
export const AnswerOpening = memo(function AnswerOpening({ text }: { text: string }) {
  return (
    <Markdown
      remarkPlugins={[remarkGfm, remarkMath]}
      rehypePlugins={[openingOnly]}
      components={openingParts}
      skipHtml
    >
      {text}
    </Markdown>
  );
});
