import { expect, test } from "bun:test";
import { snapDrawer } from "./chat-drawer";

const heights = { closed: 44, open: 608, maximized: 730 };

test("a deliberate upward pull advances, including all the way from closed", () => {
  expect(snapDrawer("closed", 30, heights)).toBe("open");
  expect(snapDrawer("open", 45, heights)).toBe("maximized");
  expect(snapDrawer("closed", 690, heights)).toBe("maximized");
});

test("a downward pull returns through either detent and small movements stay put", () => {
  expect(snapDrawer("maximized", -50, heights)).toBe("open");
  expect(snapDrawer("maximized", -670, heights)).toBe("closed");
  expect(snapDrawer("open", -10, heights)).toBe("open");
  expect(snapDrawer("open", -75, heights)).toBe("closed");
});
