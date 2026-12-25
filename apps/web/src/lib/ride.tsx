"use client";

import { useQuery, useQueryClient } from "@tanstack/react-query";
import { usePathname } from "next/navigation";
import { createContext, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { BENGALURU, type P } from "@/components/map/map-canvas";
import type { Route } from "@/components/map/route";
import { api, type ApiError } from "./api";
import { advance, bearing, haversine } from "./geo";
import { useNotify } from "./notify";
import { useRoleSession } from "./session";
import { every } from "./ticker";

/**
 * The rider's phone: where the rider is, and the pings that tell the server. It lives outside the rider
 * page, so a delivery goes on while the rider's tab is in the background, or while the same browser
 * shows the customer's page instead. One tab at a time does this, chosen with a Web Lock.
 */
export type Stop = P & { kind: "PICKUP" | "DROPOFF"; order_id: string };
type Source = "sim" | "gps";
type Settings = { source: Source; speedKmh: number; fast: boolean };

const PING_MS = 5000;
const STEP_MS = 1000;
export const FAST_FORWARD = 4;
/**
 * A rider nobody looks at, with nowhere left to ride, stops reporting after this time. A forgotten tab would
 * otherwise keep the rider online and take offers from everyone else.
 */
const IDLE_MS = 5 * 60_000;
const ARRIVED_M = 50;
/** The API's limit, in m/s. */
const MAX_SPEED = 100;

/** What was chosen on the rider page, for this browser's other tabs. Present only while online. */
const KEY = "tomato.ride.v1";
function readSaved(rider: string): Settings | null {
  try {
    const s = JSON.parse(localStorage.getItem(KEY) ?? "null");
    return s?.rider === rider ? s : null;
  } catch {
    return null;
  }
}

function useRideState() {
  const { session } = useRoleSession("RIDER");
  const id = session?.user.id ?? null;
  const token = session?.token ?? null;
  const onPage = usePathname() === "/rider";
  const notify = useNotify();
  const [online, setOnline] = useState(false);
  const [restored, setRestored] = useState(false);
  const [settings, setSettings] = useState<Settings>({ source: "sim", speedKmh: 25, fast: false });
  const { source, speedKmh, fast } = settings;
  const [pos, setPos] = useState<P | null>(null);
  const [lastPing, setLastPing] = useState<{ at: number; ok: boolean; code?: string } | null>(null);
  const [simulated, setSimulated] = useState(false); // this browser has a simulated rider on the road
  const at = useRef<P | null>(null);
  const place = (p: P) => { at.current = p; setPos(p); };

  const cache = useQueryClient();
  const driving = useDriver(id, onPage, () => {
    if (onPage) return;
    // Another tab moves the rider now. If this one gets the turn back, it starts from the server's position.
    at.current = null;
    setRestored(false);
    cache.removeQueries({ queryKey: ["rider", id] });
  });
  const driver = useRef(driving);
  driver.current = driving;

  // Another rider signed in, or none: start over.
  useEffect(() => {
    at.current = null;
    setPos(null);
    setOnline(false);
    setRestored(false);
    setLastPing(null);
    if (!id) return setSimulated(false);
    const read = () => {
      const s = readSaved(id);
      setSimulated(s?.source === "sim");
      if (s && !driver.current) setSettings({ source: s.source, speedKmh: s.speedKmh, fast: s.fast });
    };
    read();
    window.addEventListener("storage", read);
    return () => window.removeEventListener("storage", read);
  }, [id]);

  const profile = useQuery({
    queryKey: ["rider", id],
    queryFn: () => api(`/api/riders/${id}`, { token }),
    enabled: !!id && (onPage || (driving && simulated)),
    refetchInterval: (q) => (onPage || q.state.data?.active_orders?.length ? 3000 : 15_000),
    refetchIntervalInBackground: true,
  });
  const p = id ? profile.data : undefined;
  const orders: any[] = p?.active_orders ?? [];
  const busy = orders.length > 0;

  // Start from the last stored position, else the city centre. The tab that moves the rider restores the server's
  // availability once: re-applying it on every refetch could undo a switch the rider just made. Others follow it.
  useEffect(() => {
    if (!p) return;
    if (!driver.current || !at.current) place(p.location ? { lat: p.location.lat, lng: p.location.lng } : BENGALURU);
    if (!driver.current && p.location) setLastPing({ at: new Date(p.location.last_seen).getTime(), ok: true });
    if (!driver.current || !restored) setOnline(p.availability === "ONLINE" && (p.online || p.active_orders.length > 0));
    setRestored(true); // in the same update as `online`: the switch unlocks only with the saved state in place
  }, [p, restored]);

  useEffect(() => {
    if (!id || !onPage || !restored || !driving) return;
    if (online) localStorage.setItem(KEY, JSON.stringify({ rider: id, source, speedKmh, fast }));
    else localStorage.removeItem(KEY);
    setSimulated(online && source === "sim");
  }, [id, onPage, restored, driving, online, source, speedKmh, fast]);

  // Next planned stops, first one first. Kept between clock ticks: a new list makes the map upload its pins again.
  const stops = useMemo<Stop[]>(() => {
    const active: any[] = p?.active_orders ?? [];
    const planned = ((p?.route?.stops ?? []) as Stop[]).filter((s) => active.some((o) => o.id === s.order_id));
    return planned.length ? planned : active.map((o) => (o.status === "PICKED_UP" ? { kind: "DROPOFF", ...o.dropoff, order_id: o.id } : { kind: "PICKUP", ...o.pickup, order_id: o.id }));
  }, [p?.active_orders, p?.route]);
  const target = stops[0] ?? null;

  // Off the rider page there is nobody to answer offers: only a delivery under way goes on.
  const active = driving && online && (onPage || (busy && source === "sim"));

  // The road path to the next stop, refreshed now and then in case the rider leaves it.
  const nav = useQuery<{ path: Route | null }>({
    queryKey: ["navigation", id, target?.order_id, target?.kind],
    queryFn: () => api(`/api/riders/${id}/navigation`, { token }),
    enabled: !!id && online && !!target && (onPage || active),
    refetchInterval: 15_000,
    refetchIntervalInBackground: true,
  });
  const path = target ? nav.data?.path ?? null : null;
  const goal = useRef({ target, path, known: false });
  goal.current = { target, path, known: !nav.isPending };

  // Device GPS.
  useEffect(() => {
    if (!active || source !== "gps") return;
    const simulate = () => setSettings((s) => ({ ...s, source: "sim" }));
    if (!("geolocation" in navigator)) {
      notify.error("This browser can't share your location");
      simulate();
      return;
    }
    const w = navigator.geolocation.watchPosition(
      (g) => place({ lat: g.coords.latitude, lng: g.coords.longitude }),
      (err) => { notify.error(`Location is not available: ${err.message}`); simulate(); },
      { enableHighAccuracy: true, maximumAge: 2000 },
    );
    return () => navigator.geolocation.clearWatch(w);
  }, [active, source, notify]);

  // Simulated ride along the path. By the time that passed, not by the number of ticks: a late tick
  // takes a longer step, so the rider keeps the chosen speed.
  useEffect(() => {
    if (!active || source !== "sim") return;
    let last = performance.now();
    return every(STEP_MS, () => {
      const now = performance.now(), seconds = (now - last) / 1000;
      last = now;
      const { target, path, known } = goal.current;
      if (at.current && target && known) place(advance(at.current, target, path, (speedKmh / 3.6) * (fast ? FAST_FORWARD : 1) * seconds));
    });
  }, [active, source, speedKmh, fast]);

  // Location pings to the API every 5 s.
  const watch = useRef({ onPage, busy, source });
  watch.current = { onPage, busy, source };
  useEffect(() => {
    if (!active) return;
    let sent: { p: P; t: number } | null = null, idleSince: number | null = null;
    const send = async () => {
      const cur = at.current, t = performance.now();
      if (!cur) return;
      const { onPage, busy, source } = watch.current, { target } = goal.current;
      const riding = source === "sim" ? !!target && haversine(cur, target) > ARRIVED_M : busy;
      idleSince = riding || (onPage && !document.hidden) ? null : idleSince ?? t;
      if (idleSince !== null && t - idleSince > IDLE_MS) return;
      const moved = sent ? haversine(sent.p, cur) : 0;
      const speed = sent ? moved / ((t - sent.t) / 1000) : 0;
      // A jump is not a ride: GPS took over, or the computer slept. Its position counts; as a speed the API would refuse it.
      const ridden = sent && moved > 2 && speed <= MAX_SPEED ? { heading: Math.round(bearing(sent.p, cur)), speed } : {};
      try {
        await api(`/api/riders/${id}/location`, {
          token,
          body: { lat: cur.lat, lng: cur.lng, recorded_at: new Date().toISOString(), ...ridden },
        });
        sent = { p: cur, t };
        setLastPing({ at: Date.now(), ok: true });
      } catch (e) {
        setLastPing({ at: Date.now(), ok: false, code: (e as ApiError).code });
      }
    };
    void send();
    return every(PING_MS, () => void send());
  }, [active, id, token]);

  return { online, setOnline, restored, settings, setSettings, pos, lastPing, profile, p, orders, stops, path };
}

/** Whether this tab moves the rider. The rider page takes over from any other tab, and one of them goes on when it closes. */
function useDriver(id: string | null, first: boolean, onLost: () => void) {
  const [mine, setMine] = useState(false);
  const [turn, setTurn] = useState(0);
  const now = useRef(mine);
  now.current = mine;
  const lost = useRef(onLost);
  lost.current = onLost;

  useEffect(() => {
    if (!first) return;
    const seen = () => { if (!document.hidden && !now.current) setTurn((t) => t + 1); };
    document.addEventListener("visibilitychange", seen);
    return () => document.removeEventListener("visibilitychange", seen);
  }, [first]);

  useEffect(() => {
    if (!id) return;
    if (!navigator.locks) {
      setMine(first); // plain http: only the rider page itself
      return () => setMine(false);
    }
    let over = false, release = () => {};
    const take = (steal: boolean): Promise<void> => navigator.locks
      .request(`tomato.ride.${id}`, { steal }, () => {
        if (over) return;
        setMine(true);
        return new Promise<void>((done) => { release = done; });
      })
      .catch(() => undefined) // another tab took over
      .then(() => {
        if (over) return;
        setMine(false);
        lost.current();
        return take(false);
      });
    void take(first);
    return () => {
      over = true;
      setMine(false);
      release();
    };
  }, [id, first, turn]);
  return mine;
}

const RideContext = createContext<ReturnType<typeof useRideState> | null>(null);

export function RideProvider({ children }: { children: ReactNode }) {
  return <RideContext.Provider value={useRideState()}>{children}</RideContext.Provider>;
}

export function useRide() {
  const r = useContext(RideContext);
  if (!r) throw new Error("RideProvider missing");
  return r;
}
