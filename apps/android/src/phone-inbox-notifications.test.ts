import { expect, test } from "bun:test";

const source = (path: string) => Bun.file(new URL(path, import.meta.url)).text();

test("Android notification bridge syncs authorized snapshots and clears only when access ends", async () => {
  const plugin = await source(
    "../android/app/src/main/java/com/heliasar/overseer/SecureCredentialPlugin.java",
  );
  const main = await source("./main.ts");

  const syncMethod = plugin.match(
    /public void syncPhoneInboxNotifications\(PluginCall call\) \{([\s\S]*?)\n    \}/,
  )?.[1];
  expect(syncMethod).toBeDefined();
  expect(syncMethod).toContain("new JSONObject(snapshot.toString())");
  expect(syncMethod).toContain("PhoneInboxNotifications.sync(getContext(), value, read)");
  expect(syncMethod).not.toContain("SharedPreferences");
  expect(syncMethod).not.toContain("File");

  const clearMethod = plugin.match(
    /public void clearPhoneInboxNotifications\(PluginCall call\) \{([\s\S]*?)\n    \}/,
  )?.[1];
  expect(clearMethod).toBeDefined();
  expect(clearMethod).toContain("activity.clearPendingPhoneInboxAction()");
  expect(clearMethod).toContain("PhoneInboxNotifications.clear(getContext())");

  expect(plugin).toContain('plugin.notifyListeners("phoneInboxAction", new JSObject())');
  const forget = plugin.match(/private void forgetEnrollment\([\s\S]*?\n    \}/)?.[0];
  expect(forget).toContain("WearPhoneService.clearEnrollment");
  expect(forget).toContain("PhoneInboxNotifications.clear(getContext())");
  expect(forget).toContain("HandoffWorker.clearDirections(getContext())");

  expect(main).toContain("Native.syncPhoneInboxNotifications({ snapshot, read })");
  expect(main).toContain("await Native.clearPhoneInboxNotifications()");
  expect(main).toContain("await Native.consumePhoneInboxAction()");
  expect(main).toContain("phoneInboxHost?.openNotificationTarget(target)");
  expect(main).toContain("onRefreshed: () => void phoneInboxOpener.refreshed()");
  expect(main).toContain('addListener("phoneInboxAction"');
  const clearing = [...main.matchAll(/deactivatePhoneInbox\("([^"]+)", \{ clearNotifications/gu)];
  expect(clearing.map(([, reason]) => reason)).toEqual([
    "Phone inbox authorization lost.",
    "This device was removed.",
    "Phone inbox unavailable.",
  ]);
  // Closing the app must not take a waiting result off the lock screen.
  const destroyed = plugin.match(/void handleOnDestroy\(\) \{([\s\S]*?)\n    \}/)?.[1];
  expect(destroyed).toBeDefined();
  expect(destroyed).not.toContain("PhoneInboxNotifications");
});

test("ACTION_PHONE_INBOX is consumed once from a resumed activity without direct actions", async () => {
  const activity = await source(
    "../android/app/src/main/java/com/heliasar/overseer/MainActivity.java",
  );
  const plugin = await source(
    "../android/app/src/main/java/com/heliasar/overseer/SecureCredentialPlugin.java",
  );

  const branchStart = activity.indexOf("if (phoneInboxAction) {");
  const branchEnd = activity.indexOf("\n        }", branchStart);
  expect(branchStart).toBeGreaterThan(-1);
  expect(branchEnd).toBeGreaterThan(branchStart);
  const branch = activity.slice(branchStart, branchEnd);
  expect(branch).toContain("super.onNewIntent(launcher)");
  expect(branch).toContain("setIntent(launcher)");
  expect(branch).toContain("pendingPhoneInboxAction = intent");
  expect(branch).toContain("SecureCredentialPlugin.phoneInboxActionPending()");
  expect(branch).not.toContain("ACTION_DIAL");
  expect(branch).not.toContain("startActivity");

  const consume = activity.match(/JSObject consumePhoneInboxAction\(\) \{([\s\S]*?)\n    \}/)?.[1];
  expect(consume).toBeDefined();
  expect(consume).toContain("phoneActions.resumed");
  expect(consume).toContain("Lifecycle.State.RESUMED");
  expect(consume).toContain("pendingPhoneInboxAction = null");
  expect(consume).toContain("PhoneInboxNotifications.consume(this, intent)");
  expect(consume).not.toContain("startActivity");
  expect(consume).not.toContain("PhoneActions");
  expect(consume).not.toContain("ACTION_DIAL");
  expect(consume).not.toContain("reply");

  const consumeMethod = plugin.match(
    /public void consumePhoneInboxAction\(PluginCall call\) \{([\s\S]*?)\n    \}/,
  )?.[1];
  expect(consumeMethod).toBeDefined();
  expect(consumeMethod).toContain("activity.consumePhoneInboxAction()");
  expect(consumeMethod).not.toContain("PhoneInboxNotifications.consume");
});

test("a tapped notification of a cold app waits for the connection that the app makes", async () => {
  const main = await source("./main.ts");
  const open = main.match(/async function openPhoneInboxAction\(\)[^{]*\{([\s\S]*?)\n\}/)?.[1];
  expect(open).toContain("if (!thread.ready) await phoneInboxOpener.take();");
  expect(open).not.toContain("legConnection");
  expect(main).toMatch(
    /discardCapture: discardScreen,\n  \}\);\n  await openPhoneInboxAction\(\);/u,
  );
});
