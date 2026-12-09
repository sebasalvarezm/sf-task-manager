// Octane, Dec 2026: E1 went out Dec 4 from the Send queue, but the Outreach
// pool was last rebuilt Nov 23, so it still showed "last contacted Sep 16"
// and offered the account again.
import { describe, expect, it } from "vitest";
import { collectAppTouches, overlayAppTouches } from "@/lib/outreach-app-touches";

const today = "2026-12-09";
const octane = { sf_account_id: "001JQ000014otsSYAQ", last_e1_at: "2026-09-16", last_e1_by: "Sebastian Alvarez", rule_status: "eligible", rule_reason: "Nothing in the last 60 days.", eligible_on: null, send_count: 4 };
const send = (over: Record<string, unknown>) => ({ sf_account_id: "001JQ000014otsSYAQ", status: "scheduled", scheduled_for: "2026-12-04T12:10:00Z", approved_at: "2026-12-03T20:16:48Z", week_start: "2026-11-30", weekly_outreach_id: "w1", ...over });

describe("what counts as the app touching an account", () => {
  it("a scheduled send whose date has passed went out, even if its status still says scheduled", () => {
    expect(collectAppTouches([send({})], [], today)).toEqual([{ accountId: octane.sf_account_id, kind: "sent", date: "2026-12-04" }]);
  });
  it("a send due later is scheduled; one still in review is queued; rejected ones do not count", () => {
    const touches = collectAppTouches([
      send({ scheduled_for: "2026-12-10T22:00:00Z" }),
      send({ status: "review", scheduled_for: null, week_start: "2026-12-07", weekly_outreach_id: "w2" }),
      send({ status: "rejected", weekly_outreach_id: "w3" }),
    ], [], today);
    expect(touches.map((t) => t.kind)).toEqual(["scheduled", "queued"]);
  });
  it("a Weekly Outreach E1 not yet in the Send queue is planned; rejected in the queue means not planned", () => {
    const touches = collectAppTouches([send({ status: "rejected", weekly_outreach_id: "w3" })], [
      { id: "w9", sf_account_id: "001A", week_start: "2026-12-07", outreach_type: "E1" },
      { id: "w3", sf_account_id: "001B", week_start: "2026-12-07", outreach_type: "E1" },
      { id: "w8", sf_account_id: "001C", week_start: "2026-12-07", outreach_type: "RCE" },
    ], today);
    expect(touches).toEqual([{ accountId: "001A", kind: "planned", date: "2026-12-07" }]);
  });
});

describe("the list", () => {
  it("holds Octane back and shows the real last contact", () => {
    const [row] = overlayAppTouches([octane], collectAppTouches([send({})], [], today), today, 35);
    expect(row).toMatchObject({ rule_status: "wait", last_e1_at: "2026-12-04", last_e1_by: null, eligible_on: "2027-01-08", send_count: 5 });
    expect(row.rule_reason).toBe("E1 went out Dec 4 from the Send queue. Check again Jan 8.");
  });
  it("leaves it alone once Salesforce shows that E1", () => {
    const [row] = overlayAppTouches([{ ...octane, last_e1_at: "2026-12-04" }], collectAppTouches([send({})], [], today), today, 35);
    expect(row.rule_status).toBe("eligible");
  });
  it("ignores touches older than the in-flight window and rows the rule already holds back", () => {
    const old = collectAppTouches([send({ scheduled_for: "2026-10-20T12:00:00Z", week_start: "2026-10-19" })], [], today);
    expect(overlayAppTouches([octane], old, today, 35)[0].rule_status).toBe("eligible");
    const blocked = { ...octane, rule_status: "blocked", rule_reason: "Has an open RCE task" };
    expect(overlayAppTouches([blocked], collectAppTouches([send({})], [], today), today, 35)[0]).toEqual(blocked);
  });
  it("matches 15 and 18 character ids", () => {
    const touches = [{ accountId: "001JQ000014otsS", kind: "planned" as const, date: "2026-12-07" }];
    expect(overlayAppTouches([octane], touches, today, 35)[0].rule_reason).toBe("Already in Weekly Outreach for the week of Dec 7. Check again Jan 11.");
  });
});
