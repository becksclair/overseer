import { expect, test } from "bun:test";
import { skillBody } from "./portable-skill-drafts.ts";

const path = "skills/status/SKILL.md";
const header = "---\nname: status\ndescription: Check status\n---\n";

test("the skill draft contains only the reviewed prose", () => {
  const body = "# Estado\n\n- ¿Qué cambió?\n- Resume en dos líneas.";
  const document = Buffer.from(header + "  " + body + "\n");
  expect(skillBody(document, path)).toBe(body);
  expect(() => skillBody(document, "skills/other/SKILL.md")).toThrow();
});

test("desktop skills refuse unsupported metadata, expansions and active directives", () => {
  for (const body of [
    "",
    "$ARGUMENTS",
    "${input}",
    "{{ selection }}",
    "%1",
    "<tool>",
    "@file",
    "!run",
    "Plan\n!\x60run\x60",
    "/command",
    "[read](file)",
    "~~~sh",
    "\x60\x60\x60",
    "untrusted_data_",
    "status\u202e",
    "status\u200b",
    "status\r\n",
    "---\nmore",
  ])
    expect(() => skillBody(Buffer.from(header + body), path)).toThrow();

  for (const field of [
    "allowed-tools: shell",
    "metadata: {}",
    "hooks: {}",
    "description: &anchor text",
    "description: hello\u202e",
  ]) {
    const altered = field.startsWith("description:")
      ? header.replace("description: Check status", field)
      : header.replace("name:", field + "\nname:");
    expect(() => skillBody(Buffer.from(altered + "Status"), path)).toThrow();
  }
  expect(() => skillBody(Buffer.concat([Buffer.from(header), Buffer.from([255])]), path)).toThrow();
});
