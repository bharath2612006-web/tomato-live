"use client";

import { DropdownMenu, DropdownMenuDivider, DropdownMenuGroup, DropdownMenuItem } from "@astryxdesign/core/DropdownMenu";
import { Icon } from "@astryxdesign/core/Icon";
import { Text } from "@astryxdesign/core/Text";
import { LogIn, LogOut, Moon, Sun, UserRound } from "lucide-react";
import { useRouter } from "next/navigation";
import { useMode } from "@/lib/mode";
import { useNotify } from "@/lib/notify";
import { DEMO_ACCOUNTS, DEMO_PASSWORD, useSessions } from "@/lib/session";

/** Account menu: demo roles (every entry performs a real /api/auth/login), color mode and sign-out. */
export function AccountMenu() {
  const { mode, setMode } = useMode();
  const dark = mode === "dark";
  const { sessions, login, logout } = useSessions();
  const router = useRouter();
  const notify = useNotify();
  const signedIn = DEMO_ACCOUNTS.filter((a) => sessions[a.role]);

  async function go(email: string, home: string) {
    try {
      const s = await login(email, DEMO_PASSWORD);
      notify.info(`Signed in as ${s.user.name}`);
      router.push(home);
    } catch (e) {
      notify.error(e);
    }
  }

  return (
    <DropdownMenu
      placement="below"
      alignment="end"
      button={{ label: "Account and display", variant: "ghost", isIconOnly: true, icon: <Icon icon={UserRound} /> }}
    >
      <DropdownMenuGroup title="Demo accounts (real sign-ins)">
        {DEMO_ACCOUNTS.map((a) => {
          const s = sessions[a.role];
          return (
            <DropdownMenuItem
              key={a.role}
              label={s ? s.user.name : a.name}
              description={a.blurb}
              endContent={s ? <Text type="supporting" color="secondary">Signed in</Text> : undefined}
              onClick={() => (s ? router.push(a.home) : void go(a.email, a.home))}
            />
          );
        })}
      </DropdownMenuGroup>
      <DropdownMenuDivider />
      <DropdownMenuItem icon={LogIn} label="Use your own account" onClick={() => router.push("/signin")} />
      <DropdownMenuItem icon={dark ? Sun : Moon} label={dark ? "Light mode" : "Dark mode"} onClick={() => setMode(dark ? "light" : "dark")} />
      {signedIn.length > 0 && <DropdownMenuDivider />}
      {signedIn.length > 0 && (
        <DropdownMenuGroup title="Sessions">
          {signedIn.map((a) => (
            <DropdownMenuItem key={a.role} icon={LogOut} label={`Sign out ${a.role.toLowerCase()}`} onClick={() => logout(a.role)} />
          ))}
        </DropdownMenuGroup>
      )}
    </DropdownMenu>
  );
}
