import { freshToken } from "./auth-store";

export const API_URL = (process.env.NEXT_PUBLIC_API_URL ?? "http://localhost:4100").replace(/\/$/, "");

export type Role = "CUSTOMER" | "RESTAURANT" | "RIDER" | "ADMIN";
export type SessionUser = { id: string; role: Role; name: string; email?: string };
export type Session = { token: string; user: SessionUser; expires_at: number };

/** Error in the backend's uniform format: { error: { code, message, request_id, details } }. */
export class ApiError extends Error {
  constructor(
    public status: number,
    public code: string,
    message: string,
    public details?: unknown,
    public requestId?: string,
  ) {
    super(message);
  }
}

type Opts = { method?: string; body?: unknown; token?: string | null; headers?: Record<string, string>; signal?: AbortSignal };

async function send<T>(path: string, opts: Opts, token?: string | null): Promise<T> {
  const headers: Record<string, string> = { accept: "application/json", ...(opts.headers ?? {}) };
  if (opts.body !== undefined) headers["content-type"] = "application/json";
  if (token) headers.authorization = `Bearer ${token}`;
  let res: Response;
  try {
    res = await fetch(`${API_URL}${path}`, {
      method: opts.method ?? (opts.body !== undefined ? "POST" : "GET"),
      headers,
      body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
      signal: opts.signal,
      cache: "no-store",
      // The refresh cookie is scoped to /api/auth, so only those calls need credentials.
      credentials: path.startsWith("/api/auth/") ? "include" : "omit",
    });
  } catch (e) {
    if ((e as Error).name === "AbortError") throw e;
    throw new ApiError(0, "NETWORK_ERROR", `Cannot reach the Tomato Live API at ${API_URL}.`);
  }
  const text = await res.text();
  const data = text ? safeJson(text) : null;
  if (!res.ok) {
    const err = (data as any)?.error;
    throw new ApiError(res.status, err?.code ?? `HTTP_${res.status}`, err?.message ?? res.statusText, err?.details, err?.request_id);
  }
  return data as T;
}

const post = (path: string, body: unknown) => send<any>(path, { body });

/** The current access token for the session `token` belongs to, renewed if needed (null: signed out). */
export async function currentToken(token: string, rejected?: string): Promise<string | null> {
  const { role } = claims(token);
  return role ? freshToken(role, post, rejected) : token;
}

/** `token` names the session. If it has expired it is renewed first, and a rejected one is retried once. */
export async function api<T = any>(path: string, opts: Opts = {}): Promise<T> {
  if (!opts.token) return send<T>(path, opts);
  const token = await currentToken(opts.token);
  try {
    return await send<T>(path, opts, token);
  } catch (e) {
    if (!token || !(e instanceof ApiError) || e.status !== 401) throw e;
    const next = await currentToken(token, token);
    if (!next || next === token) throw e;
    return send<T>(path, opts, next); // the 401 came from auth, before the request did anything
  }
}

/** Reads the token's claims. Not a security check: the API verifies the signature. */
export function claims(token: string): { sub?: string; role?: Role } {
  try {
    return JSON.parse(atob(token.split(".")[1]!.replace(/-/g, "+").replace(/_/g, "/")));
  } catch {
    return {};
  }
}

function safeJson(t: string) {
  try {
    return JSON.parse(t);
  } catch {
    return t;
  }
}

export function idempotencyKey() {
  return typeof crypto !== "undefined" && "randomUUID" in crypto ? crypto.randomUUID() : `${Date.now()}-${Math.random().toString(16).slice(2)}`;
}
