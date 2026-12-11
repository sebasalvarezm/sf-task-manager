// Send queue: check an address before adding it as a contact. Nothing is saved.
import { beforeEach, describe, expect, it, vi } from "vitest";

const verified: string[] = [];
vi.mock("@/lib/auth", () => ({ isAuthenticated: async () => true }));
vi.mock("@/lib/email-verify", () => ({
  isVerifyConfigured: () => true,
  verifyEmail: async (email: string) => {
    verified.push(email);
    return { result: email.startsWith("jane.doe") ? "valid" : "invalid", reason: null, raw: null };
  },
}));
const addContactAndUse = vi.fn();
const updateSend = vi.fn();
vi.mock("@/lib/e1-sends", () => ({ addContactAndUse, updateSend, GROUP_SEQUENCE_NAMES: {}, normalizeSequenceName: (s: string) => s }));
vi.mock("@/lib/jobs", () => ({}));
vi.mock("@/lib/inngest/client", () => ({ inngest: {} }));
vi.mock("@/lib/supabase", () => ({ getSupabaseAdmin: () => ({}) }));
vi.mock("@/lib/outreach", () => ({}));
vi.mock("@/lib/weekly-outreach", () => ({ currentWeekStart: () => "2026-12-07" }));
vi.mock("@/lib/token-manager", () => ({}));
vi.mock("@/lib/draft-learning", () => ({}));

const { POST } = await import("@/app/api/send/route");
const call = (body: Record<string, unknown>) =>
  POST(new Request("http://x/api/send", { method: "POST", body: JSON.stringify(body) }) as never);

beforeEach(() => {
  verified.length = 0;
  addContactAndUse.mockReset();
  updateSend.mockReset();
});

describe("check_email", () => {
  it("returns the verdict for a good address and saves nothing", async () => {
    const res = await call({ action: "check_email", email: " Jane.Doe@SourceDay.com " });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ email: "jane.doe@sourceday.com", result: "valid", reason: null });
    expect(verified).toEqual(["jane.doe@sourceday.com"]);
    expect(addContactAndUse).not.toHaveBeenCalled();
    expect(updateSend).not.toHaveBeenCalled();
  });
  it("reports a bad guess", async () => {
    const res = await call({ action: "check_email", email: "jdoe@sourceday.com" });
    expect((await res.json()).result).toBe("invalid");
  });
  it("refuses something that is not an email, without paying for a check", async () => {
    const res = await call({ action: "check_email", email: "jane doe" });
    expect(res.status).toBe(400);
    expect(verified).toEqual([]);
  });
});
