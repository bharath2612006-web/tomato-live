/** Money is stored in paise (integer minor units). */
export function money(paise: number | null | undefined) {
  if (paise == null) return "–";
  return new Intl.NumberFormat("en-IN", { style: "currency", currency: "INR", maximumFractionDigits: paise % 100 === 0 ? 0 : 2 }).format(paise / 100);
}

export function distance(m: number | null | undefined) {
  if (m == null) return "–";
  return m < 1000 ? `${Math.round(m)} m` : `${(m / 1000).toFixed(m < 10_000 ? 1 : 0)} km`;
}

export function ago(iso: string | null | undefined, now = Date.now()) {
  if (!iso) return "–";
  const s = Math.max(0, Math.round((now - new Date(iso).getTime()) / 1000));
  if (s < 5) return "just now";
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  return `${Math.floor(s / 86400)}d ago`;
}

export function clock(iso: string | null | undefined) {
  if (!iso) return "–";
  return new Date(iso).toLocaleTimeString("en-IN", { hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false });
}

export function shortTime(iso: string | null | undefined) {
  if (!iso) return "–";
  return new Date(iso).toLocaleTimeString("en-IN", { hour: "numeric", minute: "2-digit" });
}

export function duration(sec: number | null | undefined) {
  if (sec == null) return "–";
  if (sec < 60) return `${sec.toFixed(sec < 10 ? 1 : 0)}s`;
  const m = Math.floor(sec / 60);
  return `${m}m ${Math.round(sec % 60)}s`;
}

export const shortId = (id: string | null | undefined) => (id ? id.slice(0, 8) : "–");

export function num(n: number | null | undefined, digits = 0) {
  if (n == null) return "–";
  return n.toLocaleString("en-IN", { maximumFractionDigits: digits });
}

/** RESTAURANT_ACCEPTANCE_DELAY -> "Restaurant acceptance delay" */
export const sentence = (code: string) => {
  const t = code.replace(/_/g, " ").toLowerCase();
  return t.charAt(0).toUpperCase() + t.slice(1);
};
