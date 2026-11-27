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

export function showDesktopWindow(window: DesktopWindow): void {
  if (window.isDestroyed()) return;
  if (window.isMinimized()) window.restore();
  window.show();
  window.focus();
}

export function installCloseToTray(
  application: ApplicationLifecycle,
  window: DesktopWindow,
): () => void {
  let quitting = false;
  const allowClose = () => {
    quitting = true;
  };
  application.on("before-quit", allowClose);
  window.on("close", (event) => {
    if (quitting) return;
    event.preventDefault();
    window.hide();
  });
  return allowClose;
}
