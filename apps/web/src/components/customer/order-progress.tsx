"use client";

import { Step, Stepper } from "@astryxdesign/core/Stepper";
import { Text } from "@astryxdesign/core/Text";
import { shortTime } from "@/lib/format";

export function OrderProgress({ order }: { order: any }) {
  const failed = order.payment_status === "FAILED";
  const steps: Array<[string, string | null]> = [
    ["Order placed", order.created_at],
    [failed ? "Payment failed" : "Payment verified", order.paid_at],
    ["Restaurant accepted", order.accepted_at],
    ["Food ready", order.ready_at],
    ["Rider assigned", order.assigned_at],
    ["Picked up", order.picked_up_at],
    ["Delivered", order.delivered_at],
  ];
  const next = steps.findIndex(([, at]) => !at);
  const cancelled = order.status === "CANCELLED";
  return (
    <Stepper orientation="vertical" density="compact" activeStep={cancelled ? -1 : next < 0 ? steps.length : next} aria-label="Order progress">
      {steps.map(([label, at], i) => (
        <Step
          key={i}
          step={i}
          label={label}
          status={failed && i === 1 ? "error" : undefined}
          endContent={at ? <Text type="supporting" hasTabularNumbers>{shortTime(at)}</Text> : undefined}
        />
      ))}
    </Stepper>
  );
}
