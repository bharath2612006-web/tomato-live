"use client";

import { ChatComposer, ChatLayout, ChatMessage, ChatMessageBubble, ChatMessageList, ChatMessageMetadata, ChatToolCalls } from "@astryxdesign/core/Chat";
import { Spinner } from "@astryxdesign/core/Spinner";
import { HStack, VStack } from "@astryxdesign/core/Stack";
import { Text } from "@astryxdesign/core/Text";
import { Token } from "@astryxdesign/core/Token";
import { useState } from "react";
import { api, type ApiError } from "@/lib/api";

type Msg = { role: "user" | "assistant"; text: string; mode?: string; tools?: string[]; error?: boolean };

const SUGGESTED = ["Where is my order?", "Why is it late?", "Has my payment succeeded?", "When will it arrive?", "Can I cancel my order?"];

/** Talks to POST /api/support/ask. Answers come only from server-side tools over real order data. */
export function SupportChat({ token, orderId }: { token: string; orderId?: string }) {
  const [msgs, setMsgs] = useState<Msg[]>([]);
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);

  async function ask(q: string) {
    if (!q.trim() || busy) return;
    setMsgs((m) => [...m, { role: "user", text: q }]);
    setText("");
    setBusy(true);
    try {
      const r = await api("/api/support/ask", { token, body: { question: q, ...(orderId ? { order_id: orderId } : {}) } });
      setMsgs((m) => [...m, { role: "assistant", text: r.answer, mode: r.mode, tools: r.tool_calls?.map((t: any) => t.name) }]);
    } catch (e) {
      setMsgs((m) => [...m, { role: "assistant", text: (e as ApiError).message, error: true }]);
    } finally {
      setBusy(false);
    }
  }

  const source = (m: Msg) =>
    m.error ? "Not answered" : m.mode === "llm" ? "Language model, checked against order data" : "Automatic answer from your order's records, without a language model";

  return (
    <ChatLayout
      density="compact"
      composer={<ChatComposer value={text} onChange={setText} onSubmit={(v) => void ask(v)} placeholder="Ask about your order" isDisabled={busy} />}
      emptyState={
        <VStack gap={3} padding={3}>
          <Text color="secondary">Answers come from your order, payment, dispatch and location records.</Text>
          <HStack gap={2} wrap="wrap">
            {SUGGESTED.map((s) => <Token key={s} label={s} onClick={() => void ask(s)} />)}
          </HStack>
        </VStack>
      }
    >
      {msgs.length > 0 && (
        <ChatMessageList density="compact">
          {msgs.map((m, i) => (
            <ChatMessage key={i} sender={m.role}>
              {m.tools && m.tools.length > 0 && <ChatToolCalls calls={m.tools.map((name) => ({ name, status: "complete" as const }))} />}
              <ChatMessageBubble metadata={m.role === "assistant" ? <ChatMessageMetadata footer={source(m)} /> : undefined}>{m.text}</ChatMessageBubble>
            </ChatMessage>
          ))}
          {busy && <Spinner size="sm" label="Checking order data" />}
        </ChatMessageList>
      )}
    </ChatLayout>
  );
}
