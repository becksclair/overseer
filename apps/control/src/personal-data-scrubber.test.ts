import { expect, test } from "bun:test";
import { growth } from "@overseer/test-support";
import {
  DEFAULT_FORBIDDEN_MARKDOWN_SECTIONS,
  cardsIn,
  REDACTED_PLACEHOLDER,
  scrubPersonalData,
  scrubPersonalDataDetailed,
  scrubPersonalDataValue,
  stripForbiddenMarkdownSections,
} from "./personal-data-scrubber.ts";

test("strips forbidden Markdown sections including nested subsections, fences and EOF", () => {
  const markdown = [
    "# Personal Reference",
    "",
    "### Current Address",
    "Calle de Alcalá 123, 28009 Madrid",
    "",
    "## Banking",
    "Banco Fantasma account 999",
    "### Cards",
    "Visa details",
    "#### Nested card notes",
    "more nested banking text",
    "````markdown",
    "# not a heading inside a fence",
    "## Still Banking",
    "````",
    "### Still Banking After Fence",
    "still stripped",
    "",
    "## key accounts",
    "Key account secret text",
    "## Documents",
    "Passport scan text",
    "### Subsection of documents",
    "More document text",
    "## Notes",
    "Keep this note verbatim.",
    "",
    "### additional info in vaultwarden",
    "Vaultwarden secret text until EOF",
    "#### Nested vaultwarden text",
    "Still vaultwarden until EOF",
  ].join("\n");

  const result = stripForbiddenMarkdownSections(markdown);
  expect(result.strippedSections).toEqual([
    "Banking",
    "Key Accounts",
    "Documents",
    "Additional Info in Vaultwarden",
  ]);
  expect(result.text).toContain("# Personal Reference");
  expect(result.text).toContain("### Current Address");
  expect(result.text).toContain("Calle de Alcalá 123, 28009 Madrid");
  expect(result.text).toContain("## Notes");
  expect(result.text).toContain("Keep this note verbatim.");
  for (const forbidden of [
    "Banco Fantasma",
    "Visa details",
    "Nested card notes",
    "not a heading inside a fence",
    "Still Banking",
    "Key account secret text",
    "Passport scan text",
    "Subsection of documents",
    "Vaultwarden secret text until EOF",
    "Still vaultwarden until EOF",
  ]) {
    expect(result.text).not.toContain(forbidden);
  }
});

test("strips forbidden headings at # and ### levels and consecutive forbidden sections", () => {
  const variants = [
    "# Banking",
    "## Banking",
    "### Banking",
    "## **Key Accounts**",
    "### key accounts:",
    "## Additional Info in Vaultwarden",
    "### Documents",
  ];
  for (const heading of variants) {
    const markdown = `Before\n${heading}\nsecret material\n#### Nested\nnested secret\n# After\nAfter\n`;
    const result = stripForbiddenMarkdownSections(markdown);
    expect(result.strippedSections.length).toBe(1);
    expect(result.text).toContain("Before");
    expect(result.text).toContain("After");
    expect(result.text).not.toContain("secret material");
    expect(result.text).not.toContain("nested secret");
  }

  const consecutive = [
    "## Banking",
    "bank secret",
    "## Key Accounts",
    "key secret",
    "## Additional Info in Vaultwarden",
    "vault secret",
    "## Documents",
    "documents secret",
    "## Keep",
    "visible",
  ].join("\n");
  const stripped = stripForbiddenMarkdownSections(consecutive);
  expect(stripped.strippedSections).toEqual([
    "Banking",
    "Key Accounts",
    "Additional Info in Vaultwarden",
    "Documents",
  ]);
  expect(stripped.text).toContain("## Keep");
  expect(stripped.text).toContain("visible");
  for (const secret of ["bank secret", "key secret", "vault secret", "documents secret"]) {
    expect(stripped.text).not.toContain(secret);
  }
});

test("default forbidden sections cover the four personal reference headings", () => {
  expect([...DEFAULT_FORBIDDEN_MARKDOWN_SECTIONS]).toEqual([
    "Banking",
    "Key Accounts",
    "Additional Info in Vaultwarden",
    "Documents",
  ]);
});

test("preserves address, phone numbers, names, preferences, order IDs and scheduling verbatim", () => {
  const benign = [
    "### Current Address",
    "Calle de Alcalá 123, 28009 Madrid",
    "",
    "Venue: +34 912 345 678",
    "Mobile: 91 555 12 34",
    "US phone: +1 (415) 555-0199",
    "Contact: Marta",
    "Food preferences: no cilantro, extra spicy, vegetarian option",
    "Allergies: shellfish",
    "Order ID: ORD-2026-0042",
    "Scheduling note: Tuesday at 19:30, table for two by the window",
  ].join("\n");

  const result = scrubPersonalDataDetailed(benign, { stripForbiddenSections: true });
  expect(result.text).toBe(benign);
  expect(result.redactionCount).toBe(0);
  expect(result.strippedSections).toEqual([]);
  expect(scrubPersonalData(benign)).toBe(benign);
});

test("redacts Spanish and general ISO 13616 IBANs in spaced, compact, hyphenated and labeled forms", () => {
  const cases: [string, string][] = [
    ["ES91 2100 0418 4502 0005 1332", REDACTED_PLACEHOLDER],
    ["ES9121000418450200051332", REDACTED_PLACEHOLDER],
    ["ES91-2100-0418-4502-0005-1332", REDACTED_PLACEHOLDER],
    ["DE89 3704 0044 0532 0130 00", REDACTED_PLACEHOLDER],
    ["GB29 NWBK 6016 1331 9268 19", REDACTED_PLACEHOLDER],
    ["FR76 3000 6000 0112 3456 7890 189", REDACTED_PLACEHOLDER],
    ["IBAN: ES91 2100 0418 4502 0005 1332", `IBAN: ${REDACTED_PLACEHOLDER}`],
    ["IBAN: DE89370400440532013000", `IBAN: ${REDACTED_PLACEHOLDER}`],
  ];
  for (const [input, expected] of cases) {
    expect(scrubPersonalData(input)).toBe(expected);
  }
  for (const [input] of cases) {
    expect(scrubPersonalData(`Count ${input} paid`)).not.toMatch(/ES\d{2}|DE\d{2}|GB\d{2}|FR\d{2}/);
  }
});

test("redacts Visa, Mastercard and Amex card numbers with spaces or hyphens but keeps non-card numbers", () => {
  for (const card of [
    "4111 1111 1111 1111",
    "4111-1111-1111-1111",
    "4111111111111111",
    "4222 2222 2222 2",
    "4111111111111111111",
    "4111 1111 1111 1111 111",
    "4222 2222 2222 2222",
    "5555 5555 5555 4444",
    "5555555555554444",
    "3782 822463 10005",
    "378282246310005",
  ]) {
    expect(scrubPersonalData(`Card ${card} used`)).toBe(`Card ${REDACTED_PLACEHOLDER} used`);
  }
  expect(scrubPersonalData("Order reference 12345678901234")).toBe(
    "Order reference 12345678901234",
  );
});

test("redacts labeled CVV, expiry and PIN values", () => {
  for (const [input, expected] of [
    ["CVV: 123", "CVV: [REDACTED]"],
    ["CVC 456", "CVC: [REDACTED]"],
    ["Security code: 789", "Security code: [REDACTED]"],
    ["código de seguridad: 321", "código de seguridad: [REDACTED]"],
    ["Expiry: 12/28", "Expiry: [REDACTED]"],
    ["Exp: 05/27", "Exp: [REDACTED]"],
    ["Valid thru 11/2029", "Valid thru: [REDACTED]"],
    ["Caducidad: 03-30", "Caducidad: [REDACTED]"],
    ["PIN: 1234", "PIN: [REDACTED]"],
    ["pin: 98765", "pin: [REDACTED]"],
    ["Card PIN 4321", "Card PIN: [REDACTED]"],
    ["ATM pin code: 1111", "ATM pin code: [REDACTED]"],
  ] as const) {
    expect(scrubPersonalData(input)).toBe(expected);
  }
});

test("redacts Spanish DNI, NIE and labeled passport, NIF, NSS and SSN numbers", () => {
  expect(scrubPersonalData("identifier 12345678Z here")).toBe(
    `identifier ${REDACTED_PLACEHOLDER} here`,
  );
  expect(scrubPersonalData("identifier 12345678-Z here")).toBe(
    `identifier ${REDACTED_PLACEHOLDER} here`,
  );
  expect(scrubPersonalData("identifier X1234567L here")).toBe(
    `identifier ${REDACTED_PLACEHOLDER} here`,
  );
  expect(scrubPersonalData("identifier Y-7654321-A here")).toBe(
    `identifier ${REDACTED_PLACEHOLDER} here`,
  );
  for (const [input, expected] of [
    ["DNI: 12345678Z", "DNI: [REDACTED]"],
    ["Passport: AB1234567", "Passport: [REDACTED]"],
    ["Pasaporte: X12345678", "Pasaporte: [REDACTED]"],
    ["NIF: B12345678", "NIF: [REDACTED]"],
    ["NSS: 123456789012", "NSS: [REDACTED]"],
    ["SSN: 123-45-6789", "SSN: [REDACTED]"],
  ] as const) {
    expect(scrubPersonalData(input)).toBe(expected);
  }
});

test("redacts labeled passwords, passphrases, pass/pin lines and API keys", () => {
  for (const [input, expected] of [
    ["password: hunter2", "password: [REDACTED]"],
    ["contraseña: secreto", "contraseña: [REDACTED]"],
    ["Passphrase = blue horse", "Passphrase: [REDACTED]"],
    ["api_key: abc123", "api_key: [REDACTED]"],
    ["API key: xyz789", "API key: [REDACTED]"],
    ["pass: open sesame", "pass: [REDACTED]"],
    ["wifi pass: home123", "wifi pass: [REDACTED]"],
    ["pin: 1234", "pin: [REDACTED]"],
  ] as const) {
    expect(scrubPersonalData(input)).toBe(expected);
  }
});

test("redacts inline and multi-line recovery, MFA, OTP and backup codes", () => {
  expect(scrubPersonalData("Recovery codes: ABCD-1234 EFGH-5678")).toBe(
    "Recovery codes: [REDACTED]",
  );
  expect(scrubPersonalData("MFA backup codes: 1111-2222 3333-4444")).toBe(
    "MFA backup codes: [REDACTED]",
  );

  const input = [
    "Backup codes:",
    "- ABCD-1234",
    "- EFGH-5678",
    "",
    "OTP backup codes:",
    "  * IJKL-9012",
    "MFA backup codes:",
    "  - MNOP-3456",
  ].join("\n");
  const scrubbed = scrubPersonalData(input);
  expect(scrubbed).toContain("Backup codes:");
  expect(scrubbed).toContain("OTP backup codes:");
  expect(scrubbed).toContain("MFA backup codes:");
  expect(scrubbed).not.toMatch(/ABCD|EFGH|IJKL|MNOP|1234|5678|9012|3456/);
  expect(scrubbed.match(/\[REDACTED\]/g)?.length).toBe(4);
  expect(scrubbed).toContain("- [REDACTED]");
  expect(scrubbed).toContain("  * [REDACTED]");
  expect(scrubbed).toContain("  - [REDACTED]");
});

test("redacts PEM private keys, prefixed API tokens, 1Password references and Bearer tokens", () => {
  const pem = [
    "before",
    "-----BEGIN RSA PRIVATE KEY-----",
    "MIIEowIBAAKCAQEA",
    "secretline",
    "-----END RSA PRIVATE KEY-----",
    "after",
  ].join("\n");
  expect(scrubPersonalData(pem)).toBe("before\n[REDACTED]\nafter");

  for (const token of [
    "sk-proj-1234567890abcdefghij",
    "sk-abcdefghijklmnop1234",
    "ghp_1234567890abcdefghij1234567890",
    "op://Personal/Vault/Item",
  ]) {
    const scrubbed = scrubPersonalData(`token ${token} end`);
    expect(scrubbed).toBe(`token ${REDACTED_PLACEHOLDER} end`);
  }
  expect(scrubPersonalData("Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig")).toBe(
    `Authorization: Bearer ${REDACTED_PLACEHOLDER}`,
  );
});

test("supports extraSecrets, extraScrubber and recursive value scrubbing", () => {
  const literal = scrubPersonalDataDetailed("Bluebird said BLUEBIRD and bluebird.", {
    extraSecrets: ["bluebird"],
  });
  expect(literal.text).toBe("[REDACTED] said [REDACTED] and [REDACTED].");
  expect(literal.redactionCount).toBe(3);

  expect(scrubPersonalData("ab ab", { extraSecrets: ["ab"] })).toBe("ab ab");
  expect(scrubPersonalData("token a+b.c done", { extraSecrets: ["a+b.c"] })).toBe(
    "token [REDACTED] done",
  );

  let seen = "";
  const custom = scrubPersonalDataDetailed("codename ORCHID and ES91 2100 0418 4502 0005 1332", {
    extraScrubber: (text) => {
      seen = text;
      return text.replace(/orchid/gi, "[X]");
    },
  });
  expect(seen).not.toContain("ES91");
  expect(custom.text).toBe("codename [X] and [REDACTED]");
  expect(custom.redactionCount).toBe(2);

  expect(
    scrubPersonalDataDetailed("safe text", { extraScrubber: (text) => text }).redactionCount,
  ).toBe(0);

  expect(
    scrubPersonalDataDetailed("## Banking\nsecret", { stripForbiddenSections: true }).text,
  ).toBe("");
  expect(scrubPersonalData("## Banking\nsecret")).toBe("## Banking\nsecret");

  const input = {
    contact: "ES91 2100 0418 4502 0005 1332",
    nested: {
      secret: "password: hunter2",
      list: ["12345678Z", 42, null, true],
      deep: [{ note: "op://Personal/Vault/Item" }],
    },
    count: 3,
    nothing: null,
  };
  const scrubbedValue = scrubPersonalDataValue(input);
  expect(scrubbedValue).toEqual({
    contact: "[REDACTED]",
    nested: {
      secret: "[REDACTED]",
      list: ["[REDACTED]", 42, null, true],
      deep: [{ note: "[REDACTED]" }],
    },
    count: 3,
    nothing: null,
  });
  expect(input.contact).toBe("ES91 2100 0418 4502 0005 1332");
  expect(scrubPersonalDataValue(undefined)).toBeUndefined();
});

const longHeading = (spaces: number) => `## x${" ".repeat(spaces)}!\n## Banking\nsecret`;

test("hardens section stripping against BOM, unclosed/inline fences, fake closers, tabs, Setext and Obsidian heading decorations", async () => {
  // 1. UTF-8 BOM + Setext heading
  expect(
    stripForbiddenMarkdownSections("\uFEFF## Banking\nSecret\n## Preferences\nCoffee").text,
  ).toBe("## Preferences\nCoffee");
  expect(
    stripForbiddenMarkdownSections("Banking\n-------\nSecret IBAN\n\n# Preferences\nTea").text,
  ).toBe("# Preferences\nTea");

  // 2. Inline triple backticks & unclosed fence cannot bypass subsequent forbidden headings
  const unclosed = [
    "```code``` inline note",
    "```",
    "unclosed snippet",
    "## Banking",
    "Secret bank details",
    "## Preferences",
    "Oat milk",
  ].join("\n");
  const unclosedStripped = stripForbiddenMarkdownSections(unclosed).text;
  expect(unclosedStripped).not.toContain("Secret bank details");
  expect(unclosedStripped).toContain("Oat milk");

  // 3. Fake closing fence and tab-indented heading inside Banking cannot leak remainder
  const insideBanking = [
    "## Banking",
    "```txt",
    "```notclose",
    "## FakeExit",
    "leaked inside fence",
    "```",
    "\t## IndentedCodeBlock",
    "still inside banking",
    "## Delivery Notes",
    "Ring bell twice",
  ].join("\n");
  const bankingStripped = stripForbiddenMarkdownSections(insideBanking).text;
  expect(bankingStripped).not.toContain("leaked inside fence");
  expect(bankingStripped).not.toContain("still inside banking");
  expect(bankingStripped).toContain("Ring bell twice");

  // 4. Obsidian/Markdown heading decorations
  const decorated = [
    "## [Banking](https://example.com)",
    "hidden 1",
    "## [[Key Accounts]]",
    "hidden 2",
    "## 🏦 Banking (Spain)",
    "hidden 3",
    "## ==Documents== ^doc1",
    "hidden 4",
    "##\u00A0<b>Additional Info in Vaultwarden</b>",
    "hidden 5",
    "## Logistics",
    "### Current Address",
    "Calle Mayor 10",
  ].join("\n");
  const decStripped = stripForbiddenMarkdownSections(decorated).text;
  expect(decStripped).not.toMatch(/hidden [1-5]/);
  expect(decStripped).toContain("Calle Mayor 10");

  // 5. Linear performance (no cubic ReDoS on long headings with trailing spaces)
  expect(stripForbiddenMarkdownSections(longHeading(3000)).text).not.toContain("secret");
  expect(await growth(3000, longHeading, stripForbiddenMarkdownSections)).toBeLessThan(8);
});

test("catches 1-char trailing IBAN groups, lowercase IBANs, Markdown/table/JSON secrets, sensitive object keys, OTP/2FA, slash NSS and dotted DNI without corrupting benign prose", () => {
  // 1-char trailing IBAN groups (CH=21, PT=25) & lowercase IBANs
  expect(scrubPersonalData("Transfer CH93 0076 2011 6238 5295 7 today")).toBe(
    "Transfer [REDACTED] today",
  );
  expect(scrubPersonalData("PT50 0002 0123 1234 5678 9015 4")).toBe("[REDACTED]");
  expect(scrubPersonalData("de89 3704 0044 0532 0130 00")).toBe("[REDACTED]");
  expect(scrubPersonalData("gb29 nwbk 6016 1331 9268 19")).toBe("[REDACTED]");

  // Markdown bold/table/JSON secrets, OTP/2FA, lowercase bearer, PGP private key block
  expect(scrubPersonalData("**Password**: hunter2")).not.toContain("hunter2");
  expect(scrubPersonalData("**CVV**: 123 and **PIN**: 4321")).not.toMatch(/123|4321/);
  expect(scrubPersonalData("| Password | hunter2 |")).toBe("| Password | [REDACTED] |");
  expect(scrubPersonalData('{"password": "hunter2", "pin": 4321}')).not.toMatch(/hunter2|4321/);
  expect(scrubPersonalData("OTP: 847291 / 2FA: 192837 / bearer tok_abcdef123456")).not.toMatch(
    /847291|192837|tok_abcdef123456/,
  );
  expect(
    scrubPersonalData("Passport: ABC 123456, NSS: 28/12345678/90, DNI 12.345.678-Z"),
  ).not.toMatch(/ABC 123456|28\/12345678\/90|12\.345\.678-Z/);
  expect(
    scrubPersonalData(
      "-----BEGIN PGP PRIVATE KEY BLOCK-----\nabc123\n-----END PGP PRIVATE KEY BLOCK-----",
    ),
  ).toBe("[REDACTED]");

  // Sensitive object keys
  expect(
    scrubPersonalDataValue({
      password: "plain-value",
      cvv: "987",
      pin: 4321,
      recovery_codes: ["ABCD-EFGH", "IJKL-MNOP"],
      address: "Calle Mayor 12, Madrid",
    }) as unknown,
  ).toEqual({
    password: "[REDACTED]",
    cvv: "[REDACTED]",
    pin: "[REDACTED]",
    recovery_codes: ["[REDACTED]", "[REDACTED]"],
    address: "Calle Mayor 12, Madrid",
  });

  // Zero false positives on prose, tracking/order numbers, and 00-prefixed international phone numbers
  const benign =
    "Bring your passport tomorrow. Renew DNI appointment. Visit Seguridad Social office. FedEx tracking 6129999999999, Order 4000000000000, call 0034 912 345 674.";
  expect(scrubPersonalData(benign)).toBe(benign);
});

const strip = (note: string) => stripForbiddenMarkdownSections(note).text;

test("only a real heading ends a private section, whatever else it holds", () => {
  for (const inside of [
    "| Bank | Branch |\n|---|---|\n| Santander | North |\n---",
    "Santander\n---",
    "Santander\n===",
    "<!--\n## Note\n-->",
    "<!-- a\n```\n-->\n```\n## Note\n```",
    "%%\n## Note\n%%",
    "<pre>\n## Note\n</pre>",
    "```\n## Note\n```",
    "- Santander\n  ## Cards",
  ]) {
    const note = `## Contact\nMobile\n## Banking\n${inside}\nhidden\n## Address <!-- home -->\nSafe`;
    expect(strip(note)).toBe("## Contact\nMobile\n## Address <!-- home -->\nSafe");
  }
  // What is left open hides the rest of the note, so nothing after it is let through.
  for (const open of ["<!--", "%%", "```"])
    expect(strip(`## Banking\n${open}\n## Note\nhidden`)).toBe("");
});

test("any separator after a private name, and any underline, still make it private", () => {
  for (const heading of [
    "## Banking — Spain",
    "## Banking – Personal",
    "## Banking, cards",
    "## Documents & IDs",
    "## Key Accounts | main",
    "Banking\n=",
    "Banking\n-",
  ])
    expect(strip(`${heading}\nhidden\n# Contact\nMobile`)).toBe("# Contact\nMobile");
  const other = "## Documentation\nkept\n## Banking hours of the library\nkept";
  expect(strip(other)).toBe(other);
});

test("front matter hides nothing below it and keeps its own private properties back", () => {
  expect(strip("---\ntitle: Me\ndocuments: private\n---\nMobile\n### Address\nHome")).toBe(
    "---\ntitle: Me\n---\nMobile\n### Address\nHome",
  );
  expect(
    strip("---\nbanking:\n  - hidden\n- hidden\ntags: [me]\n---\nMobile\n## Banking\nhidden"),
  ).toBe("---\ntags: [me]\n---\nMobile");
  // A note that merely starts with a rule has no front matter.
  for (const heading of ["## Banking", " ## Banking", "Banking\n---"])
    expect(strip(`---\n${heading}\nhidden\n---\nhidden\n# Contact\nMobile`)).toBe(
      "---\n# Contact\nMobile",
    );
});

test("blocks Setext breakout inside forbidden sections, colon-inside-bold secrets, adjacent table cells, camelCase keys, and 64KB ReDoS inputs", async () => {
  // Setext horizontal rules and single dash inside ## Banking must NOT break out of stripping
  for (const snippet of [
    "## Banking\n- Santander\n---\nSecret sort code 20-30-40\n## Safe\nok",
    "## Banking\n> Santander\n---\nSecret sort code 20-30-40\n## Safe\nok",
    "## Banking\n    Santander\n---\nSecret sort code 20-30-40\n## Safe\nok",
    "## Banking\nSantander\n-\nSecret sort code 20-30-40\n## Safe\nok",
  ]) {
    const stripped = stripForbiddenMarkdownSections(snippet).text;
    expect(stripped).not.toContain("Secret sort code");
    expect(stripped).not.toContain("Santander");
    expect(stripped).toContain("## Safe\nok");
  }

  // Colon-inside-bold Obsidian formatting, adjacent table cells, and camelCase object keys
  expect(scrubPersonalData("**PIN:** 4321")).not.toContain("4321");
  expect(scrubPersonalData("**CVV:** 123")).not.toContain("123");
  expect(scrubPersonalData("**Expiry:** 12/28")).not.toContain("12/28");
  expect(scrubPersonalData("**Passport:** AB123456")).not.toContain("AB123456");
  expect(scrubPersonalData("**Password:** hunter2")).not.toContain("hunter2");
  expect(scrubPersonalData("| PIN | 4321 | CVV | 123 |")).toBe(
    "| PIN | [REDACTED] | CVV | [REDACTED] |",
  );
  expect(
    scrubPersonalDataValue({
      userPassword: "pw",
      accessToken: "tok",
      refreshToken: "ref",
      recoveryCodes: ["A1B2-C3D4"],
      otpCode: "884422",
      totpSecret: "JBSWY3DPEHPK3PXP",
      cardCvv: "777",
      nextPageToken: "page-2",
    }) as unknown,
  ).toEqual({
    userPassword: "[REDACTED]",
    accessToken: "[REDACTED]",
    refreshToken: "[REDACTED]",
    recoveryCodes: ["[REDACTED]"],
    otpCode: "[REDACTED]",
    totpSecret: "[REDACTED]",
    cardCvv: "[REDACTED]",
    nextPageToken: "page-2",
  });

  // 64KB adversarial inputs must complete in linear time
  const documents: Array<(size: number) => string> = [
    (size) => `## ${"[".repeat(size)}`,
    (size) => `## ${"[[".repeat(size / 2)}`,
    (size) => `## x${" ".repeat(size)}!`,
    (size) => `## ${":".repeat(size)}!`,
    (size) => `## ${"<".repeat(size)}`,
    (size) => "```a\n".repeat(size / 5),
  ];
  for (const document of documents)
    expect(await growth(16_000, document, stripForbiddenMarkdownSections)).toBeLessThan(8);
  const accountLike: Array<(size: number) => string> = [
    (size) => `IBAN AA00${"a".repeat(41)} `.repeat(size / 51),
    (size) => `AA00${"a".repeat(41)} `.repeat(size / 46),
  ];
  for (const input of accountLike)
    expect(await growth(16_000, input, scrubPersonalData)).toBeLessThan(8);
});

test("records canonical section names only, redacts NBSP/Unicode-space IBANs and cards, and safely defines __proto__ without prototype mutation", () => {
  // Finding 1: strippedSections must never leak raw heading text containing secrets
  const headingWithSecret =
    "## Banking (ES91 2100 0418 4502 0005 1332)\nSecret bank info\n## Preferences\nCoffee\n";
  const stripped = stripForbiddenMarkdownSections(headingWithSecret);
  expect(stripped.strippedSections).toEqual(["Banking"]);
  expect(JSON.stringify(stripped)).not.toContain("ES91");

  // Finding 6: NBSP (\u00A0), narrow NBSP (\u202F), thin space (\u2009), and Unicode dashes (\u2013/\u2212)
  expect(
    scrubPersonalData("IBAN ES91\u00A02100\u00A00418\u00A04502\u00A00005\u00A01332 paid"),
  ).toBe("IBAN: [REDACTED] paid");
  expect(
    scrubPersonalData("Transfer DE89\u202F3704\u20090044\u20130532\u22120130\u00A000 now"),
  ).toBe("Transfer [REDACTED] now");
  expect(scrubPersonalData("Pay 4532\u00A01234\u202F5678\u20139010 ok")).toBe("Pay [REDACTED] ok");

  // Finding 8: __proto__ own property must not mutate prototype
  const parsed = JSON.parse(
    '{"__proto__":{"polluted":true},"note":"ES91 2100 0418 4502 0005 1332"}',
  );
  const scrubbed = scrubPersonalDataValue(parsed) as Record<string, unknown>;
  expect(Object.getPrototypeOf(scrubbed)).toBe(Object.prototype);
  expect((scrubbed as { polluted?: unknown }).polluted).toBeUndefined();
  expect(Object.prototype.hasOwnProperty.call(scrubbed, "__proto__")).toBe(true);
  expect(Object.getOwnPropertyDescriptor(scrubbed, "__proto__")?.value).toEqual({
    polluted: true,
  });
  expect(scrubbed.note).toBe("[REDACTED]");
});

/** What the owner reads of a call on which only this was said. */
const reported = (text: string) => scrubPersonalData(text, { reportOf: cardsIn(text) });

test("what else a call can go on about reaches the owner as it was said", () => {
  for (const said of [
    "Security code: 447 for the gate.",
    "The offer expires 12/06.",
    "Clave: 4471, 5582. El jueves.",
    "PIN: 4471/5582, from 17:00 on Thursday.",
    "Verification code: 4 4 7 1 and it holds until Thursday.",
    "You can pay by card. PIN: 4471 for the gate.",
    "# Documents\nBring the lease.",
    "The deposit goes to IBAN ES91 2100 0418 4502 0005 1332, by Thursday. PIN: 4471.",
    "IBAN: GB82 WEST 1234 5698 7654 32 today",
    // Four of its groups look like a card.
    "Pay to ES88 4111 1111 1111 1111 1332, clave: 4471",
    "DNI: 12345678Z, NIE X1234567L, passport AAB123456",
    "Verification code: QF-3085. Bring it Thursday.",
    "Verification code: 4471 and booking reference QF-3085.",
    "Verification code: 4471 and DNI 12345678Z.",
  ])
    expect(reported(said)).toBe(said);
});

test("a card's own numbers stay out of a report, however they are labeled", () => {
  for (const [said, secret] of [
    ["Card verification code: 739", "739"],
    ["Card PIN: 4802", "4802"],
    ["CVV: 739, PIN: 4802", "4802"],
    ["4111 1111 1111 1111, verification code: 739", "739"],
    ["4111 1111 1111 1111, verification code: 7-3-9", "7-3-9"],
    ["4111 1111 1111 1111, verification code: 739 28 May", "739"],
    ["4111 1111 1111 1111, expires 12/27", "12/27"],
    ["Card PIN: 123456", "123456"],
    ["ATM pin code: 1111", "1111"],
    ["Card PIN: 4802, expires 12/27", "12/27"],
    ["Card **PIN:** 4802, expires 12/27", "4802"],
    ["Card **PIN:** 4802, expires 12/27", "12/27"],
    ["**ATM** *PIN* 4802", "4802"],
  ] as const)
    // What was looked up can have a card that nobody spoke of on the call.
    for (const heard of [said, "We open on Thursday."])
      expect(scrubPersonalData(said, { reportOf: cardsIn(heard) })).not.toContain(secret);
});

test.each([
  ["Password: harbour7. Available Thursday.", "harbour7", ". Available Thursday."],
  ["Wifi password: harbour7 and we open at nine", "harbour7", " and we open at nine"],
  ["**Password:** harbour7, 17:00 on Thursday", "harbour7", ", 17:00 on Thursday"],
  ["Password: Tr0ub4dor &3 on Thursday", "Tr0ub4dor &3", " on Thursday"],
  [
    "Password: harbour7 on Thursday for parcel EP-552",
    "harbour7",
    " on Thursday for parcel EP-552",
  ],
  ["Password: correct horse, battery. Thursday", "correct horse, battery", ". Thursday"],
  ["Password: 7 3 9 1 on Thursday", "7 3 9 1", " on Thursday"],
  ['The secret: "red door 7" until Thursday', '"red door 7"', " until Thursday"],
  ["Contraseña: puerto7. Disponible el jueves", "puerto7", ". Disponible el jueves"],
  ["wifi pass: harbour7; Thursday", "harbour7", "; Thursday"],
  ["Recovery codes: 1. abcd1234 2. efgh5678", "1. abcd1234 2. efgh5678", ""],
  ["Seed phrase: apple. river, stone", "apple. river, stone", ""],
])("a secret takes no more than itself: %s", (text, secret, rest) => {
  const kept = text.slice(0, text.indexOf(secret)) + REDACTED_PLACEHOLDER + rest;
  expect(scrubPersonalData(text, { matterCodes: [] })).toBe(kept);
  expect(reported(text)).toBe(kept);
  // With the line breaks gone, it is scrubbed once more.
  expect(scrubPersonalData(kept, { matterCodes: [] })).toBe(kept);
});

const forCall = (text: string) => scrubPersonalData(text, { matterCodes: ["4802"] });

test("scrubbing for a call and its report takes no longer for each secret or code there is", async () => {
  for (const part of ["password: ", 'password: "a1 ', "otp: 480216, ", "wifi pass ", "4802, "])
    for (const scrub of [forCall, reported])
      expect(
        await growth(8_000, (size) => `password: ${part.repeat(size / part.length)}`, scrub),
      ).toBeLessThan(8);
});

test("an errand keeps identity and account fields in tables and JSON but never credentials", () => {
  const text =
    '| DNI | 12345678Z | PIN | 4815 |\n{"iban": "ES9121000418450200051332", "password": "hunter2"}';
  const safe = scrubPersonalData(text, { matterCodes: [] });
  expect(safe).toContain("12345678Z");
  expect(safe).toContain("ES9121000418450200051332");
  expect(safe).not.toMatch(/4815|hunter2/u);
});
