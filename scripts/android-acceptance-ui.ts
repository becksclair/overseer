// Evaluated in the WebView. While a task runs, Stop replaces the normal composer action.
export const onlineTextThreadReady = `(
  document.querySelector("#connection:not([hidden])")?.textContent === "Online" &&
  document.querySelector("#voice-toggle:enabled")?.textContent.trim() === "Start voice" &&
  document.querySelector(".session-item[data-selected=true]") &&
  document.querySelector("#resume-last-thread[hidden]") &&
  document.querySelector('#chat-drawer-content[aria-hidden="false"]') &&
  !!document.querySelector("#task:enabled, #cancel:enabled:not([hidden])")
)`;
