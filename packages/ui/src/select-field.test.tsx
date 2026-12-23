import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { SelectField, type SelectFieldProps, type SelectKind } from "./select-field.tsx";

const options = (...entries: [value: string, label: string][]) =>
  entries.map(([value, label]) => ({ value, label, disabled: false }));
const PACING = options(["low", "Patient"], ["medium", "Balanced (default)"], ["high", "Snappy"]);

function markup(kind: SelectKind, props: Partial<SelectFieldProps>) {
  return renderToStaticMarkup(
    <SelectField
      kind={kind}
      label="Field"
      options={[]}
      value={undefined}
      triggerId="field-trigger"
      onSelect={() => undefined}
      {...props}
    />,
  );
}

test("the effort meter supplements the selected label and leaves unknown levels ungraded", () => {
  const choices = options(["low", "Low"], ["high", "High"], ["adaptive", "Adaptive"]);
  const effort = (value: string) => markup("effort", { options: choices, value });
  expect(effort("low")).toContain("Low");
  expect(effort("low").match(/data-filled="true"/g)).toHaveLength(1);
  expect(effort("high").match(/data-filled="true"/g)).toHaveLength(3);
  expect(effort("adaptive")).not.toContain("ui-effort");
  expect(effort("adaptive")).toContain("Adaptive");
});

test("offers a sample of the selected voice only when that voice was recorded", () => {
  const voices = options(["marin", "Marin"], ["coral", "Coral"]);
  const marin = markup("voice", { options: voices, value: "marin" });
  expect(marin).toContain('aria-label="Play Marin sample"');
  expect(marin).toContain('aria-label="Field, Marin"');
  expect(marin).toContain('aria-haspopup="dialog"');

  const coral = markup("voice", { options: voices, value: "coral" });
  expect(coral).toContain('aria-label="Field, Coral"');
  expect(coral).not.toContain("sample");
  expect(markup("voice", { options: voices, value: "marin", provider: "other" })).not.toContain(
    "sample",
  );
});

test("shows a persona's name and keys the portrait to its ID", () => {
  const personas = options(["sky", "Kate · r16"], ["other", "Kate · r2"]);
  const kate = markup("persona", { options: personas, value: "sky" });
  expect(kate).toContain('data-persona="sky"');
  expect(kate).toContain(">Kate</span>");
  expect(kate).not.toContain("r16");
  expect(markup("persona", { options: personas, value: "other" })).toContain(
    'data-persona="other"',
  );
});

test("presents reply pacing as a radio group with the chosen pause", () => {
  const html = markup("pacing", { options: PACING, value: "medium", speaker: "Marta" });
  expect(html).toContain('role="radiogroup"');
  expect(html.match(/role="radio"/g)).toHaveLength(3);
  expect(html.match(/aria-checked="true"/g)).toHaveLength(1);
  expect(html).toContain('aria-label="Balanced (default)"');
  expect(html).toContain("width:60px");
  expect(html).toContain("<span>Marta</span>");
  expect(html).toContain("Keeps a natural conversational pace.");

  const described = PACING.map((option) => ({ ...option, description: "From the service." }));
  expect(markup("pacing", { options: described, value: "low" })).toContain("From the service.");
});

test("lists pacing choices the illustration cannot place", () => {
  const html = markup("pacing", {
    options: [...PACING, ...options(["auto", "Auto"])],
    value: "low",
  });
  expect(html).toContain('role="combobox"');
  expect(html).not.toContain("radiogroup");
});

test("states the only voice model instead of offering a list of one", () => {
  const one = options(["gpt-live-1.2", "GPT-Live 1.2"]);
  expect(markup("model", { options: one, value: "gpt-live-1.2" })).not.toContain("combobox");
  expect(markup("model", { options: one, value: undefined })).toContain("combobox");
  expect(
    markup("model", { options: [...one, ...options(["next", "Next"])], value: "next" }),
  ).toContain("combobox");
});

test("disables every control of a disabled field", () => {
  const voices = options(["coral", "Coral"], ["sage", "Sage"]);
  expect(markup("voice", { options: voices, value: "coral", disabled: true })).toContain(
    'disabled=""',
  );
  expect(
    markup("pacing", { options: PACING, value: "low", disabled: true }).match(/disabled=""/g),
  ).toHaveLength(3);
  expect(markup("list", { options: [] })).toContain('disabled=""');
});
