import { z } from 'zod';
import { config } from '../../config';
import { redis } from '../../lib/redis';

/** Minimal OpenAI-compatible chat-completions client (works with OpenAI, Groq, OpenRouter, Ollama, vLLM...). */
export type ChatMessage =
  | { role: 'system' | 'user'; content: string }
  | { role: 'assistant'; content: string | null; tool_calls?: ToolCall[] }
  | { role: 'tool'; tool_call_id: string; content: string };
export type ToolCall = { id: string; type: 'function'; function: { name: string; arguments: string } };

// Loose: some providers add fields to a tool call that they expect to get back.
const Reply = z.object({
  choices: z.array(z.object({
    message: z.looseObject({
      content: z.string().nullish(),
      tool_calls: z.array(z.looseObject({ id: z.string(), function: z.looseObject({ name: z.string(), arguments: z.string().default('{}') }) })).max(20).nullish(),
    }),
  })).min(1),
});

export const llmEnabled = () => config.LLM_PROVIDER === 'openai' && (!!config.LLM_API_KEY || config.LLM_BASE_URL.includes('localhost') || config.LLM_BASE_URL.includes('11434'));

/** Counts one question against the day's limit. Without the counter no money is spent: rules answer. */
export async function withinDailyLimit() {
  const key = `llm:questions:${new Date().toISOString().slice(0, 10)}`;
  try {
    const n = await redis.incr(key);
    if (n === 1) await redis.expire(key, 2 * 86_400);
    return n <= config.LLM_DAILY_LIMIT;
  } catch {
    return false;
  }
}

export async function chat(messages: ChatMessage[], tools: unknown[], timeoutMs: number) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(`${config.LLM_BASE_URL.replace(/\/$/, '')}/chat/completions`, {
      method: 'POST',
      signal: ctrl.signal,
      headers: { 'content-type': 'application/json', ...(config.LLM_API_KEY ? { authorization: `Bearer ${config.LLM_API_KEY}` } : {}) },
      body: JSON.stringify({ model: config.LLM_MODEL, messages, tools, tool_choice: 'auto', temperature: 0 }),
    });
    if (!res.ok) throw new Error(`LLM HTTP ${res.status}`);
    const reply = Reply.safeParse(await res.json().catch(() => undefined));
    if (!reply.success) throw new Error('LLM reply was malformed');
    const { content, tool_calls } = reply.data.choices[0]!.message;
    return { content: content ?? null, tool_calls: tool_calls?.map((t) => ({ ...t, type: 'function' }) as ToolCall) };
  } finally {
    clearTimeout(timer);
  }
}
