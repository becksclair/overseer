/** Somebody writes to the owner on WhatsApp. */
export const dm = { chat_id: "friend", chat_kind: "direct", kinds: ["message"] };
export const now = () => new Date().toISOString();

/** A reader of one chat with Ilo, whose last message the test sets. */
export function friendWrites() {
  let id = "first";
  return {
    next: (value: string) => void (id = value),
    async whatsappRead(tool: string) {
      const chat = { id: "friend", kind: "direct", name: "Ilo" };
      const message = {
        id,
        chat_id: "friend",
        from_me: false,
        kind: "text",
        text: `Lunch? ${id}`,
        time: now(),
      };
      return tool === "search_messages" ? { chats: [chat], messages: [message] } : { chats: [] };
    },
  };
}
