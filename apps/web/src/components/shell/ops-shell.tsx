"use client";

import { AppShell } from "@astryxdesign/core/AppShell";
import { Heading } from "@astryxdesign/core/Heading";
import { Icon } from "@astryxdesign/core/Icon";
import { Layout, LayoutContent, LayoutHeader } from "@astryxdesign/core/Layout";
import { SideNav, SideNavHeading, SideNavItem, SideNavSection } from "@astryxdesign/core/SideNav";
import { HStack, StackItem } from "@astryxdesign/core/Stack";
import { MediaTheme } from "@astryxdesign/core/theme";
import { BookOpen } from "lucide-react";
import { usePathname } from "next/navigation";
import type { ReactNode } from "react";
import { LogoMark } from "@/components/brand/logo";
import { API_URL } from "@/lib/api";
import { APP_NAV, OPS_NAV, isActive } from "./nav";
import { AccountMenu } from "./shell-actions";

/** Frame of the operations pages: side navigation, a page header, and a content area that scrolls or fills. */
export function OpsShell({ title, status, actions, end, flush = false, isScrollable = true, children }: {
  title: string;
  status?: ReactNode;
  actions?: ReactNode;
  /** Side panel next to the content. */
  end?: ReactNode;
  /** No padding around the content (maps). */
  flush?: boolean;
  /** Turn off when the content fills the frame exactly. */
  isScrollable?: boolean;
  children: ReactNode;
}) {
  return (
    <AppShell variant="wash" height="fill" contentPadding={0} sideNav={<MediaTheme mode="dark"><OpsNav /></MediaTheme>} mobileNav={{ breakpoint: "md" }}>
      <Layout
        height="fill"
        header={
          <LayoutHeader hasDivider padding={3}>
            <HStack gap={3} vAlign="center" wrap="wrap">
              <StackItem size="fill">
                <HStack gap={3} vAlign="center" wrap="wrap">
                  <Heading level={1} type="display-3" maxLines={1}>{title}</Heading>
                  {status}
                </HStack>
              </StackItem>
              <HStack gap={1} vAlign="center">
                {actions}
                <AccountMenu />
              </HStack>
            </HStack>
          </LayoutHeader>
        }
        content={<LayoutContent padding={flush ? 0 : 6} isScrollable={isScrollable}>{children}</LayoutContent>}
        end={end}
      />
    </AppShell>
  );
}

function OpsNav() {
  const pathname = usePathname();
  return (
    <SideNav
      collapsible
      header={<SideNavHeading icon={<LogoMark />} heading="Tomato Live" subheading={/localhost|127\.0\.0\.1/.test(API_URL) ? "Bengaluru, local" : "Bengaluru, evaluation"} headingHref="/" />}
      footer={<SideNavItem label="API docs" icon={BookOpen} href={`${API_URL}/docs`} />}
    >
      <SideNavSection title="Operations">
        {OPS_NAV.map((i) => <SideNavItem key={i.href} label={i.label} icon={i.icon} href={i.href} isSelected={isActive(pathname, i)} />)}
      </SideNavSection>
      <SideNavSection title="Role apps">
        {APP_NAV.map((i) => <SideNavItem key={i.href} label={i.label} icon={i.icon} href={i.href} isSelected={isActive(pathname, i)} />)}
      </SideNavSection>
    </SideNav>
  );
}
