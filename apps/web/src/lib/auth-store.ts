"use client";

import type { Role, Session, SessionUser } from "./api";

/**
 * Where browser sessions live. The access token (15 min) is kept per role in localStorage so several
 * roles can run side by side. The refresh token is an HttpOnly cookie that page code never sees.
 */
const KEY = "tomato.sessions.v1";
const RENEW_BEFORE_MS = 60_000;

export type Store = Partial<Record<Role, Session>>;
type TokenResponse = { access_token: string; expires_in: number; user: SessionUser };
type Post = (path: string, body: unknown) => Promise<TokenResponse>;

const listeners = new Set<() => void>();
export function subscribe(fn: () => void) {
  listeners.add(fn);
  const onStorage = (e: StorageEvent) => e.key === KEY && fn();
  window.addEventListener("storage", onStorage);
  return () => {
    listeners.delete(fn);
    window.removeEventListener("storage", onStorage);
  };
}

/** Expired access tokens stay in the store: they are renewed on next use, not a reason to sign out. */
export function readSessions(): Store {
  try {
    return JSON.parse(localStorage.getItem(KEY) ?? "{}") as Store;
  } catch {
    return {};
  }
}

function write(next: Store) {
  localStorage.setItem(KEY, JSON.stringify(next));
  listeners.forEach((fn) => fn());
}

export function saveSession(r: TokenResponse): Session {
  const s: Session = { token: r.access_token, user: r.user, expires_at: Date.now() + r.expires_in * 1000 };
  write({ ...readSessions(), [s.user.role]: s });
  return s;
}

export function dropSession(role: Role, onlyToken?: string) {
  const next = readSessions();
  if (onlyToken && next[role]?.token !== onlyToken) return; // someone signed in again meanwhile
  delete next[role];
  write(next);
}

/**
 * A usable access token for `role`, renewed when it is about to expire or when the API just rejected
 * `rejected`. Tabs share one refresh cookie and each refresh token works once, so a Web Lock lets one
 * tab renew while the others wait and then pick up its result.
 */
export async function freshToken(role: Role, post: Post, rejected?: string): Promise<string | null> {
  const usable = () => {
    const s = readSessions()[role];
    if (!s) return null;
    return s.token !== rejected && s.expires_at - RENEW_BEFORE_MS > Date.now() ? s.token : undefined;
  };
  const now = usable();
  if (now !== undefined) return now;
  const renew = async () => {
    const again = usable();
    if (again !== undefined) return again;
    const before = readSessions()[role]!.token;
    try {
      return saveSession(await post("/api/auth/refresh", { role })).token;
    } catch (e) {
      // Only a definite "session ended" signs out. Offline, 429 or 503 keeps the session for a later try.
      if ((e as { status?: number }).status === 401) {
        dropSession(role, before);
        return null;
      }
      throw e;
    }
  };
  return navigator.locks ? navigator.locks.request(`tomato.refresh.${role}`, renew) : renew();
}
