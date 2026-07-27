const callId = process.argv[2];
const key = process.env.OPENAI_API_KEY;
if (!callId || !key) {
  console.log(JSON.stringify({ attempted: false, reason: "missing key or call id" }));
  process.exit(0);
}

const socket = new WebSocket(
  `wss://api.openai.com/v1/realtime?call_id=${encodeURIComponent(callId)}`,
  {
    headers: { Authorization: `Bearer ${key}` },
  },
);
const events: string[] = [];
let finished = false;
const finish = (result: object) => {
  if (finished) return;
  finished = true;
  clearTimeout(timer);
  console.log(JSON.stringify(result));
  process.exit(0);
};
const timer = setTimeout(
  () => finish({ attempted: true, pass: false, reason: "sideband timeout", events }),
  8_000,
);
socket.addEventListener("open", () => {
  socket.send(
    JSON.stringify({
      type: "session.update",
      session: { type: "realtime", instructions: "Overseer sideband validation probe." },
    }),
  );
});
socket.addEventListener("message", (event) => {
  try {
    const value = JSON.parse(String(event.data)) as { type?: string };
    if (value.type) events.push(value.type);
    if (value.type === "session.updated") {
      finish({ attempted: true, pass: true, events });
    }
  } catch {
    /* diagnostics only */
  }
});
socket.addEventListener("close", (event) =>
  finish({
    attempted: true,
    pass: false,
    reason: "sideband closed",
    closeCode: event.code,
    events,
  }),
);
socket.addEventListener("error", () => {
  /* close event or timeout records result */
});
