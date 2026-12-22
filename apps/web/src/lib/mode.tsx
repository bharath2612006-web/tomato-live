"use client";

import { createContext, useCallback, useContext, useState, type ReactNode } from "react";
import { MODE_COOKIE } from "./mode-cookie";

export type Mode = "light" | "dark";

const ModeContext = createContext<{ mode: Mode; setMode: (m: Mode) => void }>({ mode: "light", setMode: () => undefined });

/** The mode lives in a cookie so the server renders the right one: no flash and no hydration mismatch. */
export function ModeProvider({ initial, children }: { initial: Mode; children: (mode: Mode) => ReactNode }) {
  const [mode, set] = useState(initial);
  const setMode = useCallback((m: Mode) => {
    document.cookie = `${MODE_COOKIE}=${m}; path=/; max-age=31536000; samesite=lax`;
    set(m);
  }, []);
  return <ModeContext.Provider value={{ mode, setMode }}>{children(mode)}</ModeContext.Provider>;
}

export const useMode = () => useContext(ModeContext);
