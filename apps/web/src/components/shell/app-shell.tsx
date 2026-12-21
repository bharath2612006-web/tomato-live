"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { useState, useSyncExternalStore, type ReactNode } from "react";
import { BookOpen, Menu, Moon, Sun } from "lucide-react";
import { useTheme } from "next-themes";
import { Logo, LogoMark } from "@/components/brand/logo";
import { Button, buttonVariants } from "@/components/ui/button";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle, SheetTrigger } from "@/components/ui/sheet";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { API_URL } from "@/lib/api";
import { cn } from "@/lib/utils";
import { APP_NAV, OPS_NAV, isActive, type NavItem } from "./nav";
import { RoleSwitcher } from "./role-switcher";

/**
 * Layout adapted from the Watermelon UI "Gridline" dashboard shell:
 * a compact icon rail, a thin top bar, and a scrollable content region.
 */
export function AppShell({ title, subtitle, actions, status, children, flush = false }: {
  title: string;
  subtitle?: ReactNode;
  actions?: ReactNode;
  status?: ReactNode;
  children: ReactNode;
  flush?: boolean;
}) {
  return (
    <div className="relative flex h-svh min-h-0 overflow-hidden bg-background">
      <Rail />
      <div className="flex min-w-0 flex-1 flex-col">
        <header className="flex h-14 shrink-0 items-center gap-3 border-b bg-card px-3 sm:px-5">
          <MobileNav />
          <div className="flex min-w-0 flex-1 items-baseline gap-3">
            <h1 className="truncate text-[15px] font-semibold tracking-tight">{title}</h1>
            {subtitle && <div className="hidden min-w-0 truncate text-sm text-muted-foreground md:block">{subtitle}</div>}
          </div>
          <div className="flex items-center gap-2">
            {status}
            {actions}
            <EnvBadge />
            <ThemeToggle />
            <RoleSwitcher />
          </div>
        </header>
        <main aria-label={title} className={cn("min-h-0 flex-1", flush ? "overflow-hidden" : "overflow-y-auto")}>
          {children}
        </main>
      </div>
    </div>
  );
}

function RailLink({ item }: { item: NavItem }) {
  const pathname = usePathname();
  const active = isActive(pathname, item);
  const Icon = item.icon;
  return (
    <Tooltip>
      <TooltipTrigger
        render={<Link href={item.href} aria-label={item.label} aria-current={active ? "page" : undefined} />}
        className={cn(
          buttonVariants({ variant: "ghost", size: "icon-lg" }),
          "rounded-lg text-muted-foreground",
          active && "bg-brand-soft text-brand hover:bg-brand-soft hover:text-brand",
        )}
      >
        <Icon aria-hidden className="size-5" strokeWidth={1.7} />
      </TooltipTrigger>
      <TooltipContent side="right">{item.label}</TooltipContent>
    </Tooltip>
  );
}

function Rail() {
  return (
    <aside aria-label="Primary navigation" className="hidden w-16 shrink-0 flex-col items-center justify-between border-r bg-sidebar py-3 md:flex">
      <div className="flex flex-col items-center gap-3">
        <Link href="/" aria-label="Tomato Live home" className="mb-1 rounded-lg p-1 focus-visible:ring-3 focus-visible:ring-ring/50 outline-none">
          <LogoMark />
        </Link>
        <nav className="flex flex-col items-center gap-1.5 border-t pt-3">
          {OPS_NAV.map((i) => <RailLink key={i.href} item={i} />)}
        </nav>
        <nav aria-label="Role apps" className="flex flex-col items-center gap-1.5 border-t pt-3">
          {APP_NAV.map((i) => <RailLink key={i.href} item={i} />)}
        </nav>
      </div>
      <Tooltip>
        <TooltipTrigger
          render={<a href={`${API_URL}/docs`} target="_blank" rel="noreferrer" aria-label="API docs (Swagger)" />}
          className={cn(buttonVariants({ variant: "ghost", size: "icon-lg" }), "text-muted-foreground")}
        >
          <BookOpen aria-hidden className="size-5" strokeWidth={1.7} />
        </TooltipTrigger>
        <TooltipContent side="right">API docs (Swagger)</TooltipContent>
      </Tooltip>
    </aside>
  );
}

function MobileNav() {
  const [open, setOpen] = useState(false);
  const pathname = usePathname();
  const item = (i: NavItem) => {
    const Icon = i.icon;
    const active = isActive(pathname, i);
    return (
      <Link
        key={i.href}
        href={i.href}
        onClick={() => setOpen(false)}
        aria-current={active ? "page" : undefined}
        className={cn("flex h-10 items-center gap-3 rounded-lg px-3 text-sm font-medium text-muted-foreground hover:bg-muted", active && "bg-brand-soft text-brand")}
      >
        <Icon className="size-4.5" aria-hidden /> {i.label}
      </Link>
    );
  };
  return (
    <Sheet open={open} onOpenChange={setOpen}>
      <SheetTrigger render={<Button variant="ghost" size="icon" className="md:hidden" aria-label="Open navigation" />}>
        <Menu className="size-5" />
      </SheetTrigger>
      <SheetContent side="left" className="w-72 gap-0 p-0">
        <SheetHeader className="border-b">
          <SheetTitle><Logo showName /></SheetTitle>
          <SheetDescription className="sr-only">Navigate between Tomato Live views</SheetDescription>
        </SheetHeader>
        <nav className="flex flex-col gap-0.5 p-2">
          <p className="px-3 pb-1 pt-2 text-[11px] font-medium uppercase tracking-wider text-muted-foreground">Operations</p>
          {OPS_NAV.map(item)}
          <p className="px-3 pb-1 pt-4 text-[11px] font-medium uppercase tracking-wider text-muted-foreground">Apps</p>
          {APP_NAV.map(item)}
        </nav>
      </SheetContent>
    </Sheet>
  );
}

export function EnvBadge() {
  const local = /localhost|127\.0\.0\.1/.test(API_URL);
  return (
    <span className="hidden h-6 items-center rounded-md border px-2 font-mono text-[11px] text-muted-foreground lg:inline-flex">
      {local ? "local" : "eval"}
    </span>
  );
}

export function ThemeToggle() {
  const { resolvedTheme, setTheme } = useTheme();
  // The theme is only known on the client; render the server's (light) state until mounted so hydration matches.
  const mounted = useSyncExternalStore(() => () => {}, () => true, () => false);
  const dark = mounted && resolvedTheme === "dark";
  return (
    <Button variant="ghost" size="icon" aria-label={dark ? "Switch to light mode" : "Switch to dark mode"} onClick={() => setTheme(dark ? "light" : "dark")}>
      {dark ? <Sun className="size-4" /> : <Moon className="size-4" />}
    </Button>
  );
}
