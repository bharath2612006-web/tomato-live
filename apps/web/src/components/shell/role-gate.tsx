"use client";

import { useState, type ReactNode } from "react";
import { Loader2, LockKeyhole } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { LogoMark } from "@/components/brand/logo";
import type { Role, Session } from "@/lib/api";
import { DEMO_ACCOUNTS, DEMO_PASSWORD, useRoleSession, useSessions } from "@/lib/session";

/** Renders children with the role's session, or a real sign-in form. */
export function RoleGate({ role, children }: { role: Role; children: (s: Session) => ReactNode }) {
  const { ready, session } = useRoleSession(role);
  if (!ready) return <div className="flex h-svh items-center justify-center"><Loader2 className="size-5 animate-spin text-muted-foreground" /></div>;
  if (!session) return <SignIn role={role} />;
  return <>{children(session)}</>;
}

function SignIn({ role }: { role: Role }) {
  const demo = DEMO_ACCOUNTS.find((a) => a.role === role)!;
  const { login } = useSessions();
  const [email, setEmail] = useState(demo.email);
  const [password, setPassword] = useState(DEMO_PASSWORD);
  const [busy, setBusy] = useState(false);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    try {
      const s = await login(email, password);
      if (s.user.role !== role) toast.message(`Signed in as ${s.user.role.toLowerCase()} — this view needs a ${role.toLowerCase()} account.`);
    } catch (err) {
      toast.error((err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="flex min-h-svh items-center justify-center bg-background p-4">
      <form onSubmit={submit} className="w-full max-w-sm rounded-xl border bg-card p-6">
        <div className="mb-5 flex items-center gap-3">
          <LogoMark className="size-9" />
          <div>
            <h1 className="text-base font-semibold tracking-tight">Sign in to continue</h1>
            <p className="text-sm text-muted-foreground">This view needs a <span className="font-medium text-foreground">{role.toLowerCase()}</span> session.</p>
          </div>
        </div>
        <div className="space-y-3">
          <div className="space-y-1.5">
            <Label htmlFor="email">Email</Label>
            <Input id="email" type="email" autoComplete="username" value={email} onChange={(e) => setEmail(e.target.value)} required />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="password">Password</Label>
            <Input id="password" type="password" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} required />
          </div>
          <Button type="submit" size="lg" className="w-full" disabled={busy}>
            {busy ? <Loader2 className="size-4 animate-spin" /> : <LockKeyhole className="size-4" />} Sign in
          </Button>
        </div>
        <p className="mt-4 text-xs text-muted-foreground">Local demo account prefilled ({demo.email}). Demo logins exist only in local / evaluation environments.</p>
      </form>
    </div>
  );
}
