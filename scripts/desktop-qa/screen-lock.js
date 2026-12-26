// The lock screen of a macOS guest, for `osascript -l JavaScript`: "lock", "unlock", "move" or
// "status". The password is that of the disposable guest.
/* global $, ObjC, delay */
ObjC.import("AppKit");
ObjC.import("CoreGraphics");
// JavaScript for Automation calls a method without arguments by its name alone.
// oxlint-disable-next-line no-unused-expressions
$.NSBundle.bundleWithPath("/System/Library/PrivateFrameworks/login.framework").load;
ObjC.bindFunction("SACLockScreenImmediate", ["int", []]);
ObjC.bindFunction("CGSessionCopyCurrentDictionary", ["id", []]);

const isLocked = () =>
  Boolean(ObjC.deepUnwrap($.CGSessionCopyCurrentDictionary()).CGSSessionScreenIsLocked);
function post(event) {
  $.CGEventPost($.kCGHIDEventTap, event);
  delay(0.05);
}
const mouse = (type, x, y) => post($.CGEventCreateMouseEvent($(), type, { x, y }, 0));
function click(x, y) {
  for (const type of [$.kCGEventMouseMoved, $.kCGEventLeftMouseDown, $.kCGEventLeftMouseUp])
    mouse(type, x, y);
}
/** The key codes of "admin". */
const PASSWORD = [0, 2, 46, 34, 45];

// osascript calls this.
// oxlint-disable-next-line no-unused-vars
function run([action]) {
  const { width, height } = $.NSScreen.mainScreen.frame.size;
  if (action === "lock") $.SACLockScreenImmediate();
  if (action === "move") for (const x of [200, 220]) mouse($.kCGEventMouseMoved, x, 200);
  if (action === "unlock") {
    click(width / 2 - 20, height * 0.8785);
    delay(0.5);
    for (const key of PASSWORD)
      for (const isDown of [true, false]) post($.CGEventCreateKeyboardEvent($(), key, isDown));
    click(width / 2 + 67, height * 0.9035);
  }
  // It takes a moment. The other actions change nothing.
  const isDone = () => (action === "lock") === isLocked();
  for (let tries = 0; action.endsWith("lock") && !isDone() && tries < 100; tries++) delay(0.1);
  return String(isLocked());
}
