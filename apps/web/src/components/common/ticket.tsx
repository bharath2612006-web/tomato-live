"use client";

import { AnimatePresence, motion } from "motion/react";
import type { AriaRole, ReactNode } from "react";

/** A kitchen ticket: grained paper torn along a row of holes. Content brings its own padding through `Ticket.Part`. */
export function Ticket({ children, className = "", ...props }: { children: ReactNode; className?: string; role?: AriaRole; "aria-label"?: string }) {
  return (
    <div className={`ticket ${className}`} {...props}>
      <div className="ticket-paper rounded-t-md">{children}</div>
    </div>
  );
}

/** One part of a ticket. `torn` puts a dashed tear line above it. */
export function TicketPart({ children, torn = false, className = "" }: { children: ReactNode; torn?: boolean; className?: string }) {
  return <div className={`px-5 py-4 ${torn ? "ticket-tear" : ""} ${className}`}>{children}</div>;
}

const INK = { success: "text-success", accent: "text-accent", muted: "text-secondary" } as const;

/** A rubber stamp that lands on the paper when `label` changes. It says something that has happened. */
export function Stamp({ label, ink = "accent", className = "" }: { label: string; ink?: keyof typeof INK; className?: string }) {
  return (
    <AnimatePresence mode="popLayout" initial={false}>
      <motion.span
        key={label}
        className={`inline-block shrink-0 ${INK[ink]} ${className}`}
        initial={{ scale: 2.1, opacity: 0 }}
        animate={{ scale: 1, opacity: 1 }}
        exit={{ opacity: 0 }}
        transition={{ type: "spring", stiffness: 520, damping: 26, opacity: { duration: 0.12 } }}
      >
        <span className="stamp">{label}</span>
      </motion.span>
    </AnimatePresence>
  );
}
