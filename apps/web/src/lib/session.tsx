"use client";

import { useQueryClient } from "@tanstack/react-query";
import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import { api, type ApiError, type Role, type Session } from "./api";
import { dropSession, readSessions, saveSession, subscribe, type Store } from "./auth-store";

/** Real logins, kept per role so the ops, kitchen, rider and customer views can run side by side. */
type Ctx = {
  ready: boolean;
  sessions: Store;
  login: (email: string, password: string) => Promise<Session>;
  /** Demo accounts that refused the published password: this site gave them a password of its own. */
  privateDemos: string[];
  logout: (role: Role) => void;
  /** Signs in, or creates the customer account. `password` connects Google to an existing account. */
  google: (credential: string, password?: string) => Promise<Session>;
  /** Creates a customer account and signs in to it. */
  register: (name: string, email: string, password: string) => Promise<Session>;
};

const SessionContext = createContext<Ctx | null>(null);

export function SessionProvider({ children }: { children: ReactNode }) {
  const [sessions, setSessions] = useState<Store>({});
  const [ready, setReady] = useState(false);

  useEffect(() => {
    setSessions(readSessions());
    setReady(true);
    return subscribe(() => setSessions(readSessions()));
  }, []);

  const cache = useQueryClient();
  const start = useCallback((r: Parameters<typeof saveSession>[0]) => {
    cache.removeQueries({ type: "inactive" }); // or the previous account's orders could show under this one
    return saveSession(r);
  }, [cache]);
  const [privateDemos, setPrivateDemos] = useState<string[]>([]);
  const login = useCallback(async (email: string, password: string) => {
    try {
      return start(await api("/api/auth/login", { body: { email, password } }));
    } catch (e) {
      if (password === DEMO_PASSWORD && (e as ApiError).status === 401) setPrivateDemos((all) => [...all, email]);
      throw e;
    }
  }, [start]);
  const google = useCallback(async (credential: string, password?: string) => start(await api("/api/auth/google", { body: { credential, password } })), [start]);
  const register = useCallback(async (name: string, email: string, password: string) => start(await api("/api/auth/register", { body: { name, email, password } })), [start]);
  const logout = useCallback((role: Role) => {
    dropSession(role);
    // Ends the session on the server too, so the refresh cookie is worthless even if it was copied.
    void api("/api/auth/logout", { body: { role } }).catch(() => undefined);
  }, []);

  const value = useMemo(() => ({ ready, sessions, login, privateDemos, logout, google, register }), [ready, sessions, login, privateDemos, logout, google, register]);
  return <SessionContext.Provider value={value}>{children}</SessionContext.Provider>;
}

export function useSessions() {
  const c = useContext(SessionContext);
  if (!c) throw new Error("SessionProvider missing");
  return c;
}

/** The session for the role a page needs (null while loading or signed out). */
export function useRoleSession(role: Role) {
  const { sessions, ready } = useSessions();
  return { ready, session: sessions[role] ?? null };
}

export const DEMO_PASSWORD = "Tomato@123";
export const DEMO_ACCOUNTS: Array<{ role: Role; email: string; name: string; home: string; blurb: string }> = [
  { role: "ADMIN", email: "admin@demo.tomato.live", name: "Ops admin", home: "/ops", blurb: "Command center, simulation lab, system health" },
  { role: "CUSTOMER", email: "asha@demo.tomato.live", name: "Asha (customer)", home: "/customer", blurb: "Order, pay, track the rider live, ask support" },
  { role: "RESTAURANT", email: "dosa@demo.tomato.live", name: "Dosa Junction (kitchen)", home: "/restaurant", blurb: "Accept, prepare and hand over orders" },
  { role: "RIDER", email: "ravi@demo.tomato.live", name: "Ravi (rider)", home: "/rider", blurb: "Go online, take offers, pick up and deliver" },
];

/** A demo account whose password is private here: its page asks for it. */
export const wantsOwnPassword = (a: { role: Role }, e: unknown) => a.role === "ADMIN" && (e as ApiError).status === 401;

export const ROLE_HOME: Record<Role, string> = { ADMIN: "/ops", CUSTOMER: "/customer", RESTAURANT: "/restaurant", RIDER: "/rider" };
