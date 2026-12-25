"use client";

import { LayerProvider } from "@astryxdesign/core/Layer";
import { LinkProvider } from "@astryxdesign/core/Link";
import { Theme } from "@astryxdesign/core/theme";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MotionConfig } from "motion/react";
import NextLink from "next/link";
import { useState, type ReactNode } from "react";
import { defaultThemeSlug, themes } from "@/astryx-themes";
import { ModeProvider, type Mode } from "@/lib/mode";
import { RideProvider } from "@/lib/ride";
import { SessionProvider } from "@/lib/session";

export function Providers({ mode, children }: { mode: Mode; children: ReactNode }) {
  const [client] = useState(
    () => new QueryClient({ defaultOptions: { queries: { retry: 1, refetchOnWindowFocus: false, staleTime: 2_000 } } }),
  );
  return (
    <ModeProvider initial={mode}>
      {(current) => (
        <Theme theme={themes[defaultThemeSlug]} mode={current}>
          <LinkProvider component={NextLink}>
            <MotionConfig reducedMotion="user">
              <QueryClientProvider client={client}>
                {/* Messages come in at the top: the bottom of a phone screen belongs to the action buttons. */}
                <LayerProvider toast={{ position: "topEnd", inset: { top: 56 } }}>
                  <SessionProvider><RideProvider>{children}</RideProvider></SessionProvider>
                </LayerProvider>
              </QueryClientProvider>
            </MotionConfig>
          </LinkProvider>
        </Theme>
      )}
    </ModeProvider>
  );
}
