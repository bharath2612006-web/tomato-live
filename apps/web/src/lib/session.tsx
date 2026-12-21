"use client";

import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import { api, type Role, type Session } from "./api";

/**
 * Sessions are real JWT logins, kept per role so the ops, kitchen, rider and
 * customer views can run side by side in different tabs during a demo.
 */
const KEY = "tomato.sessions.v1";

type Store = Partial<Record<Role, Session>>;

type Ctx = {
  ready: boolean;
  sessions: Store;
  login: (email: string, password: string) => Promise<Session>;
  logout: (role: Role) => void;
  register: (input: { name: string; email: string; password: string }) => Promise<Session>;
};

const SessionContext = createContext<Ctx | null>(null);

function read(): Store {
  try {
    const raw = JSON.parse(localStorage.getItem(KEY) ?? "{}") as Store;
    const now = Date.now();
    for (const r of Object.keys(raw) as Role[]) if (!raw[r] || raw[r]!.expires_at < now) delete raw[r];
    return raw;
  } catch {
    return {};
  }
}

export function SessionProvider({ children }: { children: ReactNode }) {
  const [sessions, setSessions] = useState<Store>({});
  const [ready, setReady] = useState(false);

  useEffect(() => {
    setSessions(read());
    setReady(true);
    const onStorage = (e: StorageEvent) => e.key === KEY && setSessions(read());
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, []);

  const save = useCallback((s: Session) => {
    const next = { ...read(), [s.user.role]: s };
    localStorage.setItem(KEY, JSON.stringify(next));
    setSessions(next);
    return s;
  }, []);

  const login = useCallback(
    async (email: string, password: string) => {
      const r = await api<{ access_token: string; expires_in: number; user: Session["user"] }>("/api/auth/login", { body: { email, password } });
      return save({ token: r.access_token, user: r.user, expires_at: Date.now() + r.expires_in * 1000 });
    },
    [save],
  );

  const register = useCallback(
    async (input: { name: string; email: string; password: string }) => {
      const r = await api<{ access_token: string; expires_in: number; user: Session["user"] }>("/api/auth/register", { body: input });
      return save({ token: r.access_token, user: r.user, expires_at: Date.now() + r.expires_in * 1000 });
    },
    [save],
  );

  const logout = useCallback((role: Role) => {
    const next = read();
    delete next[role];
    localStorage.setItem(KEY, JSON.stringify(next));
    setSessions(next);
  }, []);

  const value = useMemo(() => ({ ready, sessions, login, logout, register }), [ready, sessions, login, logout, register]);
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

export const ROLE_HOME: Record<Role, string> = { ADMIN: "/ops", CUSTOMER: "/customer", RESTAURANT: "/restaurant", RIDER: "/rider" };
