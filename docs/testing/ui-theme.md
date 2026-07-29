# Renderer theme verification

Overseer’s desktop and Android renderers use the same semantic light-theme vocabulary while keeping platform layout rules local to each client. The theme is intentionally blue-violet: the desktop voice orb remains the identity anchor, and surrounding surfaces use warm neutral canvas, muted lavender elevation, dark plum text, hairline borders, and a restrained violet action accent.

The reusable token families are `--color-*`, `--shadow-*`, and `--radius-*`. Both clients keep the same core canvas, surface, text, border, accent, shadow, and radius token names; platform-specific interaction states may extend that core. Desktop owns its values in `apps/desktop/src/desktop-app.css`, and Android owns its values in `apps/android/src/style.css`. This duplication is deliberate: neither renderer imports the other at runtime and no shared runtime or packaging contract is required for visual parity.

## Checks

Run the repository checks from the root:

```sh
bun test apps/desktop/src/theme.test.ts apps/android/src/theme.test.ts
bun run --cwd apps/desktop build
bun run --cwd apps/android build
```

The theme tests snapshot the semantic tokens and assert the responsive layout gates. For visual acceptance, capture both clients at their normal light-mode sizes and check:

- the orb stays blue-violet and remains the strongest desktop identity element;
- panels are visibly elevated from the canvas without heavy contrast;
- primary actions are violet while secondary and destructive actions remain distinguishable;
- settings labels, API terms, status copy, focus rings, and disabled controls remain legible;
- session cards and native Reset/deletion confirmations preserve visible keyboard focus, while destructive and retry states remain distinguishable;
- desktop collapses cleanly below 560 px, and Android remains usable at 360 px including safe-area padding.

Screenshot evidence belongs in `output/playwright/` and is not a shipped asset.
