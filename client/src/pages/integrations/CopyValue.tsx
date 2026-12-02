import { Check, Copy } from "lucide-react";
import { useCopyToClipboard } from "../swap-guide/hooks";

export function CopyValue({
  value,
  label,
  primary = false,
}: {
  value: string;
  label: string;
  primary?: boolean;
}) {
  const { state, copy } = useCopyToClipboard();
  const Icon = state === "copied" ? Check : Copy;
  return (
    <button
      type="button"
      className={`si-button${primary ? " si-primary" : ""}`}
      onClick={() => copy(value)}
      aria-live="polite"
    >
      <Icon size={16} aria-hidden="true" />
      {state === "copied"
        ? "Copied"
        : state === "failed"
          ? "Copy unavailable"
          : label}
    </button>
  );
}
