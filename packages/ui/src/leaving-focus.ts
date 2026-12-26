/**
 * Whether nothing has the focus once `area` is gone. WebKit takes the focus away when a button is
 * tapped, so by then it can already be nowhere.
 */
export function leavesNoFocus(area: Element) {
  const focused = document.activeElement;
  return !focused || focused === document.body || area.contains(focused);
}
