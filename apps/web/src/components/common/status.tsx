import { Badge, type BadgeVariant } from "@astryxdesign/core/Badge";
import { Button } from "@astryxdesign/core/Button";
import { EmptyState } from "@astryxdesign/core/EmptyState";
import { HStack } from "@astryxdesign/core/Stack";
import { StatusDot, type StatusDotVariant } from "@astryxdesign/core/StatusDot";
import { Text } from "@astryxdesign/core/Text";
import type { SseStatus } from "@/lib/sse";

const STATUS: Record<string, [label: string, variant: BadgeVariant]> = {
  PLACED: ["Placed", "neutral"],
  ACCEPTED: ["Preparing", "blue"],
  READY: ["Ready", "yellow"],
  PICKED_UP: ["Picked up", "purple"],
  DELIVERED: ["Delivered", "green"],
  CANCELLED: ["Cancelled", "neutral"],
  PAID: ["Paid", "green"],
  PENDING: ["Payment pending", "yellow"],
  FAILED: ["Payment failed", "red"],
  REFUNDED: ["Refunded", "neutral"],
};

export const statusLabel = (status: string) => STATUS[status]?.[0] ?? status.replace(/_/g, " ").toLowerCase();

export function StatusBadge({ status }: { status: string }) {
  return <Badge className="shrink-0" label={statusLabel(status)} variant={STATUS[status]?.[1] ?? "neutral"} />;
}

const LIVE: Record<SseStatus, [string, StatusDotVariant]> = {
  idle: ["Idle", "neutral"],
  connecting: ["Connecting", "warning"],
  open: ["Live", "success"],
  reconnecting: ["Reconnecting", "warning"],
  closed: ["Closed", "neutral"],
  error: ["Disconnected", "error"],
};

export function LiveStatus({ status }: { status: SseStatus }) {
  const [label, variant] = LIVE[status];
  return (
    <HStack gap={1.5} vAlign="center" role="status" aria-live="polite">
      <StatusDot variant={variant} label={label} isPulsing={status === "open"} aria-hidden />
      <Text type="supporting">{label}</Text>
    </HStack>
  );
}

export function ErrorState({ error, onRetry }: { error: unknown; onRetry?: () => void }) {
  return (
    <EmptyState
      role="alert"
      title="This didn't load"
      description={(error as Error)?.message ?? "Unknown error"}
      actions={onRetry && <Button label="Try again" onClick={onRetry} />}
    />
  );
}
