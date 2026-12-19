import type { PhoneInboxApi, PhoneInboxController } from "@overseer/ui";
import type { AndroidPhoneInboxClient } from "./phone-inbox-client.ts";

export type AndroidPhoneInboxHostOptions = {
  root: HTMLElement;
  client: AndroidPhoneInboxClient;
  mount: (root: HTMLElement, api: PhoneInboxApi) => PhoneInboxController;
  /** Resolves true only for the enrolled owner companion device with an active owner session. */
  checkEligibility: () => boolean | Promise<boolean>;
};

export type AndroidPhoneInboxHost = {
  /** Re-check eligibility, then mount/refresh or tear down and clear cached content. */
  sync(): Promise<void>;
  /** Drawer opening refreshes; closing collapses the private panel without auto-opening it. */
  onDrawerOpenChange(open: boolean): Promise<void>;
  /** Reject pending requests, dispose React state, hide, and clear cached private content. */
  deactivate(reason?: string): void;
  isMounted(): boolean;
};

const DEFAULT_DEACTIVATE_REASON = "Phone inbox is unavailable.";

/**
 * Owns the Android Phone inbox mount lifecycle. The UI stays hidden until the daemon authorizes
 * a snapshot request, and is torn down with all cached DOM content whenever the control socket
 * disconnects or authorization is lost.
 */
export function createAndroidPhoneInboxHost(
  options: AndroidPhoneInboxHostOptions,
): AndroidPhoneInboxHost {
  let controller: PhoneInboxController | null = null;
  let generation = 0;
  let mountToken = 0;

  options.root.hidden = true;

  const api: PhoneInboxApi = {
    async getSnapshot() {
      const token = mountToken;
      const snapshot = await options.client.getSnapshot();
      if (controller !== null && token === mountToken) options.root.hidden = false;
      return snapshot;
    },
    reply: (request) => options.client.reply(request),
    review: (itemId) => options.client.review(itemId),
    remove: (itemId) => options.client.remove(itemId),
  };

  const deactivate = (reason = DEFAULT_DEACTIVATE_REASON): void => {
    generation += 1;
    try {
      options.client.rejectPending(reason);
    } catch {
      // Still dispose and clear any locally cached content.
    }
    mountToken += 1;
    const existing = controller;
    controller = null;
    if (existing) {
      try {
        existing.dispose();
      } catch {
        // Clearing the root below still removes cached private content.
      }
    }
    options.root.hidden = true;
    options.root.replaceChildren();
  };

  const sync = async (): Promise<void> => {
    const ticket = ++generation;
    let eligible = false;
    try {
      eligible = Boolean(await options.checkEligibility());
    } catch {
      eligible = false;
    }
    if (ticket !== generation) return;
    if (!eligible) {
      deactivate(DEFAULT_DEACTIVATE_REASON);
      return;
    }
    if (controller) {
      try {
        await controller.refresh();
      } catch {
        // The mounted UI owns its retry state for transient refresh failures.
      }
      return;
    }
    options.root.hidden = true;
    mountToken += 1;
    try {
      controller = options.mount(options.root, api);
    } catch {
      deactivate(DEFAULT_DEACTIVATE_REASON);
    }
  };

  return {
    sync,
    onDrawerOpenChange(open) {
      if (open) return sync();
      controller?.close();
      return Promise.resolve();
    },
    deactivate,
    isMounted() {
      return controller !== null;
    },
  };
}
