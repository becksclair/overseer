import {
  approvalFileResponseSchema,
  type ApprovalFileRequest,
  type ApprovalFileResponse,
} from "@overseer/protocol";

export type ApprovalFiles = {
  /**
   * Loads an attached file of the card on screen, by its place in the message. A card of another
   * device names the leg that asked.
   */
  load(approvalId: string, index: number, sessionId?: string): Promise<Uint8Array<ArrayBuffer>>;
  handleMessage(message: unknown): boolean;
};

const PART_TIMEOUT_MS = 15_000;

/** Fetches the files of an approval card over the control socket, in parts. */
export function createApprovalFiles(transport: {
  send(message: ApprovalFileRequest): Promise<{ sent: boolean; reason?: string }>;
  sessionId(): string | undefined;
}): ApprovalFiles {
  const pending = new Map<string, (response: ApprovalFileResponse) => void>();

  async function part(request: Omit<ApprovalFileRequest, "type" | "requestId">) {
    const requestId = crypto.randomUUID();
    const reply = Promise.withResolvers<ApprovalFileResponse>();
    const timer = setTimeout(
      () => reply.reject(new Error("The file took too long to load.")),
      PART_TIMEOUT_MS,
    );
    pending.set(requestId, reply.resolve);
    try {
      const sending = transport.send({ type: "approval.file.request", requestId, ...request });
      const [response] = await Promise.all([
        reply.promise,
        sending.then(({ sent, reason }) => {
          if (!sent) throw new Error(reason ?? "Overseer is not connected.");
        }),
      ]);
      if ("reason" in response) throw new Error(response.reason);
      return response;
    } finally {
      clearTimeout(timer);
      pending.delete(requestId);
    }
  }

  return {
    async load(approvalId, index, sessionId = transport.sessionId()) {
      if (!sessionId) throw new Error("Overseer is not connected.");
      const parts: Uint8Array<ArrayBuffer>[] = [];
      let offset: number | undefined = 0;
      while (offset !== undefined) {
        const from: number = offset;
        const { data, nextOffset } = await part({ sessionId, approvalId, index, offset: from });
        parts.push(Uint8Array.from(atob(data), (char) => char.charCodeAt(0)));
        if (nextOffset !== undefined && nextOffset <= from)
          throw new Error("The file could not be read.");
        offset = nextOffset;
      }
      return new Uint8Array(await new Blob(parts).arrayBuffer());
    },

    handleMessage(message) {
      const parsed = approvalFileResponseSchema.safeParse(message);
      if (!parsed.success) return false;
      pending.get(parsed.data.requestId)?.(parsed.data);
      return true;
    },
  };
}
