import "./layers.css";
import "./globals.css";
import type { Metadata, Viewport } from "next";
import { cookies } from "next/headers";
import { Providers } from "@/components/providers";
import { MODE_COOKIE } from "@/lib/mode-cookie";

export const metadata: Metadata = {
  title: { default: "Tomato Live", template: "%s · Tomato Live" },
  description: "Real-time food delivery dispatch and live tracking.",
  icons: { icon: "/favicon.svg" },
};

export const viewport: Viewport = { width: "device-width", initialScale: 1, viewportFit: "cover" };

export default async function RootLayout({ children }: { children: React.ReactNode }) {
  const mode = (await cookies()).get(MODE_COOKIE)?.value === "dark" ? "dark" : "light";
  return (
    <html lang="en" data-theme={mode} suppressHydrationWarning>
      <body>
        <Providers mode={mode}>{children}</Providers>
      </body>
    </html>
  );
}
