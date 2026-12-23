"use client";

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
