// Catch-up for reconnects sent before Dec 2026 with nothing in Salesforce.
import { describe, expect, it } from "vitest";
import { backfillCandidates, planBackfill, torontoDate } from "@/lib/rce-backfill";
import type { WeeklyOutreachItem } from "@/lib/weekly-outreach";

const meta = (m: Record<string, unknown>) => JSON.stringify({ weeklyOutreachMetadata: true, recipients: [], ...m });
const row = (over: Partial<WeeklyOutreachItem>): WeeklyOutreachItem =>
  ({
    id: "r1",
    week_start: "2026-12-07",
    outreach_type: "RCE",
    sf_account_id: "001JQ000014ouw2YAA",
    account_name: "Raptor Integration",
    source: "manual",
    status: "sent",
    source_reference: meta({ rceFirstSentAt: "2026-12-09T15:19:00Z", replySubject: "Valstone / Raptor Integration catch up", recipients: [{ name: "Tim", email: "tim@raptor.example" }] }),
    draft: "Hi Tim,",
    updated_at: "2026-12-09T15:19:05Z",
    ...over,
  }) as WeeklyOutreachItem;

describe("which rows need catching up", () => {
  it("takes a hand-added RCE that was sent", () => {
    const [c] = backfillCandidates([row({})]);
    expect(c).toMatchObject({ sentOn: "2026-12-09", sentOnGuessed: false, email: "tim@raptor.example", subject: "Valstone / Raptor Integration catch up" });
  });
  it("skips Open Tasks rows, takeovers, unsent rows, E1s and rows already logged", () => {
    expect(backfillCandidates([
      row({ source: "tasks" }),
      row({ source_reference: meta({ takeover: { colleagueName: "Dan" } }) }),
      row({ status: "draft_ready" }),
      row({ outreach_type: "E1" as WeeklyOutreachItem["outreach_type"] }),
      row({ source_reference: meta({ salesforceLoggedAt: "2026-12-09T16:00:00Z" }) }),
    ])).toEqual([]);
  });
  it("dates in Toronto time, not UTC", () => {
    expect(torontoDate("2026-12-10T02:30:00Z")).toBe("2026-12-09");
  });
  it("guesses from the last update inside that week when no send time was stored", () => {
    const [c] = backfillCandidates([row({ week_start: "2026-11-09", source_reference: "Typed in", updated_at: "2026-11-11T18:00:00Z" })]);
    expect(c).toMatchObject({ sentOn: "2026-11-11", sentOnGuessed: true });
    const [d] = backfillCandidates([row({ week_start: "2026-11-09", source_reference: "Typed in", updated_at: "2026-12-01T18:00:00Z" })]);
    expect(d.sentOn).toBe("2026-11-09");
  });
});

describe("what gets written", () => {
  const [c] = backfillCandidates([row({})]);
  it("both tasks when Salesforce has neither", () => {
    expect(planBackfill([c], [], [])[0]).toMatchObject({ createCompleted: true, createOpen: true });
  });
  it("no completed task when an RCE was logged within 3 days of the send (15 vs 18 char ids)", () => {
    const [p] = planBackfill([c], [{ AccountId: "001JQ000014ouw2", ActivityDate: "2026-12-10", Subject: "Email", Subject_Type__c: "RCE1" }], []);
    expect(p).toMatchObject({ createCompleted: false, existingCompletedOn: "2026-12-10" });
  });
  it("other closed tasks, or an RCE weeks away, do not count", () => {
    const [p] = planBackfill([c], [
      { AccountId: c.accountId, ActivityDate: "2026-12-09", Subject: "Call", Subject_Type__c: "Call" },
      { AccountId: c.accountId, ActivityDate: "2026-11-20", Subject: "RCE", Subject_Type__c: "RCE1" },
    ], []);
    expect(p.createCompleted).toBe(true);
  });
  it("no follow-up when Seb already has an open task on the account", () => {
    expect(planBackfill([c], [], [c.accountId])[0]).toMatchObject({ hasOpenTask: true, createOpen: false });
  });
  it("one follow-up per account even if it was RCE'd twice", () => {
    const plan = planBackfill([c, { ...c, id: "r2", sentOn: "2026-11-25" }], [], []);
    expect(plan.map((p) => p.createOpen)).toEqual([true, false]);
  });
});
