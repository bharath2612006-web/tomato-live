"use client";

import { useEffect, useRef, useState } from "react";
import { API_URL } from "./api";

export type SseStatus = "idle" | "connecting" | "open" | "reconnecting" | "closed" | "error";
export type SseMessage = { event: string; data: any; id?: string };

/**
 * Fetch-based Server-Sent Events: lets us send `Authorization: Bearer` instead
 * of putting a long-lived JWT in a URL (EventSource cannot set headers).
 * Reconnects with backoff and resumes with Last-Event-ID.
 */
export function useEventStream(
  path: string | null,
  token: string | null | undefined,
  onMessage: (m: SseMessage) => void,
  opts: { endOn?: string[] } = {},
) {
  const [status, setStatus] = useState<SseStatus>("idle");
  const handler = useRef(onMessage);
  handler.current = onMessage;
  const endOn = (opts.endOn ?? []).join(",");

  useEffect(() => {
    if (!path || !token) {
      setStatus("idle");
      return;
    }
    let stopped = false;
    let lastId: string | undefined;
    let attempt = 0;
    let ctrl: AbortController | null = null;
    const terminal = new Set(endOn ? endOn.split(",") : []);

    const run = async () => {
      while (!stopped) {
        ctrl = new AbortController();
        setStatus(attempt === 0 ? "connecting" : "reconnecting");
        let ended = false;
        try {
          const res = await fetch(`${API_URL}${path}`, {
            headers: { authorization: `Bearer ${token}`, accept: "text/event-stream", ...(lastId ? { "last-event-id": lastId } : {}) },
            signal: ctrl.signal,
            cache: "no-store",
          });
          if (res.status === 401 || res.status === 403 || res.status === 404) {
            setStatus("error");
            return;
          }
          if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}`);
          setStatus("open");
          attempt = 0;
          const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
          let buf = "";
          for (;;) {
            const { value, done } = await reader.read();
            if (done) break;
            buf += value;
            let idx: number;
            while ((idx = buf.indexOf("\n\n")) >= 0) {
              const block = buf.slice(0, idx);
              buf = buf.slice(idx + 2);
              let event = "message";
              let id: string | undefined;
              const data: string[] = [];
              for (const line of block.split("\n")) {
                if (line.startsWith("event:")) event = line.slice(6).trim();
                else if (line.startsWith("data:")) data.push(line.slice(5).trimStart());
                else if (line.startsWith("id:")) id = line.slice(3).trim();
              }
              if (!data.length) continue;
              if (id) lastId = id;
              let parsed: any = data.join("\n");
              try {
                parsed = JSON.parse(parsed);
              } catch {
                /* plain text */
              }
              handler.current({ event, data: parsed, id });
              if (terminal.has(event)) ended = true;
            }
          }
        } catch (e) {
          if (stopped) return;
        }
        if (stopped) return;
        if (ended) {
          setStatus("closed");
          return;
        }
        attempt++;
        setStatus("reconnecting");
        await new Promise((r) => setTimeout(r, Math.min(15_000, 1000 * 2 ** Math.min(attempt, 4))));
      }
    };
    void run();
    return () => {
      stopped = true;
      ctrl?.abort();
    };
  }, [path, token, endOn]);

  return status;
}
