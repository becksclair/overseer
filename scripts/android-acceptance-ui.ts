// Evaluated in the WebView. The model picker only shows while the app is connected.
export const onlineTextThreadReady = `(
  document.querySelector("#connection:not([hidden])")?.textContent === "Online" &&
  document.querySelector("#voice-toggle:enabled")?.textContent.trim() === "Start voice" &&
  document.querySelector("#operator-picker-root:not([hidden]) button") &&
  document.querySelector('.thread-feed[aria-hidden="false"]') &&
  !!document.querySelector("#task-form textarea:enabled")
)`;
/** Opens the history section of Settings, where a part of the conversation is Reset or deleted. */
export const openHistory = `document.querySelector("[data-open-history]").click()`;
/** The button that asks before it changes the session, or "all" of them. */
export const historyAction = (action: "reset" | "delete", sessionId: string) =>
  `document.querySelector('[data-opens="${action}-${sessionId}"]')`;
