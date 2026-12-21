"use client";

import { RoleGate } from "@/components/shell/role-gate";

export default function OpsLayout({ children }: { children: React.ReactNode }) {
  return <RoleGate role="ADMIN">{() => children}</RoleGate>;
}
