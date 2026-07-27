export type GeminiTurnEvent =
  | { kind: "input-transcript"; turn: string; text: string }
  | { kind: "output-transcript"; turn: string; text: string }
  | { kind: "server-content"; turn: string; text?: string; complete: boolean };

export interface GeminiTurn {
  turn: string;
  input: string;
  output: string;
  serverText: string;
  serverComplete: boolean;
}

export class GeminiTurnAssembler {
  readonly #turns = new Map<string, GeminiTurn>();

  accept(event: GeminiTurnEvent): GeminiTurn {
    const turn = this.#turns.get(event.turn) ?? {
      turn: event.turn,
      input: "",
      output: "",
      serverText: "",
      serverComplete: false,
    };
    if (event.kind === "input-transcript") turn.input += event.text;
    if (event.kind === "output-transcript") turn.output += event.text;
    if (event.kind === "server-content") {
      turn.serverText += event.text ?? "";
      turn.serverComplete ||= event.complete;
    }
    this.#turns.set(event.turn, turn);
    return { ...turn };
  }

  release(turn: string): boolean {
    // Server completion only covers server-content. Callers must wait until all
    // independently delivered transcript streams are drained before releasing.
    return this.#turns.delete(turn);
  }

  get retainedTurns(): number {
    return this.#turns.size;
  }
}
