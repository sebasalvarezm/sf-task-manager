/**
 * Prompt caching, applied to every model call in one place.
 *
 * How it works (Anthropic docs, checked Nov 30, 2026): the API can remember
 * the start of a prompt for 5 minutes. Re-reading a remembered part costs a
 * tenth of normal input (a twentieth on Sonnet and Opus 5.5); writing it the
 * first time costs 25% extra. The model sees exactly the same prompt either
 * way, so answers do not change. Only the bill does.
 *
 * Two places pay off here:
 *
 * 1. Web search calls that may search more than once. Every search adds its
 *    results to the prompt, and the model re-reads the whole growing prompt
 *    before the next search. Without caching, each re-read is billed at full
 *    price; with caching on, the API remembers each batch of results as it
 *    goes. Turning it on is one top-level field. With a single search there is
 *    nothing to re-read, so the 25% write premium would only add cost: those
 *    calls are left alone.
 *
 * 2. A long fixed system prompt (Inbox, Call prep, Send queue review, InMail)
 *    sent many times within a few minutes. Marking its end lets every call
 *    after the first re-read it cheaply. Prompts shorter than the model's
 *    minimum cannot be cached at all, so they are left alone.
 *
 * A request that already marks something (the Outreach check, the group
 * classifier) is returned untouched: whoever wrote it chose its breakpoints.
 *
 * Nothing here changes a word of the prompt. A system string becomes one text
 * block with the same text, which the API treats as identical.
 */

type Block = { type?: string; text?: string; cache_control?: unknown };
type Tool = { type?: string; name?: string; max_uses?: number | null; cache_control?: unknown };
type Message = { role?: string; content?: unknown };
type CacheableParams = {
  model?: string;
  system?: string | Block[] | null;
  tools?: Tool[] | null;
  messages?: Message[];
  cache_control?: unknown;
};

const EPHEMERAL = { type: "ephemeral" } as const;

/**
 * Shortest prompt each model will cache, in tokens. Shorter prompts are
 * processed normally, with no error and no charge for the attempt.
 */
export function minCacheTokens(model: string): number {
  const m = model.toLowerCase();
  if (/haiku-4|opus-4-[56]/.test(m)) return 4096;
  if (/opus-4-7|mythos-preview/.test(m)) return 2048;
  if (/sonnet-5-5|opus-5|haiku-5|fable|mythos/.test(m)) return 512;
  return 1024;
}

/** Rough token count. Errs high: a prompt marked just under the minimum is simply not cached, at no cost. */
export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 3.5);
}

function systemText(system: CacheableParams["system"]): string {
  if (!system) return "";
  if (typeof system === "string") return system;
  return system.map((b) => (typeof b?.text === "string" ? b.text : "")).join("");
}

function marked(x: unknown): boolean {
  return !!x && typeof x === "object" && (x as { cache_control?: unknown }).cache_control != null;
}

/** Does the request already choose its own cache breakpoints anywhere? */
export function hasCacheBreakpoint(params: CacheableParams): boolean {
  if (params.cache_control != null) return true;
  if (Array.isArray(params.system) && params.system.some(marked)) return true;
  if (Array.isArray(params.tools) && params.tools.some(marked)) return true;
  for (const m of params.messages ?? []) {
    if (Array.isArray(m?.content) && (m.content as unknown[]).some(marked)) return true;
  }
  return false;
}

const SERVER_TOOL = /^(web_search|web_fetch|code_execution)_/;

/**
 * True when a server tool may run more than once in this call: web search or
 * fetch with no limit or a limit of 2+, or code execution. Those are the calls
 * whose growing prompt gets re-read between steps.
 */
export function mayLoopOnServerTool(params: CacheableParams): boolean {
  return (params.tools ?? []).some((t) => {
    if (!t || typeof t.type !== "string" || !SERVER_TOOL.test(t.type)) return false;
    if (t.type.startsWith("code_execution_")) return true;
    return t.max_uses == null || t.max_uses >= 2;
  });
}

/** The same request with caching turned on where it saves money. Never edits prompt text. */
export function withPromptCache<T extends object>(params: T): T {
  const p = params as CacheableParams;
  if (hasCacheBreakpoint(p)) return params;

  let out = params as T & CacheableParams;
  const system = p.system;
  if (system && estimateTokens(systemText(system)) >= minCacheTokens(String(p.model ?? ""))) {
    if (typeof system === "string") {
      out = { ...out, system: [{ type: "text", text: system, cache_control: EPHEMERAL }] };
    } else if (Array.isArray(system) && system.length > 0) {
      const blocks = system.slice();
      blocks[blocks.length - 1] = { ...blocks[blocks.length - 1], cache_control: EPHEMERAL };
      out = { ...out, system: blocks };
    }
  }
  // Top-level field: the API places the breakpoint on the last block itself
  // and, during the call, on each search result before the next search.
  if (mayLoopOnServerTool(p)) out = { ...out, cache_control: EPHEMERAL };
  return out as T;
}
