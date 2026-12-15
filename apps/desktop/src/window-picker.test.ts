import { expect, test } from "bun:test";
import type { MacEligibleWindow, MacWindowListResult } from "./mac-snapshot.ts";
import { windowKey, windowPicker, type WindowPickerView } from "./window-picker.ts";

const sampleWindows: MacEligibleWindow[] = [
  {
    pid: 101,
    id: 5001,
    bundleId: "com.apple.TextEdit",
    ownerName: "<script>TextEdit</script>",
    title: "<img src=x onerror=alert(1)> Notes",
  },
  {
    pid: 202,
    id: 6002,
    bundleId: "dev.zed.Zed",
    ownerName: "Zed",
    title: "index.ts",
  },
];

function setup(listImpl?: () => Promise<MacWindowListResult>) {
  let scope: string | undefined = "session:1:epoch:1:/look";
  let shown = 0;
  let closed = 0;
  const views: WindowPickerView[] = [];
  const picker = windowPicker({
    listWindows: listImpl ?? (async () => ({ status: "ok", windows: sampleWindows })),
    scope: () => scope,
    render: (view) => views.push(view),
    show: () => {
      shown += 1;
    },
    close: () => {
      closed += 1;
    },
  });
  return {
    picker,
    views,
    counts: () => ({ shown, closed }),
    setScope: (next?: string) => {
      scope = next;
    },
  };
}

test("requires explicit fresh selection with no automatic first choice and strips title on one-use confirm", async () => {
  const { picker, views, counts } = setup();
  const pending = picker.open();
  await Promise.resolve();
  await Promise.resolve();

  expect(counts()).toEqual({ shown: 1, closed: 0 });
  const loaded = views.at(-1);
  expect(loaded).toEqual({
    windows: sampleWindows,
    selectedKey: undefined,
    canConfirm: false,
  });

  // Cannot confirm before selecting a window, and cannot select an unknown key.
  expect(picker.confirm()).toBeUndefined();
  picker.select("999:999");
  expect(picker.confirm()).toBeUndefined();
  expect(picker.isOpen()).toBe(true);

  const firstKey = windowKey(sampleWindows[0]!);
  picker.select(firstKey);
  expect(views.at(-1)).toEqual({
    windows: sampleWindows,
    selectedKey: firstKey,
    canConfirm: true,
  });

  const confirmed = picker.confirm();
  expect(confirmed).toEqual({
    pid: 101,
    windowId: 5001,
    bundleId: "com.apple.TextEdit",
  });
  expect("title" in confirmed!).toBe(false);
  expect(await pending).toEqual(confirmed);
  expect(counts()).toEqual({ shown: 1, closed: 1 });

  // Second confirm is rejected (one-use).
  expect(picker.confirm()).toBeUndefined();
  expect(picker.isOpen()).toBe(false);
});

test("refresh clears prior selection and requires a fresh choice", async () => {
  const { picker, views } = setup();
  const pending = picker.open();
  await Promise.resolve();
  await Promise.resolve();

  picker.select(windowKey(sampleWindows[0]!));
  expect(views.at(-1)).toMatchObject({ canConfirm: true });

  await picker.refresh();
  expect(views.at(-1)).toEqual({
    windows: sampleWindows,
    selectedKey: undefined,
    canConfirm: false,
  });
  expect(picker.confirm()).toBeUndefined();

  picker.select(windowKey(sampleWindows[1]!));
  expect(picker.confirm()).toEqual({
    pid: 202,
    windowId: 6002,
    bundleId: "dev.zed.Zed",
  });
  expect(await pending).toEqual({
    pid: 202,
    windowId: 6002,
    bundleId: "dev.zed.Zed",
  });
});

test("cancel, Escape, reconnect, session change, and composer edits fail closed during or after listing", async () => {
  for (const timing of ["during", "after"] as const) {
    for (const trigger of ["cancel", "reconnect", "edit"] as const) {
      const deferred = Promise.withResolvers<MacWindowListResult>();
      const { picker, setScope, counts } = setup(() => deferred.promise);
      const pending = picker.open();
      if (timing === "after") {
        deferred.resolve({ status: "ok", windows: sampleWindows });
        await Promise.resolve();
        await Promise.resolve();
        picker.select(windowKey(sampleWindows[0]!));
      }

      if (trigger === "cancel") picker.cancel();
      else if (trigger === "reconnect") {
        setScope("session:1:epoch:2:/look");
        expect(picker.current()).toBe(false);
      } else {
        setScope(undefined);
        expect(picker.current()).toBe(false);
      }

      if (timing === "during") {
        deferred.resolve({ status: "ok", windows: sampleWindows });
        await Promise.resolve();
        await Promise.resolve();
      }

      expect(picker.confirm()).toBeUndefined();
      expect(await pending).toBeUndefined();
      expect(picker.isOpen()).toBe(false);
      expect(counts().closed).toBe(1);
    }
  }
});

test("empty or unavailable window lists fail closed with confirm disabled", async () => {
  for (const result of [
    { status: "ok", windows: [] } as MacWindowListResult,
    {
      status: "unavailable",
      reason: "helper_missing",
      message: "Helper unavailable",
    } as MacWindowListResult,
  ]) {
    const { picker, views } = setup(async () => result);
    const pending = picker.open();
    await Promise.resolve();
    await Promise.resolve();

    expect(views.at(-1)).toMatchObject({ canConfirm: false });
    expect("status" in views.at(-1)!).toBe(true);
    expect(picker.confirm()).toBeUndefined();
    picker.cancel();
    expect(await pending).toBeUndefined();
  }
});

test("late list responses after cancel and reopen cannot overwrite the active picker", async () => {
  const first = Promise.withResolvers<MacWindowListResult>();
  const second = Promise.withResolvers<MacWindowListResult>();
  let call = 0;
  const { picker, views } = setup(() => (++call === 1 ? first.promise : second.promise));

  const firstPending = picker.open();
  picker.cancel();
  expect(await firstPending).toBeUndefined();

  const secondPending = picker.open();
  first.resolve({ status: "ok", windows: [sampleWindows[0]!] });
  await Promise.resolve();
  await Promise.resolve();
  // First stale response was dropped; still busy waiting for second.
  expect(views.at(-1)).toMatchObject({ canConfirm: false, busy: true });

  second.resolve({ status: "ok", windows: [sampleWindows[1]!] });
  await Promise.resolve();
  await Promise.resolve();
  expect(views.at(-1)).toEqual({
    windows: [sampleWindows[1]!],
    selectedKey: undefined,
    canConfirm: false,
  });
  picker.cancel();
  expect(await secondPending).toBeUndefined();
});

test("desktop /look UI and restricted local IPC enforce accessibility, untrusted text, disclosure, and local-only boundaries", async () => {
  const html = await Bun.file(new URL("../renderer.html", import.meta.url)).text();
  const appSource = await Bun.file(new URL("./desktop-app.ts", import.meta.url)).text();
  const mainSource = await Bun.file(new URL("./main-runtime.ts", import.meta.url)).text();
  const preloadSource = await Bun.file(new URL("./preload.ts", import.meta.url)).text();
  const css = await Bun.file(new URL("./ambient-app.css", import.meta.url)).text();

  // Accessible dialog markup with explicit Fireworks one-image disclosure and disabled confirm.
  expect(html).toContain('id="look-dialog"');
  expect(html).toContain('aria-describedby="look-disclosure"');
  expect(html).toContain('id="look-list"');
  expect(html).toContain('role="listbox"');
  expect(html).toMatch(/id="look-disclosure"[\s\S]*one image[\s\S]*Fireworks[\s\S]*description/i);
  expect(html).toMatch(/id="look-cancel"[^>]*autofocus/);
  expect(html).toMatch(/id="look-confirm"[\s\S]*disabled/);

  // Untrusted text rendering via textContent, never innerHTML, and fail-closed hooks.
  const lookSection = appSource.slice(
    appSource.indexOf("const lookPicker = windowPicker("),
    appSource.indexOf("async function submitComposer("),
  );
  expect(lookSection).toContain("app.textContent = win.ownerName");
  expect(lookSection).toContain("title.textContent = win.title");
  expect(lookSection).toContain("bundle.textContent = win.bundleId");
  expect(lookSection).not.toContain("innerHTML");
  expect(lookSection).toContain('lookDialog.addEventListener("cancel"');
  expect(appSource).toContain("if (lookDialog.open) lookPicker.cancel();");
  expect(appSource).toContain("lookPicker.current();");

  // Restricted local IPC: only inside ownsDaemon, on main desktop BrowserWindow, gated by fromDesktopPage.
  const ownsDaemonIdx = mainSource.indexOf("if (ownsDaemon) {");
  const eligibleIpcIdx = mainSource.indexOf(
    'window.webContents.ipc.handle("desktop-eligible-windows"',
  );
  expect(ownsDaemonIdx).toBeGreaterThan(-1);
  expect(eligibleIpcIdx).toBeGreaterThan(ownsDaemonIdx);
  expect(mainSource.slice(eligibleIpcIdx, eligibleIpcIdx + 320)).toContain(
    "if (!fromDesktopPage(event))",
  );
  expect(preloadSource).toContain(
    'localCommands\n        ? ipcRenderer.invoke("desktop-eligible-windows")',
  );

  // Theme-aware styling with visible keyboard focus indicator.
  expect(css).toContain(".look-window-option");
  expect(css).toContain("var(--t3-grouped-card)");
  expect(css).toContain("var(--t3-thread-selected)");
  expect(css).toContain("outline: 3px solid var(--t3-focus)");
});
