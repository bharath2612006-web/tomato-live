"use client";

import { animate, useMotionValue, useTransform, motion } from "motion/react";
import { useEffect } from "react";
import { cn } from "@/lib/utils";

/** Number that eases between real values (no fabricated intermediate data). */
export function AnimatedNumber({ value, digits = 0, suffix = "" }: { value: number | null | undefined; digits?: number; suffix?: string }) {
  const mv = useMotionValue(value ?? 0);
  const text = useTransform(mv, (v) => `${v.toLocaleString("en-IN", { maximumFractionDigits: digits, minimumFractionDigits: digits })}${suffix}`);
  useEffect(() => {
    if (value == null) return;
    const c = animate(mv, value, { duration: 0.5, ease: "easeOut" });
    return () => c.stop();
  }, [value, mv]);
  if (value == null) return <span>—</span>;
  return <motion.span>{text}</motion.span>;
}

export function Metric({ label, value, digits, suffix, hint, tone, className }: {
  label: string;
  value: number | null | undefined;
  digits?: number;
  suffix?: string;
  hint?: React.ReactNode;
  tone?: "default" | "good" | "warn" | "bad";
  className?: string;
}) {
  return (
    <div className={cn("min-w-0 px-4 py-3", className)}>
      <div className="truncate text-xs text-muted-foreground">{label}</div>
      <div
        className={cn(
          "tnum mt-0.5 text-xl font-semibold tracking-tight",
          tone === "good" && "text-success",
          tone === "warn" && "text-warning",
          tone === "bad" && "text-destructive",
        )}
      >
        <AnimatedNumber value={value} digits={digits} suffix={suffix} />
      </div>
      {hint && <div className="tnum mt-0.5 truncate text-[11px] text-muted-foreground">{hint}</div>}
    </div>
  );
}
