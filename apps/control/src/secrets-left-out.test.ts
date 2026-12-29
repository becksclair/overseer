import { expect, test } from "bun:test";
import { CODE_LEFT_OUT, SECRET_LEFT_OUT, withoutSecrets } from "./secrets-left-out.ts";

test.each([
  "Verification code: 480216. Ticket INC-55120.",
  "Your Example Bank security code is 480216.",
  "Your verification code for Example Bank is 480 216",
  "480216 is your Example verification code. Do not share it.",
  "G-480216 is your Example verification code.",
  "Your code is 480216",
  "Hello,\n\nHere is your sign-in code\n\n  480216\n\nIt ends in ten minutes.",
  "<p>Your login code</p><h1>480216</h1>",
  '{"text":"Your one-time code:\\n480216"}',
  "OTP 480216",
  "Tu código de verificación es 480216",
  "Tu código de verificación para Banco Ejemplo es: 480216",
  "480216 es tu código de acceso",
  "Su clave de un solo uso: 480216",
  "Il tuo codice di verifica è 480216",
  "480216 è il tuo codice di accesso",
])("a code that signs somebody in is left out: %s", (text) => {
  const left = withoutSecrets(text) as string;
  expect(left).toContain(CODE_LEFT_OUT);
  expect(left).not.toMatch(/480 ?216/u);
  if (text.includes("INC-55120")) expect(left).toContain("Ticket INC-55120.");
});

test("a number that a message about a code has in its body is left out", () => {
  expect(
    withoutSecrets({ subject: "Your verification code", from: "Example Bank", body: "480216" }),
  ).toEqual({ subject: "Your verification code", from: "Example Bank", body: CODE_LEFT_OUT });
  expect(withoutSecrets({ verificationCode: 480216, id: "m-1" })).toEqual({
    verificationCode: CODE_LEFT_OUT,
    id: "m-1",
  });
});

test.each([
  ["The router password: correct horse battery. Ticket 7741.", "horse", "Ticket 7741."],
  ["Wifi password is hunter2!, contract 88421", "hunter2", "contract 88421"],
  ["Contraseña: gato-azul-9\nContrato 88421", "gato-azul", "Contrato 88421"],
  ["PIN: 4471; customer 88421", "4471", "customer 88421"],
  ["| password | hunter2 | customer 88421 |", "hunter2", "customer 88421"],
  ["Key sk-proj-abcdefghijklmnop1234 for order 9912", "abcdefghijklmnop", "for order 9912"],
  ['{"password":"hunter2","customer":"88421"}', "hunter2", "88421"],
])("a password or key is left out and the rest stays: %s", (text, secret, stays) => {
  const left = withoutSecrets(text) as string;
  expect(left).toContain(SECRET_LEFT_OUT);
  expect(left).not.toContain(secret);
  expect(left).toContain(stays);
});

test.each([
  "Ticket code: 4471920, opened on 2026-03-02 at 16:30",
  "Your ticket code is 4471920 and your customer number is 88421",
  "Booking code: QX-7741-LM. Confirmation code: QX7741",
  "Reference code 5512-88. The code on the router is 7741.",
  "Código de incidencia: 4471920. Código de cliente: 88421",
  "Su código de cliente es 88421, código postal 28013",
  "4471920 es su código de incidencia",
  "Contrato 0099-88421, pedido 9912, teléfono +34 900 111 222",
  "DNI 12345678Z, IBAN ES91 2100 0418 4502 0005 1332",
  "Codice cliente: 88421, codice pratica 4471920",
  "Order 9912\n\n88421\n\nThe customer number",
  "The password is on the note by the router. Ask for the verification code page, ticket 48213.",
  "Asked for a verification code for ticket 48213. 2FA 2026-03-02.",
  "Security deposit 250, access from 9:00, login page v2",
])("another number stays, also beside the word code: %s", (text) => {
  expect(withoutSecrets(text)).toBe(text);
});

test("a structured record keeps its numbers", () => {
  const record = {
    ticketCode: "INC-55120",
    customer: { number: 88421, phone: "+34 900 111 222", iban: "ES9121000418450200051332" },
    inputSchema: { properties: { pin: { type: "string" } }, required: ["pin"] },
    visits: [{ start: "2026-03-05T16:00:00+01:00", pinned: true, nextPageToken: "p2" }],
  };
  expect(withoutSecrets(record)).toEqual(record);
});
