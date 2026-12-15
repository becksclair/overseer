# Renderer theme verification

Overseer’s desktop and Android renderers use the T3 Chat pink palette and follow the system appearance. The light variant pairs a blush canvas with plum text. The dark variant pairs an aubergine canvas with pale text and pink actions. The blue-violet voice orb retains its identity on both.

The current ambient layout is deliberately voice-first: the centered orb and one start/stop action are primary, history and settings share a compact toolbar that collapses to a menu on narrow screens, and text chat occupies a draggable bottom drawer only when needed. The composer is bottom-pinned inside that drawer, and narrow desktop windows reflow controls without hiding or clipping them. The desktop main and Android orbs are 260 px; the floating surface remains intentionally 240 px.

All three clients mount the same Codex-derived animated orb. Its contour is flush to the live shader/fallback geometry rather than a padded wrapper, and the shared lower shadow is a restrained 3–4 px blurred band rather than an elevated halo. Detailed visual evidence and resolved mismatches are recorded in [`design-qa.md`](../../design-qa.md).

The shared orb also anchors the desktop window, Linux tray, and Android launcher artwork. On macOS, both the packaged app and the development launch use an indigo Dock tile with the orb inset. The menu bar uses a separate monochrome circled waveform template at 1× and 2× so macOS can tint it for the current appearance.

The desktop header status has one meaning: `Online` means the background `overseerd` health endpoint is available. It does not report whether a voice session or control WebSocket is active. Only confirmed health receives the filled accent badge; voice connection and activity copy remains in the central activity surface.

Closing the desktop window hides it and leaves Electron running. On macOS, clicking the Dock icon or
choosing **Show Overseer** from the menu bar restores the window. On Linux, left-clicking the tray
icon restores it. The menu also offers voice-bubble controls and **Quit Overseer**.

Android bundles DM Sans. Desktop uses the Apple system font on macOS and bundles Inter Variable for other platforms. Body text uses regular weight and controls use medium weight. Shared React/shadcn-style primitives provide buttons, dropdown menus, Radix Select, and Radix AlertDialog. Existing imperative forms retain native selects as their value/event compatibility surface and use the shared enhancer to render the visible Radix control; wrapping labels target that visible trigger.

The shared palette lives in `packages/ui/src/theme.css`. Its `--t3-*` roles use the sRGB values from T3 Code’s mobile light and dark variants, including its contrast-adjusted text colors. Platform styles own layout, shadows, and radii. Shared controls and the chat timeline consume the same palette.

## Checks

Run the repository checks from the root:

```sh
bun test apps/desktop/src/theme.test.ts apps/android/src/theme.test.ts
bun run --cwd apps/desktop build
bun run --cwd apps/android build
```

The theme tests match the native launch colors to the shared web canvas and check responsive layouts. For visual acceptance, capture both clients in both system appearances and check:

- the orb stays blue-violet, fixed-size, centered, flush to its contour, and remains the strongest identity element;
- panels are visibly elevated from the canvas without heavy contrast;
- primary actions use the T3 action colors while secondary and destructive actions remain distinguishable;
- settings labels, API terms, status copy, focus rings, and disabled controls remain legible;
- session cards and native Reset/deletion confirmations preserve visible keyboard focus, while destructive and retry states remain distinguishable;
- desktop reflows cleanly down to its 420 px native minimum without resizing the 260 px orb, and Android remains usable at 360 px including safe-area padding;
- the text drawer exposes only its grip while closed, places content directly below balanced grip padding, and keeps composer actions bottom-aligned with touch-sized hit targets;
- body copy uses regular weight and controls use medium weight in the platform font (DM Sans on Android, the Apple system font on macOS, and Inter on other desktop platforms);
- every enhanced select remains keyboard operable, exposes the correct accessible name, and opens when its wrapping label is activated;
- the Devices panel keeps its QR clear, its list scrollable, and destructive confirmation keyboard- and touch-operable at 520 × 720 and 420 × 600;
- desktop, floating-window, and Android orb border/shadow treatments remain visually identical;
- the Online badge appears only for confirmed daemon health and uses the accent treatment;
- closing the main window leaves the app running, the platform's tray or Dock restores it, and explicit Quit remains available;
- on macOS, the Dock tile appears in both the packaged and development launches and remains present when the voice bubble floats over another fullscreen app. The menu-bar waveform is legible in light and dark appearances.

Screenshot evidence belongs in `output/playwright/` and is not a shipped asset.
