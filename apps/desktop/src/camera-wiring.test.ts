import { describe, expect, test } from "bun:test";

const read = (path: string) => Bun.file(new URL(path, import.meta.url)).text();
const cameraFiles = [
  "camera-access.ts",
  "camera-control.ts",
  "camera-frame.ts",
  "camera-host.ts",
  "camera-follow.ts",
  "camera-identity-runtime.ts",
  "owner-embedder.ts",
  "owner-detector.ts",
  "owner-detection-worker.ts",
  "face-finder.ts",
  "head-follower.ts",
  "head-place.ts",
  "head-following-worker.ts",
  "owner-inference.ts",
  "owner-face-worker.ts",
  "owner-track-source.ts",
  "owner-overlay.ts",
  "camera-ui.ts",
  "face-detection.ts",
  "owner-enrollment.ts",
];

describe("camera privacy", () => {
  test("frames are never logged, turned into data URLs or stored", async () => {
    for (const file of cameraFiles) {
      const source = await read(file);
      for (const forbidden of [
        "console.",
        "toDataURL",
        "FileReader",
        "localStorage",
        "sessionStorage",
        "indexedDB",
        "writeFile",
        "URL.createObjectURL",
      ])
        expect(source, `${file} must not use ${forbidden}`).not.toContain(forbidden);
    }
  });

  test("the camera does not remember being on", async () => {
    const ui = await read("camera-ui.ts");
    const control = await read("camera-control.ts");
    expect(ui).not.toMatch(/localStorage|sessionStorage/);
    expect(control).toContain('let phase: CameraView["state"] = "off"');
  });

  test("only a scripted run may supply its own camera, and it never falls back to the device", async () => {
    const ui = await read("camera-ui.ts");
    const main = await read("main-runtime.ts");
    expect(ui).toContain("if (synthetic) {");
    expect(ui).toContain("overseerSyntheticCamera");
    // The stand-in is read only inside the branch the main process's `synthetic` flag opens.
    const supplied = ui.indexOf("(window as SyntheticCameraWindow).overseerSyntheticCamera");
    expect(supplied).toBeGreaterThan(ui.indexOf("if (synthetic) {"));
    expect(supplied).toBeLessThan(ui.indexOf("getUserMedia"));
    expect(ui.match(/\.overseerSyntheticCamera/g)).toHaveLength(1);
    expect(main).toContain('synthetic: process.argv.includes("--synthetic-mic")');
  });
});

describe("camera main process", () => {
  test("every camera request must come from the desktop page", async () => {
    const main = await read("main-runtime.ts");
    for (const channel of [
      "camera-available",
      "camera-access",
      "camera-begin",
      "camera-frame",
      "camera-shared-view",
      "camera-identity-hint",
      "camera-identity-models",
      "camera-owner-profile-get",
      "camera-owner-profile-save",
      "camera-owner-profile-clear",
      "camera-owner-profile-share",
      "camera-owner-profile-shared",
      "camera-owner-profile-unshare",
      "camera-end",
      "camera-follow-sighting",
      "camera-follow-set",
      "camera-follow-enabled",
      "settings-camera-get",
      "settings-camera-put",
    ]) {
      const at = main.indexOf(`ipc.handle("${channel}"`);
      expect(at, channel).toBeGreaterThan(-1);
      expect(main.slice(at, at + 400), channel).toContain("fromDesktopPage(event)");
    }
  });

  test("the daemon's camera is ended when the window reloads, the Mac sleeps or locks", async () => {
    const main = await read("main-runtime.ts");
    expect(main).toContain('webContents.on("did-start-navigation"');
    expect(main).toContain('powerMonitor.on("suspend"');
    expect(main).toContain('powerMonitor.on("lock-screen"');
    expect(main).toContain('void cameraByWindow.get(webContentsId)?.stop("connection-changed")');
  });

  test("media requests carry their device types to the permission gate", async () => {
    const main = await read("main-runtime.ts");
    expect(main).toContain("details.mediaTypes");
  });
});

describe("camera packaging and page", () => {
  test("the packaged app says why it wants the camera", async () => {
    const build = await Bun.file(
      new URL("../../../scripts/build-mac-app.ts", import.meta.url),
    ).text();
    expect(build).toContain('["NSCameraUsageDescription", CAMERA_USAGE]');
    // The build signs without the hardened runtime or entitlements, so none is needed.
    expect(build).not.toContain("--entitlements");
    expect(build).not.toContain("--options");
  });

  test("the camera button starts hidden and off, among the call controls", async () => {
    const html = await Bun.file(new URL("../renderer.html", import.meta.url)).text();
    const button = html.match(/<button[^>]*id="camera-toggle"[^>]*>/s)?.[0] ?? "";
    expect(button).toContain('aria-pressed="false"');
    expect(button).toContain('aria-label="Camera: Off"');
    expect(button).toMatch(/\bhidden\b/);
    expect(html.indexOf('id="camera-toggle"')).toBeGreaterThan(
      html.indexOf('id="mute-microphone"'),
    );
    expect(html.indexOf('id="camera-toggle"')).toBeLessThan(html.indexOf('id="start-session"'));
  });

  test("the camera styles follow the theme, the keyboard and reduced motion", async () => {
    const css = await read("ambient-app.css");
    expect(css).toContain(".camera-panel__stop:focus-visible");
    expect(css).toContain("var(--t3-live)");
    expect(css).toMatch(/@media \(prefers-reduced-motion: reduce\)[^}]*\{[^}]*camera-panel__dot/s);
    expect(css).toMatch(/@media \(forced-colors: active\)[^}]*\{[^}]*camera-panel/s);
    const theme = await Bun.file(
      new URL("../../../packages/ui/src/theme.css", import.meta.url),
    ).text();
    expect(theme).toContain("--t3-live: var(--halo-red);");
    expect(theme).toContain("--halo-red: light-dark(");
  });

  test("MediaPipe and ONNX identity WASM run strictly offline on isolated schemes and CSP", async () => {
    const html = await Bun.file(new URL("../renderer.html", import.meta.url)).text();
    const detector = await read("face-detection.ts");
    const ownerGate = await read("camera-affect-owner-gate.ts");
    const main = await read("main-runtime.ts");
    const csp = html.match(/content="(default-src[^"]*)"/)?.[1] ?? "";
    expect(csp).toContain(
      "script-src 'self' 'wasm-unsafe-eval' overseer-mediapipe://wasm/ overseer-onnx://wasm/;",
    );
    expect(csp).toContain("connect-src 'self' overseer-mediapipe://wasm/ overseer-onnx://wasm/;");
    expect(detector).not.toContain("cdn.jsdelivr.net");
    expect(detector).toContain('overseer-mediapipe://wasm"');
    expect(detector).toContain("outputFaceBlendshapes: false");
    expect(detector).toContain("outputFacialTransformationMatrixes: false");
    expect(ownerGate).toContain('overseer-onnx://wasm/"');
    // Keep chat asset scheme narrower (no CORS/FetchAPI widening).
    expect(main).toContain(
      '{ scheme: "overseer-asset", privileges: { standard: true, secure: true, stream: true } }',
    );
  });

  test("owner face enrollment sits below camera settings with accessible, theme-aware dialog markup and styles", async () => {
    const html = await Bun.file(new URL("../renderer.html", import.meta.url)).text();
    const css = await read("ambient-app.css");
    const enrollment = await read("owner-enrollment.ts");

    expect(html.indexOf('id="owner-face-section"')).toBeGreaterThan(
      html.indexOf('id="camera-settings-form"'),
    );
    expect(html).toContain('id="owner-face-enroll"');
    expect(html).toContain('id="owner-face-remove"');
    expect(html).toContain('id="owner-face-dialog"');
    expect(html).toContain('role="progressbar"');
    expect(html).toContain('id="owner-face-note"');
    expect(html).toContain('aria-live="polite"');

    // Synthetic camera injection stays gated behind main-process synthetic flag.
    expect(enrollment).toContain("if (synthetic) {");
    expect(enrollment).toContain("overseerSyntheticCamera");
    expect(enrollment.indexOf("overseerSyntheticCamera")).toBeLessThan(
      enrollment.indexOf("getUserMedia"),
    );

    // Theme tokens, focus ring, high-contrast/forced-colors, and reduced motion.
    expect(css).toContain(".owner-face-section");
    expect(css).toContain(".owner-face-section__actions .button:focus-visible");
    expect(css).toMatch(/@media \(forced-colors: active\)[\s\S]*\.owner-face-dialog__step/);
    expect(css).toMatch(
      /@media \(prefers-reduced-motion: reduce\)[\s\S]*\.owner-face-dialog__step/,
    );
  });
});
