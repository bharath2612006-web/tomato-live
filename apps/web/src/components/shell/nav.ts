import { Activity, Bike, ChefHat, FlaskConical, LayoutGrid, MessageSquareWarning, ShoppingBag, type LucideIcon } from "lucide-react";

export type NavItem = { href: string; label: string; icon: LucideIcon; exact?: boolean };

export const OPS_NAV: NavItem[] = [
  { href: "/ops", label: "Command center", icon: LayoutGrid, exact: true },
  { href: "/ops/delays", label: "Delays & AI support", icon: MessageSquareWarning },
  { href: "/ops/sim", label: "Simulation lab", icon: FlaskConical },
  { href: "/ops/system", label: "System health", icon: Activity },
];

export const APP_NAV: NavItem[] = [
  { href: "/customer", label: "Customer app", icon: ShoppingBag },
  { href: "/restaurant", label: "Kitchen", icon: ChefHat },
  { href: "/rider", label: "Rider app", icon: Bike },
];

export const isActive = (pathname: string, item: NavItem) =>
  item.exact ? pathname === item.href : pathname === item.href || pathname.startsWith(item.href + "/");
