import { expect, onTestFinished, test } from "bun:test";
import { syntheticMail } from "./synthetic-mail.ts";

test("new mail is announced, read and its file fetched as with the real connector", async () => {
  const events: Record<string, any>[] = [];
  const subscriber = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const body = (await request.json()) as Record<string, any>;
      if (body.type !== "verification") events.push(body);
      return Response.json({ challenge: body.challenge });
    },
  });
  const ticket = new TextEncoder().encode("%PDF-ticket");
  const mailbox = syntheticMail([], { "ticket.pdf": ticket }, { hasEvents: true });
  onTestFinished(() => void Promise.all([subscriber.stop(true), mailbox.stop()]));
  const rpc = async (method: string, params: object) => {
    const body = JSON.stringify({ id: 1, method, params });
    const response = await fetch(mailbox.url, { method: "POST", body });
    return ((await response.json()) as { result: Record<string, any> }).result;
  };
  const call = async (name: string, args: object) => {
    const { structuredContent, content } = await rpc("tools/call", { name, arguments: args });
    return structuredContent ?? content[0].text;
  };
  const secret = `whsec_${Buffer.from("an invented secret of the test").toString("base64")}`;
  await rpc("events/subscribe", { delivery: { url: subscriber.url.href, secret } });

  const from = "City Hall <tickets@cityhall.example>";
  const first = { id: "m-1", from, subject: "Your ticket", daysAgo: 0, body: "Row D,\nseat 7" };
  expect(await call("search_emails", { query: "ticket" })).toEqual({ emails: [] });
  await mailbox.receive({ ...first, attachments: ["ticket.pdf"] });
  await mailbox.receive({ ...first, id: "m-2", follows: "m-1", body: "See you soon" });
  expect(events.map(({ name, data }) => [name, data.emailId, data.threadId])).toEqual([
    ["fastmail.new_mail", "m-1", "T-m-1"],
    ["fastmail.new_mail", "m-2", "T-m-1"],
  ]);
  expect(events[0]!.data).toEqual({
    sender: from,
    subject: "Your ticket",
    receivedAt: events[0]!.timestamp,
    mailboxes: ["Inbox"],
    preview: "Row D, seat 7",
    emailId: "m-1",
    threadId: "T-m-1",
  });

  // A search shows what a mailbox lists, and never what is in a file.
  expect(await call("search_emails", { query: "row" })).toEqual({
    emails: [
      {
        id: "m-1",
        subject: "Your ticket",
        from,
        receivedAt: events[0]!.timestamp,
        preview: "Row D, seat 7",
        hasAttachment: true,
      },
    ],
  });
  const thread = await call("get_thread", { threadId: "T-m-1" });
  expect(thread).toContain("See you soon");
  expect(thread).toContain("- ticket.pdf");
  // A mail names its files without their IDs, and a name is no ID.
  const download = (attachmentId: string) =>
    call("download_attachment", { emailId: "m-1", attachmentId });
  expect(await download("ticket.pdf")).toEqual({
    error: expect.stringContaining("Use get_email_attachments"),
  });
  const { attachments } = await call("get_email_attachments", { emailId: "m-1" });
  const { downloadUrl } = await download(attachments[0].blobId);
  expect(await (await fetch(downloadUrl)).bytes()).toEqual(ticket);
  expect((await fetch(downloadUrl)).status).toBe(404);
});
