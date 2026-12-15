import { GlassLayer } from "@overseer/liquid-glass";
import { createPortal } from "react-dom";

// Both shells own their labels and event listeners outside React. Only the
// decorative canvas belongs to the portal, behind the button's existing content.
export function GlassControls() {
  const hosts = document.querySelectorAll<HTMLButtonElement>("button[data-glass-host]");
  return Array.from(hosts, (host) => {
    const tinted = host.dataset.glassHost === "berry";
    return createPortal(
      <GlassLayer
        material={tinted ? "tinted" : "clear"}
        tint={0.24}
        except=".chat-drawer"
        optics={{ rimWidth: 0.65, bevel: 0.65, reflection: 0.8 }}
        pull={false}
      />,
      host,
      host.id,
    );
  });
}
