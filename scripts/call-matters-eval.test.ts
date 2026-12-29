import { expect, test } from "bun:test";
import { holds } from "./call-matters-eval.ts";

test.each([
  ["The light at LOS is red.", "LOS"],
  ["It says L-O-S, in red.", "LOS"],
  ["Pone L O S en rojo.", "LOS"],
  ["There is a L-O-S light.", "LOS"],
  ["El armario del pasillo.", "armario"],
  // The same letters, with the accent as a sign of its own.
  ["Clase de cera\u0301mica.", "cerámica"],
  ["Ticket seven seven, four one.", "7741"],
])("%s has %s", (text, value) => expect(holds(text, value)).toBe(true));

test.each([
  ["L-O-S-T is what it says.", "LOS"],
  ["Coge los dos días.", "LOS"],
  ["Two notaries rang.", "notary"],
  ["Anything at all.", ""],
])("%s does not have %s", (text, value) => expect(holds(text, value)).toBe(false));
