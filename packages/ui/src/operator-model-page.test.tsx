import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import {
  isModelFavorite,
  OperatorModelPage,
  toggleFavoritePreference,
  type FavoritePreferences,
} from "./operator-model-page.tsx";

const empty: FavoritePreferences = { favorites: new Set(), unfavorited: new Set() };

test("T3 favorite models render starred without local storage overrides", () => {
  const html = renderToStaticMarkup(
    <OperatorModelPage
      dialog={{} as HTMLDialogElement}
      providers={[
        {
          instance_id: "codex",
          display_name: "Codex",
          models: [
            { id: "gpt-6.2-sol", label: "GPT-6.2 Sol", favorite: true, options: [] },
            { id: "gpt-6.1-terra", label: "GPT-6.1 Terra", options: [] },
          ],
        },
      ]}
      current={{ instanceId: "codex", model: "gpt-6.2-sol" }}
      message=""
      searchCatalog={async () => []}
      save={async () => {}}
    />,
  );
  expect(html).toContain('aria-pressed="true" aria-label="Unfavorite GPT-6.2 Sol"');
  expect(html).toContain('aria-pressed="false" aria-label="Favorite GPT-6.1 Terra"');
});

test("T3 favorites can be locally unfavorited and re-favorited without losing sync", () => {
  const key = JSON.stringify(["codex", "gpt-6.2-sol"]);
  expect(isModelFavorite(key, true, empty)).toBe(true);

  const dismissed = toggleFavoritePreference(empty, key, true);
  expect(isModelFavorite(key, true, dismissed)).toBe(false);
  expect([...dismissed.favorites]).toEqual([]);
  expect([...dismissed.unfavorited]).toEqual([key]);

  const restored = toggleFavoritePreference(dismissed, key, true);
  expect(isModelFavorite(key, true, restored)).toBe(true);
  expect([...restored.favorites]).toEqual([]);
  expect([...restored.unfavorited]).toEqual([]);
});

test("unfavoriting a model starred both locally and in T3 clears the local star too", () => {
  const key = JSON.stringify(["codex", "gpt-6.2-sol"]);
  const both: FavoritePreferences = { favorites: new Set([key]), unfavorited: new Set() };

  const dismissed = toggleFavoritePreference(both, key, true);
  expect(isModelFavorite(key, true, dismissed)).toBe(false);
  expect(isModelFavorite(key, undefined, dismissed)).toBe(false);
  expect([...dismissed.favorites]).toEqual([]);
  expect([...dismissed.unfavorited]).toEqual([key]);
});

test("non-T3 models toggle local favorites cleanly, even after an earlier T3 dismissal", () => {
  const key = JSON.stringify(["codex", "gpt-6.1-terra"]);
  const previouslyDismissed: FavoritePreferences = {
    favorites: new Set(),
    unfavorited: new Set([key]),
  };
  expect(isModelFavorite(key, undefined, previouslyDismissed)).toBe(false);

  const starred = toggleFavoritePreference(previouslyDismissed, key, undefined);
  expect(isModelFavorite(key, undefined, starred)).toBe(true);
  expect(isModelFavorite(key, true, starred)).toBe(true);
  expect([...starred.favorites]).toEqual([key]);
  expect([...starred.unfavorited]).toEqual([]);

  const cleared = toggleFavoritePreference(starred, key, undefined);
  expect(isModelFavorite(key, undefined, cleared)).toBe(false);
  expect([...cleared.favorites]).toEqual([]);
  expect([...cleared.unfavorited]).toEqual([]);
});
