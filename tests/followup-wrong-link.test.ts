import { beforeEach, describe, expect, it, vi } from "vitest";

// Two rows linked the old way, exactly as they were on Dec 3, 2026.
const daysAgo = (n: number) => new Date(Date.now() - n * 86_400_000).toISOString();
type Row = { id: string; outreach_type: "RCE"; account_name: string; sf_account_id: string; website: string; draft: string; source_reference: string };
const meta = (m: Record<string, unknown>) => JSON.stringify({ weeklyOutreachMetadata: true, rceDraftEnabled: true, contextSource: "outlook", recipients: [], ...m });
let rows: Row[] = [];
const updates: Array<{ id: string; source_reference: string }> = [];

vi.mock("@/lib/auth", () => ({ isAdmin: async () => true }));
vi.mock("@/lib/draft-learning", () => ({ recordDraft: async () => undefined, recordFinal: async () => undefined }));
vi.mock("@/lib/sf-query", () => ({ sfQuery: async () => [] }));
vi.mock("@/lib/supabase", () => ({
  getSupabaseAdmin: () => ({
    from: (table: string) => ({
      select: () => ({ eq: (_c: string, id: string) => ({ single: async () => ({ data: rows.find((r) => r.id === id) ?? null, error: null }), maybeSingle: async () => ({ data: null, error: null }) }) }),
      update: (patch: { source_reference: string }) => ({
        eq: (_c: string, id: string) => {
          if (table === "weekly_outreach") {
            updates.push({ id, source_reference: patch.source_reference });
            const row = rows.find((r) => r.id === id);
            if (row) row.source_reference = patch.source_reference;
          }
          return { eq: () => ({ select: async () => ({ data: [{ key: "x" }] }) }), select: async () => ({ data: [] }) };
        },
      }),
      insert: async () => ({ error: null }),
    }),
  }),
}));
vi.mock("@/lib/salesforce-contacts", () => ({
  fetchContactsForAccounts: async (ids: string[]) => new Map(ids.map((id) => [id, id === "001FTM" ? [{ Email: "ashkan.shamili@ftm.cloud" }, { Email: "jim.vrtis@ftm.cloud" }] : []])),
}));
const me = "sebastian@valstonecorp.com";
const sentItems = [
  { id: "m-ftm", subject: "Re: Bistango Nov 11: Valstone", conversationId: "conv-ftm", sentDateTime: daysAgo(2.05), to: [{ name: "Ashkan Shamili", email: "ashkan.shamili@ftm.cloud" }, { name: "Jim Vrtis", email: "jim.vrtis@ftm.cloud" }], cc: [{ name: null, email: "bot@blockit.com" }] },
  { id: "m-uab", subject: "Re: Valstone & UAB-Online Reconnect", conversationId: "conv-uab", sentDateTime: daysAgo(2), to: [{ name: "Hans Bobeldijk", email: "hbobeldijk@uab-online.com" }], cc: [{ name: null, email: "bot@blockit.com" }] },
  { id: "m-pz", subject: "RE: Accepted: Valstone & PhaseZero Acquisition", conversationId: "conv-pz", sentDateTime: daysAgo(3), to: [{ name: "ChandraSekar, R", email: "rschandra@phasezero.ai" }], cc: [{ name: null, email: "bot@blockit.com" }] },
  { id: "m-esdat", subject: "Re: Valstone Intro", conversationId: "conv-esdat", sentDateTime: daysAgo(2.1), to: [{ name: "Warwick Wood", email: "warwickwood@escis.com" }], cc: [] },
];
vi.mock("@/lib/microsoft", async () => {
  const actual = await vi.importActual<typeof import("@/lib/microsoft")>("@/lib/microsoft");
  return {
    ...actual,
    getMailboxIdentities: async () => new Set([me]),
    listSentMessagesSince: async () => sentItems,
    fetchEmailThread: async (conversationId: string) => {
      const m = sentItems.find((x) => x.conversationId === conversationId)!;
      return [{ id: m.id, from: { name: "Sebastian Alvarez", email: me }, receivedDateTime: m.sentDateTime, bodyPreview: "" }];
    },
  };
});

import { POST } from "@/app/api/weekly-outreach/followup-rce/route";
const preview = async (id: string) => {
  const res = await POST(new Request("http://x", { method: "POST", body: JSON.stringify({ id, action: "preview" }) }));
  return { status: res.status, body: await res.json() };
};

beforeEach(() => {
  updates.length = 0;
  rows = [
    { id: "ftm", outreach_type: "RCE", account_name: "FTM", sf_account_id: "001FTM", website: "https://ftm.cloud", draft: "Hi Blockit,\n\n...", source_reference: meta({ manualSentAt: daysAgo(2), conversationId: "conv-uab", replySubject: "Re: Valstone & UAB-Online Reconnect", rceFirstSentAt: daysAgo(2), recipients: [{ name: "Hans Bobeldijk", email: "hbobeldijk@uab-online.com" }] }) },
    { id: "esdat", outreach_type: "RCE", account_name: "ESdat", sf_account_id: "001ESDAT", website: "esdat.net", draft: "Hi Warwick,\n\n...", source_reference: meta({ manualSentAt: daysAgo(3), conversationId: "conv-pz", replySubject: "RE: Accepted: Valstone & PhaseZero Acquisition", rceFirstSentAt: daysAgo(3), recipients: [{ name: "ChandraSekar, R", email: "rschandra@phasezero.ai" }] }) },
  ];
});

describe("opening the follow-up on a row linked to the wrong company", () => {
  it("FTM: relinks to the email sent to Ashkan and Jim, and says so", async () => {
    const { status, body } = await preview("ftm");
    expect(status).toBe(200);
    expect(body.recipients.map((r: { email: string }) => r.email)).toEqual(["ashkan.shamili@ftm.cloud", "jim.vrtis@ftm.cloud"]);
    expect(body.linkNote).toContain("Fixed a wrong link (it pointed at Hans Bobeldijk (hbobeldijk@uab-online.com))");
    expect(body.replyDetected).toBeNull();
    expect(body.body).toMatch(/^Hi Ashkan,/);
    const saved = JSON.parse(rows[0].source_reference);
    expect(saved.conversationId).toBe("conv-ftm");
    expect(saved.manualLinkVerified).toBe(true);
    // Opening it again does not re-check
    updates.length = 0;
    await preview("ftm");
    expect(updates).toHaveLength(0);
  });

  it("ESdat: Warwick isn't findable (other domain, not a contact), so it refuses instead of following up with Ram", async () => {
    const { status, body } = await preview("esdat");
    expect(status).toBe(409);
    expect(body.code).toBe("NOT_TRACKED");
    expect(body.wrongThread).toBe(true);
    expect(body.error).toContain("ChandraSekar, R (rschandra@phasezero.ai)");
    expect(JSON.parse(rows[1].source_reference).conversationId).toBe("conv-pz"); // nothing changed
  });

  it("a correct old link is accepted once and marked checked", async () => {
    rows[0].source_reference = meta({ manualSentAt: daysAgo(2), conversationId: "conv-ftm", replySubject: "Re: Bistango Nov 11: Valstone", rceFirstSentAt: daysAgo(2.05), recipients: [{ name: "Ashkan Shamili", email: "ashkan.shamili@ftm.cloud" }] });
    const { status } = await preview("ftm");
    expect(status).toBe(200);
    expect(JSON.parse(rows[0].source_reference).manualLinkVerified).toBe(true);
    expect(JSON.parse(rows[0].source_reference).conversationId).toBe("conv-ftm");
  });
});
