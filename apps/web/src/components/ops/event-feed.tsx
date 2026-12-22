"use client";

import { EmptyState } from "@astryxdesign/core/EmptyState";
import { List, ListItem } from "@astryxdesign/core/List";
import { StatusDot } from "@astryxdesign/core/StatusDot";
import { Text } from "@astryxdesign/core/Text";
import { describe, type FeedEvent } from "@/lib/events";
import { clock, shortId } from "@/lib/format";

const SHOWN = 120;

export function EventFeed({ events, onOrder }: { events: FeedEvent[]; onOrder: (id: string) => void }) {
  const rows = events.map((e) => ({ e, d: describe(e)! })).filter((x) => x.d).slice(0, SHOWN);
  if (!rows.length) return <EmptyState isCompact title="No events yet" description="Orders, payments, offers and deliveries appear here as they happen." />;
  return (
    <List edge="outset" density="compact" hasDividers aria-label="Live events">
      {rows.map(({ e, d }) => (
        <ListItem
          key={e.key}
          startContent={<StatusDot variant={d.tone} label="" aria-hidden />}
          label={d.label}
          description={[e.order_id && `#${shortId(e.order_id)}`, d.detail].filter(Boolean).join(", ") || undefined}
          endContent={<Text type="supporting" hasTabularNumbers>{clock(e.at)}</Text>}
          onClick={e.order_id ? () => onOrder(e.order_id!) : undefined}
        />
      ))}
    </List>
  );
}
