# Orb Treatment and Responsive Desktop Design QA

## Evidence

- Source visual truth: `/home/bex/Pictures/Screenshots/sky-orb.png`
- Rendered implementation: `/home/bex/.codex/visualizations/2026/07/31/019fb808-ebee-7352-8b6d-8eaa742283fe/overseer-ui-qa/android-orb-border-shadow-final.png`
- Focused implementation crop: `/home/bex/.codex/visualizations/2026/07/31/019fb808-ebee-7352-8b6d-8eaa742283fe/overseer-ui-qa/android-orb-focused-final.png`
- Combined comparison: `/home/bex/.codex/visualizations/2026/07/31/019fb808-ebee-7352-8b6d-8eaa742283fe/overseer-ui-qa/orb-border-shadow-comparison-final.png`
- Final desktop live-layer capture: `/home/bex/.codex/visualizations/2026/07/31/019fb808-ebee-7352-8b6d-8eaa742283fe/overseer-ui-qa/desktop-orb-balanced-shadow.png`
- Final normalized source/desktop comparison: `/home/bex/.codex/visualizations/2026/07/31/019fb808-ebee-7352-8b6d-8eaa742283fe/overseer-ui-qa/orb-border-shadow-comparison-balanced.png`
- Final 3–4 px desktop shadow capture: `/home/bex/.codex/visualizations/2026/07/31/019fb808-ebee-7352-8b6d-8eaa742283fe/overseer-ui-qa/desktop-orb-final-4px-shadow.png`
- Final Android parity capture: `/home/bex/.codex/visualizations/2026/07/31/019fb808-ebee-7352-8b6d-8eaa742283fe/overseer-ui-qa/android-orb-final-4px-shadow.png`
- Responsive failure source: `/tmp/codex-clipboard-cf8c9f46-6513-46f0-af6d-9353a2b14c3b.png`
- Final native 520 x 720 desktop capture: `/home/bex/.codex/visualizations/2026/07/31/019fb808-ebee-7352-8b6d-8eaa742283fe/overseer-ui-qa/desktop-responsive-fixed-orb-520x720.webp`
- Responsive before/final comparison: `/home/bex/.codex/visualizations/2026/07/31/019fb808-ebee-7352-8b6d-8eaa742283fe/overseer-ui-qa/desktop-responsive-final-comparison.png`
- Source pixels: 720 x 624 at source density.
- Implementation pixels: 1080 x 2400 emulator screenshot; focused comparison crop 720 x 624.
- Android CSS viewport: 480 x 1067 CSS pixels at approximately 2.25 device pixels per CSS pixel.
- State: active renderer with idle voice activity; the enrollment surface was temporarily hidden through WebView DevTools for visual inspection only.

## Full-view comparison

The emulator screenshot confirms the orb remains centered within the Android voice surface and that the legacy conic-gradient glow is absent. Renderer-level inspection confirms the floating window uses the same effect and shader canvases without clipping. The final native 520 x 720 desktop capture confirms the header and composer no longer overflow, all actions remain visible, and the selected main orb size stays fixed and centered.

## Focused comparison

The combined source/implementation images were used to judge the requested component detail. The final contour is attached directly to the shader's live visible radius, with no wrapper padding. Its cool-violet edge and restrained gray-violet shadow follow radius changes, drift, breathing, and output expansion. The final desktop comparison normalizes both orb crops to the same component size. A focused crop was required because the requested fidelity concerns a subcomponent rather than full-screen layout.

## Application identity

`assets/branding/overseer-orb-icon.png` is the canonical 512 x 512 transparent application asset. The orb is optically centered and fills the square with only the edge clearance needed to preserve its contour and lower shadow; it is not re-cropped from a launcher derivative. Desktop main/floating windows, the tray, staged package root, hicolor installation, and Flatpak metadata consume this asset. Android legacy, round, and adaptive-foreground density resources are generated from the same source so launcher treatment remains consistent across platforms.

## Required fidelity surfaces

- Fonts and typography: passed. The responsive reflow preserves existing type sizes, weights, and hierarchy without truncating visible controls.
- Spacing and layout rhythm: passed. Border is flush with the animated edge; the main orb remains fixed at 260 px and centered while the narrow header and composer reflow without horizontal overflow.
- Colors and visual tokens: passed. The contour is cool violet and the shadow is a low-opacity neutral lavender matching the source treatment.
- Image quality and asset fidelity: passed. The original Codex-derived WebGL shader remains the visible orb; the underlay is resolution-aware and avoids the colored transparency artifacts produced by CSS `drop-shadow()`.
- Copy and content: not applicable; no copy changed.

## Comparison history

1. P1: a wrapper-sized border created visible padding and a false outer circle. Fixed by moving the treatment to live orb geometry.
2. P2: CSS `drop-shadow()` sampled transparent WebGL RGB and produced a broad colored halo. Fixed with a dedicated shared 2D effect underlay.
3. P2: Android's legacy `.orb::before` conic-gradient glow remained behind the shared orb. Fixed by disabling that obsolete pseudo-element in the ambient Android theme.
4. P2: the contour was optically too heavy at Android density. Fixed by letting the underlay meet the shader radius exactly, using its antialiased edge for the one-pixel contour.
5. P2: the desktop main window still stacked a legacy `drop-shadow(0 22px 26px ...)` on the orb host, creating excess elevation and diffusion. Fixed by disabling the legacy host filter in the ambient theme. Two initial shared-effect reductions left only about one visible pixel beneath the orb; the final shared effect uses a 3.5 px offset with an 8 px blur at 9% opacity to reproduce the source's 3–4 px soft lower band without recreating the surrounding elevated halo.
6. P1: @Browser inspection after reload found both canvases still at their default 300 x 150 backing size and the effect canvas transparent because an active initial state deferred its first render exclusively to `requestAnimationFrame`. Fixed by rendering the first active frame synchronously before scheduling animation, making the border and shadow deterministic even when the host throttles the first animation frame.
7. P2: the first narrow-window responsive pass reduced the main orb from the selected 260 px container to a viewport-dependent 205 px maximum. Fixed by making both the main-window orb and its layout host an invariant 260 px, explicitly centering that host on the full-width voice stage, and preserving the intended spacing while the surrounding shell reflows. Floating and Android retain their intentional fixed 240 px and 148 px surface sizes.

## Findings

No actionable P0, P1, or P2 visual mismatch remains for the requested orb treatment or narrow desktop layout. The shader's animated content differs frame-to-frame from the static reference by design.

## Primary checks

- Android app built, installed, launched, and visually captured in the emulator.
- Desktop preview reloaded with the shared effect and shader canvases present.
- @Browser measured the main-window orb and host at exactly 260 x 260 px. Their centerline differed from the full-width voice stage by less than 0.00002 px, with no horizontal document overflow.
- @Browser measured the lower shadow above 3% alpha for 3.33 CSS px beneath the solid contour, matching the requested 3–4 px band.
- The real floating renderer measured a 240 x 240 px effect/shader pair, visible wrapper overflow, no host filter, and a 3 px lower shadow band at device pixel ratio 1.
- The installed Android debug build measured a 148 x 148 px effect/shader pair, no host filter, no legacy pseudo-element glow, and a 3.33 px lower shadow band at device pixel ratio 2.625.
- The host-provided in-app preview measured 595 px wide with `scrollWidth` 595 px, a fully contained composer, the intended two-row narrow header, and no console warnings or errors.
- @Browser reported three console entries and no warnings or errors.
- Shared orb state and presentation tests passed.
- Canonical icon metadata, Android density coverage, desktop runtime/tray wiring, and Linux/Flatpak staging tests passed.
- Full repository check, desktop build, and native Android build passed.

## Follow-up polish

None required for this component treatment.

final result: passed
