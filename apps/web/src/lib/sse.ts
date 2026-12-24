"use client";

import { useEffect, useRef, useState } from "react";
import { API_URL, claims, currentToken } from "./api";

export type SseStatus = "idle" | "connecting" | "open" | "reconnecting" | "closed" | "error";
export type SseMessage = { event: string; data: any; id?: string };

/**
 * Fetch-based Server-Sent Events: lets us send `Authorization: Bearer` instead
 * of putting a long-lived JWT in a URL (EventSource cannot set headers).
 * Reconnects with backoff and resumes with Last-Event-ID. The server ends a stream when its access
 * token expires; the next connection uses a renewed one. Renewal itself never restarts the stream.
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
  const tokenRef = useRef(token);
  tokenRef.current = token;
  // Restart for a different user, not for a renewed token of the same one.
  const userId = token ? claims(token).sub : undefined;
  const endOn = (opts.endOn ?? []).join(",");

  useEffect(() => {
    if (!path || !userId) {
      setStatus("idle");
      return;
    }
    let stopped = false;
    let lastId: string | undefined;
    let attempt = 0;
    let rejected: string | undefined;
    let ctrl: AbortController | null = null;
    const terminal = new Set(endOn ? endOn.split(",") : []);

    const run = async () => {
      while (!stopped) {
        ctrl = new AbortController();
        setStatus(attempt === 0 ? "connecting" : "reconnecting");
        let ended = false;
        try {
          const bearer = tokenRef.current ? await currentToken(tokenRef.current, rejected) : null;
          if (stopped) return;
          if (!bearer) {
            setStatus("error");
            return;
          }
          const res = await fetch(`${API_URL}${path}`, {
            headers: { authorization: `Bearer ${bearer}`, accept: "text/event-stream", ...(lastId ? { "last-event-id": lastId } : {}) },
            signal: ctrl.signal,
            cache: "no-store",
          });
          if (res.status === 401 && rejected !== bearer) {
            rejected = bearer; // renew once, then retry at once
            continue;
          }
          if (res.status === 401 || res.status === 403 || res.status === 404) {
            setStatus("error");
            return;
          }
          if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}`);
          setStatus("open");
          attempt = 0;
          rejected = undefined;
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
              if (!data.length || event === "token_expired") continue;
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
        // Spread out, so that everyone who lost the same server does not come back in the same instant.
        await new Promise((r) => setTimeout(r, Math.min(15_000, 1000 * 2 ** Math.min(attempt, 4)) * (0.5 + Math.random() / 2)));
      }
    };
    void run();
    return () => {
      stopped = true;
      ctrl?.abort();
    };
  }, [path, userId, endOn]);

  return status;
}
