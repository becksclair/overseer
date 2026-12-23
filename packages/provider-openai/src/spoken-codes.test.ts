import { expect, test } from "bun:test";
import { withSpokenCodes } from "./spoken-codes.ts";

test("puts the exact words beside each code, with every repeated digit", () => {
  expect(withSpokenCodes("Referencia 00745218, original.", "es-ES")).toBe(
    "Referencia 00745218 (se dice así: cero cero siete cuatro cinco dos uno ocho), original.",
  );
  expect(withSpokenCodes("Order 20418877.")).toBe(
    "Order 20418877 (say it as: two zero four one eight eight seven seven).",
  );
  expect(withSpokenCodes("Microondas Balay 3CG5172B0, código RES-408", "es-ES")).toBe(
    "Microondas Balay 3CG5172B0 (se dice así: tres C G cinco uno siete dos B cero), código RES-408 (se dice así: R E S guion cuatro cero ocho)",
  );
  expect(withSpokenCodes("Llama al +34 612 345 678.", "es-ES")).toBe(
    "Llama al +34 612 345 678 (se dice así: más tres cuatro seis uno dos tres cuatro cinco seis siete ocho).",
  );
});

test("leaves prices, sizes, dates, times, links and ordinary numbers alone", () => {
  for (const text of [
    "24,90 € IVA incluido, 28,5 cm, 1.250.000 euros, 1,250,000 people, 125000 €, 125000 euros",
    "2026-12-23, 23/12/2026, 19:30, L-V 09:30-19:30, 2026, 28014 Madrid, PR 422, v14.18.0",
    "https://shop.example/ref/00745218?x=12345678 and rebecca123456@example.com and /tmp/00745218",
    "commit 7a7ea6a6, 0.00745218, 100000%, MP3, 4K, COVID-19, GPT-5",
    "ES2114650100722030876293999",
  ])
    expect(withSpokenCodes(text, "es-ES")).toBe(text);
});
