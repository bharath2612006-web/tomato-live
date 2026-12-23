import { Icon } from "@astryxdesign/core/Icon";
import { Text } from "@astryxdesign/core/Text";
import { Check as Tick, Minus, X } from "lucide-react";

/** One checked rule and what was found. `ok` is null while it has not been tested. */
export function Check({ label, value, ok }: { label: string; value: string; ok: boolean | null }) {
  const look = ok === null ? "bg-muted text-secondary" : ok ? "bg-(--color-background-green) text-success" : "bg-accent text-(--color-on-accent)";
  return (
    <div className="flex items-start gap-3">
      <span className={`mt-px flex size-5 shrink-0 items-center justify-center rounded-sm ${look}`}>
        <Icon icon={ok === null ? Minus : ok ? Tick : X} size="xsm" color="inherit" />
        <span className="sr-only">{ok === null ? "Not tested:" : ok ? "Passed:" : "Failed:"}</span>
      </span>
      <Text className="min-w-0 flex-1">{label}</Text>
      <Text weight="semibold" hasTabularNumbers className="text-right">{value}</Text>
    </div>
  );
}
