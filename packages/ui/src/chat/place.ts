/** One item the reader can see, by its element and by the key it has when that is made anew. */
type Seen = { element: Element; key: string; top: number };

/**
 * Remembers what the reader sees, and puts it back there after something above it changed. Browsers
 * only do this in part: WebKit not at all, and none of them at the very top.
 */
export function createPlace(
  view: HTMLElement,
  items: () => { elements: ArrayLike<Element>; keys: readonly string[] },
) {
  let seen: Seen[] = [];
  /** How far down the content it is, so a scroll whose event is still to come does not count. */
  const topOf = (element: Element) =>
    element.getBoundingClientRect().top - view.getBoundingClientRect().top + view.scrollTop;

  function remember() {
    seen = [];
    const { elements, keys } = items();
    const { top, bottom } = view.getBoundingClientRect();
    let low = 0;
    let high = elements.length;
    while (low < high) {
      const middle = (low + high) >> 1;
      if (elements[middle]!.getBoundingClientRect().bottom > top) high = middle;
      else low = middle + 1;
    }
    for (let index = low; index < elements.length; index++) {
      const element = elements[index]!;
      if (seen.length && element.getBoundingClientRect().top >= bottom) break;
      seen.push({ element, key: keys[index]!, top: topOf(element) });
    }
  }
  return {
    remember,
    /** Returns by how much the view had to move. */
    restore(): number {
      if (!seen.length) {
        remember();
        return 0;
      }
      const { elements, keys } = items();
      let by = 0;
      for (const { element, key, top } of seen) {
        const now = element.isConnected ? element : elements[keys.indexOf(key)];
        if (!now) continue;
        by = topOf(now) - top;
        break;
      }
      // A smaller step would only blur the text.
      if (Math.abs(by) >= 1) view.scrollTop += by;
      else by = 0;
      remember();
      return by;
    },
    forget() {
      seen = [];
    },
    /** What is at the top of the view. */
    first: () => seen[0]?.key,
  };
}
