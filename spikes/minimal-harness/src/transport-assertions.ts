import type { TransportCounters } from "./codex-transport.ts";

type Turn = { stopReason?: string; answered: boolean; lookedUp?: boolean };
type Counters = Pick<
  TransportCounters,
  "requests" | "connectionsReused" | "deltaRequests" | "websocketFailures" | "sseFallbacks"
>;

const answered = (turn?: Turn) => turn?.stopReason === "stop" && turn.answered === true;
const stayedOnWebSocket = (counters?: Counters) =>
  counters?.websocketFailures === 0 && counters.sseFallbacks === 0;

/** The first snapshot precedes the mock's intentional failures. Abort uses a separate session. */
export function sessionAssertions(result: {
  turns?: Turn[];
  afterFirstTurn?: Counters;
  afterReuse?: Counters;
  abort?: {
    first: Turn;
    afterFirst: Counters;
    fired: boolean;
    aborted: Turn;
    afterAbort: Counters;
    followUp: Turn;
    counters: Counters;
  };
  heldTimersAfterShutdown?: number;
  statsLeftAfterShutdown?: number;
}): Record<string, boolean> {
  const { turns, afterFirstTurn, afterReuse, abort } = result;
  return {
    "multi-turn answers": turns?.length === 2 && turns.every(answered),
    "first turn looked up the fact over WebSocket":
      turns?.[0]?.lookedUp === true && !!afterFirstTurn && afterFirstTurn.requests >= 2,
    // A single tool turn can supply both reuse and delta requests by itself.
    "WebSocket reuse and delta on turn two":
      !!afterFirstTurn &&
      !!afterReuse &&
      afterReuse.requests > afterFirstTurn.requests &&
      afterReuse.connectionsReused > afterFirstTurn.connectionsReused &&
      afterReuse.deltaRequests > afterFirstTurn.deltaRequests &&
      stayedOnWebSocket(afterReuse),
    "abort warm-up answered on WebSocket":
      !!abort && answered(abort.first) && abort.afterFirst?.requests > 0,
    // A tool call can already reuse the socket during warm-up.
    "aborted on a reused WebSocket":
      abort?.fired === true &&
      abort.aborted?.stopReason === "aborted" &&
      abort.afterAbort?.connectionsReused > abort.afterFirst?.connectionsReused,
    "follow-up answered on WebSocket":
      !!abort && answered(abort.followUp) && abort.counters?.requests > abort.afterAbort?.requests,
    "abort session stayed on WebSocket": stayedOnWebSocket(abort?.counters),
    "zero held ref timers after shutdown": result.heldTimersAfterShutdown === 0,
    "Pi stats dropped on close": result.statsLeftAfterShutdown === 0,
  };
}
