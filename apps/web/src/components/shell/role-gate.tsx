"use client";

import { Center } from "@astryxdesign/core/Center";
import { Spinner } from "@astryxdesign/core/Spinner";
import type { ReactNode } from "react";
import type { Role, Session } from "@/lib/api";
import { useRoleSession } from "@/lib/session";
import { SignIn } from "./sign-in";

/** Renders children with the role's session, or a real sign-in form. */
export function RoleGate({ role, children }: { role: Role; children: (s: Session) => ReactNode }) {
  const { ready, session } = useRoleSession(role);
  if (!ready) return <Center minHeight="100svh"><Spinner label="Loading" /></Center>;
  if (!session) return <SignIn role={role} />;
  return <>{children(session)}</>;
}
