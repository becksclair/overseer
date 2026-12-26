export type Panel = "settings" | "history" | "plugins" | "standing" | "workers" | "usage";

export function setPanel(panel?: Panel) {
  if (panel) document.documentElement.dataset.panel = panel;
  else delete document.documentElement.dataset.panel;
  document.dispatchEvent(new CustomEvent("overseer-panel-change", { detail: panel }));
}
