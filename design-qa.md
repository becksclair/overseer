# Voice bubble design QA

Source visual truth: `/home/bex/Pictures/Screenshots/Screenshot_20260729_080457.png`

Implementation screenshots:

- Native KDE capture: [`output/voice-bubble/corrected-bubble-kde-1.5x.png`](output/voice-bubble/corrected-bubble-kde-1.5x.png)
- Density-normalized capture: [`output/voice-bubble/corrected-bubble-light.png`](output/voice-bubble/corrected-bubble-light.png)
- Side-by-side evidence: [`output/voice-bubble/corrected-reference-vs-installed.png`](output/voice-bubble/corrected-reference-vs-installed.png)

Viewport and state: 451 x 374 CSS pixels, light KDE Wayland session, listening state, `List projects` presentation. The 451 x 374 source was compared with a native 677 x 561 implementation capture at KDE's 1.5x scale, normalized back to 451 x 374.

## Comparison history

### Iteration 1 — blocked

- P1 image fidelity: the implementation used an approximate two-dimensional noise shader. It produced an evenly turbulent cloud instead of Codex's coherent violet mass rising from the lower-right.
- P1 image quality: the approximation produced a thick white halo at the orb edge.
- P2 layout: the exact Codex shader rendered too small inside the canvas dimensions chosen for the approximation.

Fixes: replaced the approximation with the exact 9,578-byte GLSL fragment shader and matching vertex shader from the shipped Codex Desktop renderer; ported Codex's state and audio smoothing; replaced the wrapper shadow with Codex's native canvas drop-shadow; increased the transparent canvas from 213 to 240 CSS pixels while preserving the orb center.

### Iteration 2 — passed

The normalized side-by-side shows the intended smooth violet top field and white cloud rising from the lower-right with restrained turbulent motion. The thick white ring is gone. Rendered diameter, center, edge treatment, and shadow now align with the reference; frame-level cloud contours vary naturally because the orb is animated.

## Required fidelity surfaces

- Fonts and typography: the pill retains the matching system sans-serif size, weight, line height, and truncation. Hide and End are intentional functional additions.
- Spacing and layout: orb center, approximately 145-pixel rendered diameter, pill position, 451 x 374 viewport, radii, and vertical rhythm match the reference.
- Colors and tokens: violet-to-white balance and lavender shadow now come directly from Codex's shader and canvas filter rather than an approximation.
- Image quality and asset fidelity: WebGL remains crisp at KDE's 1.5x density with transparent antialiasing and no white halo. No raster substitute or CSS-drawn orb is used.
- Copy and content: `List projects` was used for the matched-state comparison.

Focused-region comparison was not separately required because the orb and pill occupy most of the 451 x 374 frame and are clearly readable at 1:1 in the full side-by-side evidence.

No actionable P0, P1, or P2 visual differences remain.

final result: passed
