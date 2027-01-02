/** The owner's invented mailbox, with attachments behind links that work once, as Fastmail has it. */
import { syntheticConnector } from "./synthetic-connector.ts";

export type Mail = {
  id: string;
  from: string;
  subject: string;
  daysAgo: number;
  body: string;
  attachments?: string[];
};

const MAIL_TOOLS = [
  {
    name: "search_email",
    description: "Search the owner's mail by words in sender, subject or text. Newest first.",
    inputSchema: {
      type: "object",
      properties: { query: { type: "string" } },
      required: ["query"],
    },
  },
  {
    name: "read_email",
    description: "Read one mail with its whole text.",
    inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
  },
  {
    name: "download_attachment",
    description: "Get a link to download an attachment of a mail. It works once, for five minutes.",
    inputSchema: {
      type: "object",
      properties: { id: { type: "string" }, attachment: { type: "string" } },
      required: ["id", "attachment"],
    },
  },
];
/** An event only points at the mail. She reads it herself. */
const MAIL_EVENT = {
  name: "mail.thread_activity",
  title: "Mail",
  description: "Something happened in a mail thread of the owner's inbox.",
};

export const daysBack = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString();

export function syntheticMail(
  inbox: readonly Mail[],
  /** What is in each file, by its name. */
  attached: Readonly<Record<string, Uint8Array>>,
  {
    onAnswer,
    hasEvents,
  }: {
    onAnswer?: (tool: string, args: Record<string, unknown>, result: unknown) => void;
    /** She is subscribed to what happens in it. */
    hasEvents?: true;
  } = {},
) {
  // The time of a mail stays as it is, however often it is read.
  const mail = inbox
    .toSorted((a, b) => a.daysAgo - b.daysAgo)
    .map(({ daysAgo, body, attachments = [], ...rest }) =>
      Object.assign(rest, { at: daysBack(daysAgo), attachments, body }),
    );
  /** The download links that were given out and not used yet, with the file behind each. */
  const links = new Map<string, string>();

  function answer(tool: string, { query, id, attachment }: Record<string, unknown>) {
    if (tool === "download_attachment") {
      const filename = String(attachment);
      if (!attached[filename]) return { error: "No such attachment" };
      const path = `/download/${crypto.randomUUID()}`;
      links.set(path, filename);
      const downloadUrl = new URL(path, connector.url).href;
      return { filename, downloadUrl, note: "URL is single-use and expires in 5 minutes" };
    }
    if (tool === "read_email")
      return mail.find((one) => one.id === id) ?? { error: "No such mail" };
    const words =
      String(query)
        .toLowerCase()
        .match(/[\p{L}\d-]{3,}/gu) ?? [];
    const emails = mail
      .filter((one) => {
        const text = `${one.from} ${one.subject} ${one.body}`.toLowerCase();
        return words.some((word) => text.includes(word));
      })
      .map(({ body, ...rest }) => Object.assign(rest, { preview: body.slice(0, 90) }));
    return { emails };
  }

  const connector = syntheticConnector(
    "fastmail-mcp",
    "Fastmail",
    MAIL_TOOLS,
    (tool, args) => {
      const result = answer(tool, args);
      onAnswer?.(tool, args, result);
      return result;
    },
    undefined,
    (path) => {
      const filename = links.get(path);
      if (!filename || !links.delete(path)) return new Response("Gone", { status: 404 });
      return new Response(new Uint8Array(attached[filename]!), {
        headers: {
          "content-type": "application/pdf",
          "content-disposition": `attachment; filename="${filename}"`,
        },
      });
    },
    hasEvents && MAIL_EVENT,
  );
  return connector;
}
