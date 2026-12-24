import { config } from '../../config';

/** Minimal OpenAI-compatible chat-completions client (works with OpenAI, Groq, OpenRouter, Ollama, vLLM...). */
export type ChatMessage =
  | { role: 'system' | 'user'; content: string }
  | { role: 'assistant'; content: string | null; tool_calls?: ToolCall[] }
  | { role: 'tool'; tool_call_id: string; content: string };
export type ToolCall = { id: string; type: 'function'; function: { name: string; arguments: string } };

export const llmEnabled = () => config.LLM_PROVIDER === 'openai' && (!!config.LLM_API_KEY || config.LLM_BASE_URL.includes('localhost') || config.LLM_BASE_URL.includes('11434'));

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
    const json: any = await res.json();
    const msg = json?.choices?.[0]?.message;
    if (!msg) throw new Error('LLM returned no message');
    return msg as { content: string | null; tool_calls?: ToolCall[] };
  } finally {
    clearTimeout(timer);
  }
}
