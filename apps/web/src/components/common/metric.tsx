"use client";

import { StatusDot, type StatusDotVariant } from "@astryxdesign/core/StatusDot";
import { HStack, VStack } from "@astryxdesign/core/Stack";
import { Text } from "@astryxdesign/core/Text";
import { animate, motion, useMotionValue, useTransform } from "motion/react";
import { useEffect } from "react";

/** Number that eases between real values. */
export function AnimatedNumber({ value, digits = 0, suffix = "", format }: { value: number | null | undefined; digits?: number; suffix?: string; format?: (v: number) => string }) {
  const mv = useMotionValue(value ?? 0);
  const text = useTransform(mv, (v) => format ? format(v) : `${v.toLocaleString("en-IN", { maximumFractionDigits: digits, minimumFractionDigits: digits })}${suffix}`);
  useEffect(() => {
    if (value == null) return;
    const c = animate(mv, value, { duration: 0.5, ease: "easeOut" });
    return () => c.stop();
  }, [value, mv]);
  if (value == null) return "–";
  return <motion.span>{text}</motion.span>;
}

/** One figure in a strip of figures. `alert` marks a value that needs attention. */
export function Metric({ label, value, digits, suffix, hint, alert }: {
  label: string;
  value: number | null | undefined;
  digits?: number;
  suffix?: string;
  hint?: string;
  alert?: Exclude<StatusDotVariant, "neutral" | "accent"> | false;
}) {
  return (
    <VStack gap={0} className="min-w-0">
      <Text type="supporting" maxLines={1}>{label}</Text>
      <HStack gap={2} vAlign="center">
        <Text type="large" weight="semibold" hasTabularNumbers><AnimatedNumber value={value} digits={digits} suffix={suffix} /></Text>
        {alert && <StatusDot variant={alert} label={alert === "success" ? "OK" : "Needs attention"} />}
      </HStack>
      {hint && <Text type="supporting" size="xsm" maxLines={1} hasTabularNumbers>{hint}</Text>}
    </VStack>
  );
}
