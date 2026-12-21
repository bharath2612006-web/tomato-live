"use client";

import { useRouter } from "next/navigation";
import { Check, ChevronDown, LogOut, UserRound } from "lucide-react";
import { toast } from "sonner";
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuGroup, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator, DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { DEMO_ACCOUNTS, DEMO_PASSWORD, useSessions } from "@/lib/session";
import { cn } from "@/lib/utils";

/** Demo role switcher: every entry performs a real /api/auth/login. */
export function RoleSwitcher({ className }: { className?: string }) {
  const { sessions, login, logout } = useSessions();
  const router = useRouter();
  const signedIn = DEMO_ACCOUNTS.filter((a) => sessions[a.role]);

  async function go(email: string, home: string) {
    try {
      const s = await login(email, DEMO_PASSWORD);
      toast.success(`Signed in as ${s.user.name}`);
      router.push(home);
    } catch (e) {
      toast.error((e as Error).message);
    }
  }

  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        className={cn(
          "inline-flex h-8 items-center gap-1.5 rounded-lg border bg-card px-2 text-sm font-medium outline-none hover:bg-muted focus-visible:ring-3 focus-visible:ring-ring/50",
          className,
        )}
        aria-label="Switch demo role"
      >
        <UserRound className="size-4 text-muted-foreground" aria-hidden />
        <span className="hidden sm:inline">{signedIn.length ? `${signedIn.length} session${signedIn.length > 1 ? "s" : ""}` : "Sign in"}</span>
        <ChevronDown className="size-3.5 text-muted-foreground" aria-hidden />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-72">
        <DropdownMenuGroup>
          <DropdownMenuLabel>Demo accounts · real JWT logins</DropdownMenuLabel>
          {DEMO_ACCOUNTS.map((a) => {
            const s = sessions[a.role];
            return (
              <DropdownMenuItem key={a.role} onClick={() => (s ? router.push(a.home) : go(a.email, a.home))} className="items-start gap-2 py-2">
                <span className={cn("mt-1 size-2 shrink-0 rounded-full", s ? "bg-success" : "bg-border")} aria-hidden />
                <span className="flex min-w-0 flex-col">
                  <span className="font-medium">{s ? s.user.name : a.name}</span>
                  <span className="text-xs text-muted-foreground">{a.blurb}</span>
                </span>
                {s && <Check className="ml-auto size-4 text-success" aria-label="signed in" />}
              </DropdownMenuItem>
            );
          })}
        </DropdownMenuGroup>
        {signedIn.length > 0 && (
          <>
            <DropdownMenuSeparator />
            <DropdownMenuGroup>
              {signedIn.map((a) => (
                <DropdownMenuItem key={a.role} onClick={() => logout(a.role)} className="text-muted-foreground">
                  <LogOut className="size-4" /> Sign out {a.role.toLowerCase()}
                </DropdownMenuItem>
              ))}
            </DropdownMenuGroup>
          </>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
