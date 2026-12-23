import { MediaTheme } from "@astryxdesign/core/theme";
import type { ReactNode } from "react";

/** The leaf-green surface of the app frame. Everything on it uses the light-on-dark side of the theme. */
export function Leaf({ children, className = "" }: { children: ReactNode; className?: string }) {
  return <div className={`leaf ${className}`}><MediaTheme mode="dark">{children}</MediaTheme></div>;
}
