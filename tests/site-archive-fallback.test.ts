import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/supabase", () => ({ getSupabaseAdmin: () => ({ from: () => ({ insert: async () => ({ error: null }) }) }) }));
vi.mock("@/lib/wayback-cooldown", () => ({ readSharedWaybackCooldown: async () => 0, writeSharedWaybackCooldown: async () => undefined }));
vi.mock("@/lib/wayback-cache", () => ({ getCachedSnapshot: async () => null, putCachedSnapshot: async () => undefined }));

import { readCompanySite } from "@/lib/scout";
import { archiveMonthLabel } from "@/lib/archive-label";

// A company whose live site refuses cloud servers, with archived copies at these times.
const NOW = new Date("2026-12-04T13:00:00Z");
let liveWorks = false;
let snapshots: Record<string, string> = {};
const requested: string[] = [];

const page = (body: string) =>
  `<html><body><h1>AcmeFreight</h1><p>${body}</p><p>${"AcmeFreight runs transport, warehouse and freight management for carriers and couriers across Australia. ".repeat(12)}</p></body></html>`;

beforeEach(() => {
  liveWorks = false;
  snapshots = {};
  requested.length = 0;
  vi.stubGlobal("fetch", async (input: string | URL) => {
    const url = String(input);
    requested.push(url);
    const html = (body: string, status = 200) => new Response(body, { status, headers: { "content-type": "text/html" } });
    const json = (value: unknown) => new Response(JSON.stringify(value), { status: 200, headers: { "content-type": "application/json" } });

    if (url.startsWith("https://archive.org/wayback/available")) {
      const newest = Object.keys(snapshots).sort().at(-1);
      return json({ archived_snapshots: newest ? { closest: { available: true, timestamp: newest, url: `http://web.archive.org/web/${newest}/https://acmefreight.com/` } } : {} });
    }
    if (url.startsWith("https://web.archive.org/cdx/")) {
      const rows = Object.keys(snapshots).sort().map((ts) => [ts, "https://acmefreight.com/"]);
      return json(rows.length ? [["timestamp", "original"], ...rows] : []);
    }
    const playback = url.match(/web\.archive\.org\/web\/(\d{14})id_\//);
    if (playback) {
      const body = snapshots[playback[1]];
      return body ? html(body) : html("not archived", 404);
    }
    if (url.startsWith("https://r.jina.ai/")) return new Response('{"code":403,"message":"blocked"}', { status: 403 });
    if (/acmefreight\.com/.test(url)) return liveWorks ? html(page("Live site.")) : html("Forbidden", 403);
    return html("", 404);
  });
});

describe("reading a company's site for sourcing", () => {
  it("uses the live site when it can be read, without touching the archive", async () => {
    liveWorks = true;
    const site = await readCompanySite("acmefreight.com", { now: NOW });
    expect(site.source).toBe("live");
    expect(site.text).toContain("AcmeFreight");
    expect(requested.some((u) => u.includes("archive.org"))).toBe(false);
  });

  it("falls back to the newest archived copy when the live site blocks the server", async () => {
    snapshots = { "20240310000000": page("Older copy."), "20251120000000": page("Newest copy.") };
    const site = await readCompanySite("acmefreight.com", { now: NOW });
    expect(site.source).toBe("archive");
    expect(site.archivedAt).toBe("20251120000000");
    expect(site.text).toContain("Newest copy.");
    expect(archiveMonthLabel(site.archivedAt!)).toBe("Nov 2025");
  }, 60_000);

  it("skips an unusable newest copy and takes the next newest", async () => {
    snapshots = { "20240310000000": page("Older copy."), "20251120000000": "<html><body>Loading…</body></html>" };
    const site = await readCompanySite("acmefreight.com", { now: NOW });
    expect(site.source).toBe("archive");
    expect(site.archivedAt).toBe("20240310000000");
    expect(site.text).toContain("Older copy.");
  }, 60_000);

  it("won't use a copy older than 3 years: the run fails with a clear message instead", async () => {
    snapshots = { "20220601000000": page("Ancient copy.") };
    const site = await readCompanySite("acmefreight.com", { now: NOW });
    expect(site.source).toBe("live");
    expect(site.text).toBe("");
    expect(requested.some((u) => /web\/20220601000000id_/.test(u))).toBe(false);
  }, 60_000);
});
