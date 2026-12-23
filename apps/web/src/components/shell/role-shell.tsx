"use client";

import { AppShell } from "@astryxdesign/core/AppShell";
import { useMediaQuery } from "@astryxdesign/core/hooks";
import { HStack } from "@astryxdesign/core/Stack";
import { TopNav, TopNavHeading } from "@astryxdesign/core/TopNav";
import { MediaTheme } from "@astryxdesign/core/theme";
import type { ReactNode } from "react";
import { LogoMark } from "@/components/brand/logo";
import { AccountMenu } from "./shell-actions";

/** Frame of the customer, kitchen and rider apps: one top bar and the page below it. */
export function RoleShell({ title, nav, status, height = "auto", children }: {
  title: string;
  nav?: ReactNode;
  status?: ReactNode;
  height?: "fill" | "auto";
  children: ReactNode;
}) {
  // With navigation links the wordmark does not fit next to them on a phone.
  const compact = useMediaQuery("(max-width: 479px)") && !!nav;
  return (
    <AppShell
      variant="wash"
      height={height}
      contentPadding={0}
      mobileNav={false}
      topNav={
        <MediaTheme mode="dark"><TopNav
          label={title}
          heading={<TopNavHeading logo={<LogoMark />} logoLabel={title} heading={compact ? undefined : title} headingHref="/" />}
          startContent={nav}
          endContent={
            <HStack gap={1} vAlign="center">
              {status}
              <AccountMenu />
            </HStack>
          }
        /></MediaTheme>
      }
    >
      {height === "auto" ? <div className="min-h-[calc(100svh-var(--appshell-header-height,48px))]">{children}</div> : children}
    </AppShell>
  );
}
