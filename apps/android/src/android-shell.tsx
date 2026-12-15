import "@overseer/ui/styles.css";
import { GlassControls } from "@overseer/ui/glass-controls";
import {
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  History,
  Menu,
  Settings,
} from "@overseer/ui";
import { createRoot } from "react-dom/client";

type Panel = "sessions" | "settings";

function setPanel(panel?: Panel) {
  if (panel) document.documentElement.dataset.panel = panel;
  else delete document.documentElement.dataset.panel;
}

function AndroidShell() {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button variant="ghost" size="icon" aria-label="Open Overseer menu">
          <Menu aria-hidden="true" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent className="glass-menu" align="end">
        <DropdownMenuLabel>Overseer</DropdownMenuLabel>
        <DropdownMenuSeparator />
        <DropdownMenuItem onSelect={() => setPanel("sessions")}>
          <History aria-hidden="true" /> Sessions
        </DropdownMenuItem>
        <DropdownMenuItem onSelect={() => setPanel("settings")}>
          <Settings aria-hidden="true" /> Settings
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

const root = document.querySelector("#app-chrome-root");
if (!root) throw new Error("Android app chrome root is missing");
createRoot(root).render(
  <>
    <GlassControls />
    <AndroidShell />
  </>,
);

document.addEventListener("click", (event) => {
  const target = event.target;
  if (target instanceof HTMLElement && target.closest("[data-close-panel]")) setPanel();
});
