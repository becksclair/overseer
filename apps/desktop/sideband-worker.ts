const callId = process.argv[2];
const key = process.env.OPENAI_API_KEY;
if (!callId || !key) { console.log(JSON.stringify({ attempted: false, reason: "missing key or call id" })); process.exit(0); }

const socket = new WebSocket(`wss://api.openai.com/v1/realtime?model=gpt-realtime&call_id=${encodeURIComponent(callId)}`, {
  headers: { Authorization: `Bearer ${key}`, "OpenAI-Beta": "realtime=v1" },
});
const events: string[] = [];
const timer = setTimeout(() => { socket.close(); console.log(JSON.stringify({ attempted: true, pass: false, reason: "sideband timeout", events })); process.exit(0); }, 8_000);
socket.addEventListener("open", () => { /* attachment proof is receive-only; controls are tested on the browser data channel */ });
socket.addEventListener("message", event => {
  try {
    const value = JSON.parse(String(event.data)) as { type?: string };
    if (value.type) events.push(value.type);
    if (value.type === "session.created") {
      clearTimeout(timer); socket.close(); console.log(JSON.stringify({ attempted: true, pass: true, events })); process.exit(0);
    }
  } catch { /* diagnostics only */ }
});
socket.addEventListener("close", event => { clearTimeout(timer); console.log(JSON.stringify({ attempted: true, pass: false, reason: "sideband closed", closeCode: event.code, events })); process.exit(0); });
socket.addEventListener("error", () => { /* close event or timeout records result */ });
