import { cn } from "@/lib/utils";
import type { SseStatus } from "@/lib/sse";

export const ORDER_STATUSES = ["PLACED", "ACCEPTED", "READY", "PICKED_UP", "DELIVERED"] as const;

const STATUS_STYLE: Record<string, string> = {
  PLACED: "bg-muted text-foreground",
  ACCEPTED: "bg-info-soft text-info",
  READY: "bg-warning-soft text-warning",
  PICKED_UP: "bg-brand-soft text-brand",
  DELIVERED: "bg-success-soft text-success",
  CANCELLED: "bg-muted text-muted-foreground line-through decoration-1",
  PAID: "bg-success-soft text-success",
  PENDING: "bg-warning-soft text-warning",
  FAILED: "bg-brand-soft text-destructive",
  REFUNDED: "bg-muted text-muted-foreground",
};

export const STATUS_LABEL: Record<string, string> = {
  PLACED: "Placed",
  ACCEPTED: "Accepted",
  READY: "Ready",
  PICKED_UP: "Picked up",
  DELIVERED: "Delivered",
  CANCELLED: "Cancelled",
};

export function StatusPill({ status, className, children }: { status: string; className?: string; children?: React.ReactNode }) {
  return (
    <span className={cn("inline-flex h-5 items-center rounded-md px-1.5 text-[11px] font-medium whitespace-nowrap", STATUS_STYLE[status] ?? "bg-muted", className)}>
      {children ?? STATUS_LABEL[status] ?? status.replace(/_/g, " ").toLowerCase()}
    </span>
  );
}

export function LiveDot({ status, label = true }: { status: SseStatus; label?: boolean }) {
  const map: Record<SseStatus, [string, string]> = {
    idle: ["bg-border", "Idle"],
    connecting: ["bg-warning", "Connecting"],
    open: ["bg-success", "Live"],
    reconnecting: ["bg-warning", "Reconnecting"],
    closed: ["bg-muted-foreground", "Closed"],
    error: ["bg-destructive", "Disconnected"],
  };
  const [c, t] = map[status];
  return (
    <span className="inline-flex h-8 items-center gap-1.5 rounded-lg px-1.5 text-xs font-medium text-muted-foreground" role="status" aria-live="polite">
      <span className="relative flex size-2">
        {status === "open" && <span className={cn("pulse-ring absolute inset-0 rounded-full", c)} />}
        <span className={cn("relative size-2 rounded-full", c)} />
      </span>
      {label && <span className="hidden sm:inline">{t}</span>}
    </span>
  );
}

export function EmptyState({ icon: Icon, title, children, className }: { icon?: React.ComponentType<{ className?: string }>; title: string; children?: React.ReactNode; className?: string }) {
  return (
    <div className={cn("flex flex-col items-center justify-center gap-2 px-6 py-10 text-center", className)}>
      {Icon && <Icon className="size-5 text-muted-foreground" />}
      <p className="text-sm font-medium">{title}</p>
      {children && <div className="max-w-sm text-sm text-muted-foreground">{children}</div>}
    </div>
  );
}

export function ErrorState({ error, onRetry }: { error: unknown; onRetry?: () => void }) {
  return (
    <div className="flex flex-col items-center gap-2 px-6 py-10 text-center" role="alert">
      <p className="text-sm font-medium text-destructive">Couldn&apos;t load this</p>
      <p className="max-w-sm text-sm text-muted-foreground">{(error as Error)?.message ?? "Unknown error"}</p>
      {onRetry && (
        <button onClick={onRetry} className="mt-1 rounded-md border px-2.5 py-1 text-sm hover:bg-muted">
          Retry
        </button>
      )}
    </div>
  );
}
