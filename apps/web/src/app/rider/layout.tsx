"use client";

import { RoleGate } from "@/components/shell/role-gate";

export default function RiderLayout({ children }: { children: React.ReactNode }) {
  return <RoleGate role="RIDER">{() => children}</RoleGate>;
}
