"use client";

import { RoleGate } from "@/components/shell/role-gate";

export default function RestaurantLayout({ children }: { children: React.ReactNode }) {
  return <RoleGate role="RESTAURANT">{() => children}</RoleGate>;
}
