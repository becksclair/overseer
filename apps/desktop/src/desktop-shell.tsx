import "@overseer/ui/styles.css";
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

function DesktopShell() {
  return (
    <nav className="app-chrome" aria-label="Application navigation">
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button variant="outline" size="sm" aria-label="Open navigation menu">
            <Menu aria-hidden="true" />
            Browse
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end">
          <DropdownMenuLabel>Overseer</DropdownMenuLabel>
          <DropdownMenuSeparator />
          <DropdownMenuItem onSelect={() => setPanel("sessions")}>
            <History aria-hidden="true" /> Sessions
          </DropdownMenuItem>
          <DropdownMenuItem onSelect={() => setPanel("settings")}>
            <Settings aria-hidden="true" /> Voice settings
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
      <Button
        variant="ghost"
        size="icon"
        aria-label="Open session history"
        onClick={() => setPanel("sessions")}
      >
        <History aria-hidden="true" />
      </Button>
      <Button
        variant="ghost"
        size="icon"
        aria-label="Open voice settings"
        onClick={() => setPanel("settings")}
      >
        <Settings aria-hidden="true" />
      </Button>
    </nav>
  );
}

const root = document.querySelector("#app-chrome-root");
if (!root) throw new Error("Desktop app chrome root is missing");
createRoot(root).render(<DesktopShell />);

document.addEventListener("click", (event) => {
  const target = event.target;
  if (target instanceof HTMLElement && target.closest("[data-close-panel]")) setPanel();
});
