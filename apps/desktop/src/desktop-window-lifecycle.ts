interface CloseEvent {
  preventDefault(): void;
}

interface DesktopWindow {
  focus(): void;
  hide(): void;
  isDestroyed(): boolean;
  isMinimized(): boolean;
  on(event: "close", listener: (event: CloseEvent) => void): void;
  restore(): void;
  show(): void;
}

interface ApplicationLifecycle {
  on(event: "before-quit", listener: () => void): void;
}

interface WindowWithContents {
  webContents: { once(event: "destroyed", listener: () => void): void };
}

type FocusEventName = "focus" | "show" | "blur" | "hide" | "minimize" | "restore";

interface FocusWindow extends WindowWithContents {
  isFocused(): boolean;
  on(event: FocusEventName, listener: () => void): void;
  off(event: FocusEventName, listener: () => void): void;
}

export function installBubbleFocusSync(
  desktop: FocusWindow,
  bubble: WindowWithContents,
  update: (focused: boolean) => void,
): void {
  let blurTimer: ReturnType<typeof setTimeout> | undefined;
  const syncFocus = (focused: boolean) => {
    clearTimeout(blurTimer);
    blurTimer = undefined;
    update(focused);
  };
  const scheduleBlur = () => {
    clearTimeout(blurTimer);
    blurTimer = setTimeout(() => {
      blurTimer = undefined;
      if (!desktop.isFocused()) update(false);
    }, 150);
  };
  const onFocus = () => syncFocus(true);
  const onShow = () => syncFocus(desktop.isFocused());
  desktop.on("focus", onFocus);
  desktop.on("show", onShow);
  desktop.on("restore", onShow);
  desktop.on("blur", scheduleBlur);
  desktop.on("hide", scheduleBlur);
  desktop.on("minimize", scheduleBlur);

  // Quit can destroy either window while a hide is waiting for focus to settle.
  const stop = () => {
    clearTimeout(blurTimer);
    desktop.off("focus", onFocus);
    desktop.off("show", onShow);
    desktop.off("restore", onShow);
    desktop.off("blur", scheduleBlur);
    desktop.off("hide", scheduleBlur);
    desktop.off("minimize", scheduleBlur);
  };
  desktop.webContents.once("destroyed", stop);
  bubble.webContents.once("destroyed", stop);
}

export function showDesktopWindow(window: DesktopWindow): void {
  if (window.isDestroyed()) return;
  if (window.isMinimized()) window.restore();
  window.show();
  window.focus();
}

export function installCloseToTray(
  application: ApplicationLifecycle,
  window: DesktopWindow,
  onCloseToTray: () => void,
): () => void {
  let quitting = false;
  const allowClose = () => {
    quitting = true;
  };
  application.on("before-quit", allowClose);
  window.on("close", (event) => {
    if (quitting) return;
    event.preventDefault();
    onCloseToTray();
    window.hide();
  });
  return allowClose;
}
