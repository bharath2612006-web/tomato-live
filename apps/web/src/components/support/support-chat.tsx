"use client";

import { Bot, Loader2, SendHorizontal, Wrench } from "lucide-react";
import { useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { api, type ApiError } from "@/lib/api";
import { cn } from "@/lib/utils";

type Msg = { role: "user" | "assistant"; text: string; mode?: string; tools?: string[]; fallback?: string; error?: boolean };

export const SUGGESTED = ["Where is my order?", "Why is it late?", "Has my payment succeeded?", "When will it arrive?", "Can I cancel my order?"];

/** Talks to POST /api/support/ask. Answers come only from server-side tools over real order data. */
export function SupportChat({ token, orderId, className, compact = false }: { token: string; orderId?: string; className?: string; compact?: boolean }) {
  const [msgs, setMsgs] = useState<Msg[]>([]);
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const end = useRef<HTMLDivElement>(null);

  async function ask(q: string) {
    if (!q.trim() || busy) return;
    setMsgs((m) => [...m, { role: "user", text: q }]);
    setText("");
    setBusy(true);
    try {
      const r = await api("/api/support/ask", { token, body: { question: q, ...(orderId ? { order_id: orderId } : {}) } });
      setMsgs((m) => [...m, { role: "assistant", text: r.answer, mode: r.mode, tools: r.tool_calls?.map((t: any) => t.name), fallback: r.fallback_reason }]);
    } catch (e) {
      setMsgs((m) => [...m, { role: "assistant", text: (e as ApiError).message, error: true }]);
    } finally {
      setBusy(false);
      setTimeout(() => end.current?.scrollIntoView({ behavior: "smooth", block: "nearest" }), 50);
    }
  }

  return (
    <div className={cn("flex min-h-0 flex-col", className)}>
      <div className={cn("min-h-0 flex-1 space-y-3 overflow-y-auto scrollbar-thin p-3", compact ? "max-h-72" : "")} aria-live="polite">
        {msgs.length === 0 && (
          <div className="space-y-2">
            <p className="text-sm text-muted-foreground">Ask about this order. Answers are built from live order, payment, dispatch and location data — never guessed.</p>
            <div className="flex flex-wrap gap-1.5">
              {SUGGESTED.map((s) => (
                <button key={s} onClick={() => ask(s)} className="rounded-full border bg-card px-2.5 py-1 text-xs hover:bg-muted">{s}</button>
              ))}
            </div>
          </div>
        )}
        {msgs.map((m, i) =>
          m.role === "user" ? (
            <div key={i} className="ml-auto w-fit max-w-[85%] rounded-2xl rounded-br-sm bg-foreground px-3 py-2 text-sm text-background">{m.text}</div>
          ) : (
            <div key={i} className="max-w-[92%] space-y-1.5">
              <div className={cn("whitespace-pre-line rounded-2xl rounded-bl-sm border bg-card px-3 py-2 text-sm", m.error && "border-destructive/40 text-destructive")}>{m.text}</div>
              {m.mode && (
                <div className="flex flex-wrap items-center gap-1 text-[11px] text-muted-foreground">
                  <span className={cn("inline-flex items-center gap-1 rounded px-1.5 py-0.5 font-medium", m.mode === "llm" ? "bg-info-soft text-info" : "bg-muted")}>
                    <Bot className="size-3" /> {m.mode === "llm" ? "LLM · tool-grounded" : "Deterministic fallback"}
                  </span>
                  {m.tools?.map((t) => (
                    <span key={t} className="inline-flex items-center gap-1 rounded bg-muted px-1.5 py-0.5 font-mono"><Wrench className="size-2.5" />{t}</span>
                  ))}
                </div>
              )}
              {m.fallback && <p className="text-[11px] text-muted-foreground">Fallback reason: {m.fallback}</p>}
            </div>
          ),
        )}
        {busy && <div className="flex items-center gap-2 text-xs text-muted-foreground"><Loader2 className="size-3.5 animate-spin" /> Checking order data…</div>}
        <div ref={end} />
      </div>
      <form onSubmit={(e) => { e.preventDefault(); void ask(text); }} className="flex items-center gap-2 border-t p-2">
        <label htmlFor="support-q" className="sr-only">Ask support</label>
        <input id="support-q" value={text} onChange={(e) => setText(e.target.value)} placeholder="Ask about your order…" maxLength={500} className="h-9 min-w-0 flex-1 rounded-lg border bg-background px-3 text-sm outline-none focus-visible:ring-3 focus-visible:ring-ring/40" />
        <Button type="submit" size="icon-lg" disabled={busy || !text.trim()} aria-label="Send question"><SendHorizontal className="size-4" /></Button>
      </form>
    </div>
  );
}
