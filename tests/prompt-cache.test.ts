import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/supabase", () => ({ getSupabaseAdmin: () => ({ from: () => ({ insert: async () => ({ error: null }) }) }) }));
vi.mock("@/lib/wayback-cooldown", () => ({ readSharedWaybackCooldown: async () => null, writeSharedWaybackCooldown: async () => undefined }));
vi.mock("@/lib/wayback-cache", () => ({ getCachedSnapshot: async () => null, putCachedSnapshot: async () => undefined }));

import { estimateTokens, hasCacheBreakpoint, mayLoopOnServerTool, minCacheTokens, withPromptCache } from "@/lib/prompt-cache";
import { cacheSavingUsd, cacheSummary, trackedCreate } from "@/lib/model-cost";
import { cacheLine } from "@/lib/cache-line";
import { searchFoundingYearWeb } from "@/lib/scout";

const LONG = "Write like Seb. ".repeat(400); // ~6,400 chars, well over any 512 or 1,024 token minimum
const SHORT = "Answer JSON only.";
const search = (max_uses?: number, type = "web_search_20250305") => ({ type, name: "web_search", ...(max_uses === undefined ? {} : { max_uses }) });

/** Every word the model reads, in order, with the cache markers stripped. */
function promptText(p: Record<string, unknown>): string {
  const sys = p.system;
  const sysText = typeof sys === "string" ? sys : Array.isArray(sys) ? sys.map((b: { text?: string }) => b.text ?? "").join("") : "";
  const msgs = (p.messages as Array<{ role: string; content: unknown }>).map((m) =>
    typeof m.content === "string" ? `${m.role}:${m.content}` : `${m.role}:${(m.content as Array<{ text?: string }>).map((b) => b.text ?? "").join("")}`,
  );
  return [sysText, ...msgs, JSON.stringify((p.tools as unknown[] | undefined)?.map((t) => ({ ...(t as object), cache_control: undefined })) ?? [])].join("\n");
}

describe("minimum cacheable length per model (platform docs, Nov 2026)", () => {
  it("matches the docs' table", () => {
    expect(minCacheTokens("claude-sonnet-5-5")).toBe(512);
    expect(minCacheTokens("claude-haiku-5-5")).toBe(512);
    expect(minCacheTokens("claude-opus-5")).toBe(512);
    expect(minCacheTokens("claude-sonnet-5")).toBe(1024);
    expect(minCacheTokens("claude-sonnet-4-6")).toBe(1024);
    expect(minCacheTokens("claude-opus-4-7")).toBe(2048);
    expect(minCacheTokens("claude-haiku-4-5")).toBe(4096);
  });
  it("estimates on the high side", () => {
    expect(estimateTokens("x".repeat(3500))).toBe(1000);
  });
});

describe("system prompt", () => {
  it("leaves a short system prompt alone (too short to cache)", () => {
    const p = { model: "claude-sonnet-5-5", max_tokens: 100, system: SHORT, messages: [{ role: "user", content: "hi" }] };
    expect(withPromptCache(p)).toBe(p);
  });
  it("marks the end of a long system prompt, same text", () => {
    const p = { model: "claude-sonnet-5-5", max_tokens: 100, system: LONG, messages: [{ role: "user", content: "hi" }] };
    const out = withPromptCache(p) as Record<string, unknown>;
    expect(out.system).toEqual([{ type: "text", text: LONG, cache_control: { type: "ephemeral" } }]);
    expect(out.cache_control).toBeUndefined();
    expect(out.messages).toBe(p.messages);
    expect(promptText(out)).toBe(promptText(p));
  });
  it("marks the last block of a block-array system prompt", () => {
    const p = { model: "claude-sonnet-5-5", max_tokens: 100, system: [{ type: "text", text: LONG }, { type: "text", text: "Rules." }], messages: [{ role: "user", content: "hi" }] };
    const out = withPromptCache(p) as { system: Array<Record<string, unknown>> };
    expect(out.system[0].cache_control).toBeUndefined();
    expect(out.system[1].cache_control).toEqual({ type: "ephemeral" });
    expect(p.system[1]).not.toHaveProperty("cache_control"); // the caller's object is not mutated
  });
  it("respects each model's minimum: long for Sonnet 5.5, too short for Haiku 4.5", () => {
    const mid = "x".repeat(8000); // ~2,300 tokens
    expect(withPromptCache({ model: "claude-sonnet-5-5", system: mid, messages: [] })).not.toHaveProperty("system", mid);
    const haiku = { model: "claude-haiku-4-5", system: mid, messages: [] };
    expect(withPromptCache(haiku)).toBe(haiku);
  });
});

describe("web search", () => {
  it("turns caching on when the model may search more than once", () => {
    const p = { model: "claude-sonnet-5-5", max_tokens: 2400, tools: [search(4)], messages: [{ role: "user", content: "research Acme" }] };
    const out = withPromptCache(p) as Record<string, unknown>;
    expect(out.cache_control).toEqual({ type: "ephemeral" });
    expect(out.tools).toBe(p.tools);
    expect(promptText(out)).toBe(promptText(p));
  });
  it("counts an unlimited search tool, and newer tool versions, as possibly many searches", () => {
    expect(mayLoopOnServerTool({ tools: [search(undefined)] })).toBe(true);
    expect(mayLoopOnServerTool({ tools: [search(5, "web_search_20260209")] })).toBe(true);
    expect(mayLoopOnServerTool({ tools: [{ type: "code_execution_20250825", name: "code_execution" }] })).toBe(true);
  });
  it("leaves a single-search call alone: nothing to re-read, the write premium would only add cost", () => {
    const p = { model: "claude-haiku-5-5", max_tokens: 200, system: SHORT, tools: [search(1)], messages: [{ role: "user", content: "Company: Acme" }] };
    expect(withPromptCache(p)).toBe(p);
  });
  it("ignores ordinary (client) tools", () => {
    expect(mayLoopOnServerTool({ tools: [{ name: "lookup" }] })).toBe(false);
  });
});

describe("requests that already choose their breakpoints", () => {
  it("are returned untouched (Outreach check, group classifier)", () => {
    const outreach = {
      model: "claude-sonnet-5-5",
      system: [{ type: "text", text: LONG, cache_control: { type: "ephemeral" } }],
      tools: [search(1)],
      messages: [{ role: "user", content: "Company: Acme" }],
    };
    expect(hasCacheBreakpoint(outreach)).toBe(true);
    expect(withPromptCache(outreach)).toBe(outreach);
    const topLevel = { model: "claude-sonnet-5-5", cache_control: { type: "ephemeral" }, system: LONG, messages: [] };
    expect(withPromptCache(topLevel)).toBe(topLevel);
    const inMessage = { model: "claude-sonnet-5-5", system: LONG, messages: [{ role: "user", content: [{ type: "text", text: "x", cache_control: { type: "ephemeral" } }] }] };
    expect(withPromptCache(inMessage)).toBe(inMessage);
  });
});

describe("wiring", () => {
  const reply = (stop: string) => ({ content: [{ type: "text", text: "1998" }], stop_reason: stop, usage: { input_tokens: 10, output_tokens: 5 } });

  it("trackedCreate sends the cached request, and its max_tokens retry reuses it", async () => {
    const sent: Array<Record<string, unknown>> = [];
    const replies = [reply("max_tokens"), reply("end_turn")];
    const client = { messages: { create: async (p: Record<string, unknown>) => { sent.push(p); return replies.shift(); } } };
    await trackedCreate(client as never, "inbox", { model: "claude-sonnet-5-5", max_tokens: 100, system: LONG, messages: [{ role: "user", content: "hi" }] });
    expect(sent).toHaveLength(2);
    for (const p of sent) expect((p.system as Array<Record<string, unknown>>)[0].cache_control).toEqual({ type: "ephemeral" });
    expect(sent[1].max_tokens).toBe(300);
  });

  it("Sourcing's web searches go out with caching on", async () => {
    const sent: Array<Record<string, unknown>> = [];
    const client = { messages: { create: async (p: Record<string, unknown>) => { sent.push(p); return reply("end_turn"); } } };
    expect(await searchFoundingYearWeb(client as never, "https://acme.com")).toBe(1998);
    expect(sent[0].cache_control).toEqual({ type: "ephemeral" });
  });
});

describe("Stats: what caching saved", () => {
  const row = (r: Partial<{ model: string; input_tokens: number; cache_read: number; cache_write: number }>) => ({
    model: "claude-sonnet-5-5", input_tokens: 0, output_tokens: 0, cache_read: 0, cache_write: 0, searches: 0, cost_usd: 0, ...r,
  });

  it("a cache read saves the gap to normal input; a write pays the premium (Sonnet 5.5: $2 in, $0.10 read, $2.50 write)", () => {
    expect(cacheSavingUsd(row({ cache_read: 1_000_000 }))).toBeCloseTo(1.9);
    expect(cacheSavingUsd(row({ cache_write: 1_000_000 }))).toBeCloseTo(-0.5);
    expect(cacheSavingUsd(row({ input_tokens: 5_000 }))).toBe(0);
  });

  it("a five-search research call: the re-reads it no longer pays for outweigh the writes", () => {
    // Prompt 1,500 tokens, five searches of ~8,000 tokens each (the docs' pattern: each result cached before the next step).
    const P = 1_500, R = 8_000;
    const writes = P + 5 * R;
    const reads = 5 * P + (0 + 1 + 2 + 3 + 4) * R;
    const uncachedInput = 6 * P + 15 * R;
    const saved = cacheSavingUsd(row({ cache_read: reads, cache_write: writes }));
    const uncachedCost = (uncachedInput * 2) / 1_000_000;
    expect(saved / uncachedCost).toBeGreaterThan(0.5);
  });

  it("summarises read share and net saving, ignoring Voyage rows", () => {
    const s = cacheSummary([row({ input_tokens: 1_000, cache_read: 3_000 }), { ...row({ input_tokens: 9_999_999 }), model: "voyage-4" }]);
    expect(s.readShare).toBeCloseTo(0.75);
    expect(s.savedUsd).toBeCloseTo((3_000 * 1.9) / 1_000_000);
  });

  it("shows one plain line, and nothing before caching has done anything", () => {
    expect(cacheLine({ readShare: 0.614, savedUsd: 4.2 })).toBe("Prompt cache: 61% of input re-read from cache, saved $4.20");
    expect(cacheLine({ readShare: 0.02, savedUsd: -0.03 })).toBe("Prompt cache: 2% of input re-read from cache, cost $0.03 extra");
    expect(cacheLine({ readShare: 0, savedUsd: 0 })).toBeNull();
    expect(cacheLine(undefined)).toBeNull();
  });
});
