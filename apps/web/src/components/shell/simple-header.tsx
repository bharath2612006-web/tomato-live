"use client";

import Link from "next/link";
import type { ReactNode } from "react";
import { Logo } from "@/components/brand/logo";
import { RoleSwitcher } from "./role-switcher";
import { ThemeToggle } from "./app-shell";

export function SimpleHeader({ title, status, children }: { title: ReactNode; status?: ReactNode; children?: ReactNode }) {
  return (
    <header className="sticky top-0 z-30 flex h-14 shrink-0 items-center gap-3 border-b bg-card px-4">
      <Link href="/" aria-label="Tomato Live home"><Logo /></Link>
      <div className="min-w-0 flex-1 truncate text-[15px] font-semibold tracking-tight">{title}</div>
      {children}
      {status}
      <ThemeToggle />
      <RoleSwitcher />
    </header>
  );
}
