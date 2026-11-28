import { useEffect, useState } from "react";
import { Check, Copy } from "lucide-react";

export function CopyButton({ label, value }: { label: string; value: () => string }) {
  const [state, setState] = useState<"ready" | "copied" | "failed">("ready");
  useEffect(() => {
    if (state === "ready") return;
    const reset = setTimeout(() => setState("ready"), 1500);
    return () => clearTimeout(reset);
  }, [state]);
  const description = state === "ready" ? label : state === "copied" ? "Copied" : "Copy failed";
  return (
    <button
      type="button"
      className="chat-copy-button"
      data-state={state}
      aria-label={description}
      title={description}
      onClick={async () => {
        try {
          await navigator.clipboard.writeText(value());
          setState("copied");
        } catch {
          setState("failed");
        }
      }}
    >
      <span className="chat-copy-icon" aria-hidden="true">
        {state === "copied" ? <Check /> : <Copy />}
      </span>
      {state === "failed" && "Copy failed"}
    </button>
  );
}
