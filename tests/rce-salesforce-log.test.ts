// Every reconnect sent from Weekly Outreach is logged in Salesforce unless it
// came from Open Tasks. Before Dec 2026 only takeovers were, so an RCE typed
// in by hand (Raptor Integration) went out with nothing logged.
import { beforeEach, describe, expect, it, vi } from "vitest";

const calls: Array<{ path: string; method: string; payload: Record<string, unknown> }> = [];
let openTaskRows: Array<{ Id: string }> = [];
let failPaths: string[] = [];

vi.mock("@/lib/token-manager", () => ({ getValidCredentials: async () => ({ salesforce_user_id: "005SEB000000001AAA" }) }));
vi.mock("@/lib/sf-query", () => ({
  assertSalesforceId: (v: string) => v,
  sfErrorText: async () => "error",
  sfQuery: async (soql: string) => {
    if (soql.includes("FROM Task")) return openTaskRows;
    if (soql.includes("FROM Contact")) return [{ Id: "003TIM000000001AAA" }];
    return [];
  },
  sfFetch: async (url: string, init: { method: string; body: string }) => {
    const path = url.replace("/services/data/v62.0/", "");
    calls.push({ path, method: init.method, payload: JSON.parse(init.body) });
    if (failPaths.includes(path)) return { ok: false, status: 400, json: async () => ({}) };
    return { ok: true, status: init.method === "PATCH" ? 204 : 201, json: async () => ({ id: "00TNEW" }) };
  },
}));

const { rceSalesforcePlan, rceSalesforceSummary, runRceSalesforce } = await import("@/lib/rce-takeover");

const base = {
  accountId: "001RAPTOR0000001AAA",
  contactId: null,
  newContact: null,
  email: "tim@raptor.example",
  subject: "Valstone / Raptor Integration catch up",
  body: "Hi Tim,\n\nQuick catch up.",
};

beforeEach(() => {
  calls.length = 0;
  openTaskRows = [];
  failPaths = [];
});

describe("which rows get logged", () => {
  it("logs an RCE typed in by hand", () => {
    expect(rceSalesforcePlan("manual", { takeover: null })).toBe("log");
  });
  it("skips rows from Open Tasks, which the Tasks page already rolled", () => {
    expect(rceSalesforcePlan("tasks", { takeover: null })).toBe("none");
  });
  it("never logs the same row twice", () => {
    expect(rceSalesforcePlan("manual", { takeover: null, salesforceLoggedAt: "2026-12-09T15:19:00Z" })).toBe("none");
    expect(rceSalesforcePlan("manual", { takeover: { salesforceDoneAt: "2026-12-09T15:19:00Z" } })).toBe("none");
  });
  it("keeps takeovers as takeovers", () => {
    expect(rceSalesforcePlan("manual", { takeover: {} })).toBe("takeover");
    expect(rceSalesforcePlan("tasks", { takeover: {} })).toBe("takeover");
  });
});

describe("logging a plain RCE", () => {
  it("writes a completed RCE1 and an open RCE1 seven days out, and leaves owners alone", async () => {
    const result = await runRceSalesforce({ ...base, takeOwnership: false });
    expect(result.notes).toEqual([]);
    expect(calls.some((c) => c.method === "PATCH")).toBe(false);
    const tasks = calls.filter((c) => c.path === "sobjects/Task");
    expect(tasks.map((t) => t.payload.Status)).toEqual(["Completed", "Open"]);
    expect(tasks.every((t) => t.payload.Subject_Type__c === "RCE1" && t.payload.WhoId === "003TIM000000001AAA")).toBe(true);
    const days = (new Date(`${tasks[1].payload.ActivityDate}T12:00:00`).getTime() - new Date(`${tasks[0].payload.ActivityDate}T12:00:00`).getTime()) / 86400000;
    expect(Math.round(days)).toBe(7);
    expect(result.followUpDate).toBe(tasks[1].payload.ActivityDate);
    expect(rceSalesforceSummary(result)).toMatch(/^Salesforce: RCE logged as completed, follow-up task opened for \w{3} \w{3} \d{1,2}\.$/);
  });

  it("does not open a second follow-up when one is already open", async () => {
    openTaskRows = [{ Id: "00TOPEN" }];
    const result = await runRceSalesforce({ ...base, takeOwnership: false });
    expect(calls.filter((c) => c.path === "sobjects/Task").map((t) => t.payload.Status)).toEqual(["Completed"]);
    expect(rceSalesforceSummary(result)).toContain("already had an open task");
  });

  it("reports a failed write instead of claiming success", async () => {
    failPaths = ["sobjects/Task"];
    const result = await runRceSalesforce({ ...base, takeOwnership: false });
    expect(result.notes.length).toBeGreaterThan(0);
    expect(rceSalesforceSummary(result)).toBeNull();
  });
});

describe("catching up an older send", () => {
  it("dates the completed RCE on the send day and the follow-up on the chosen day", async () => {
    await runRceSalesforce({ ...base, takeOwnership: false, completedOn: "2026-11-25", followUpOn: "2026-12-11" });
    const tasks = calls.filter((c) => c.path === "sobjects/Task");
    expect(tasks.map((t) => [t.payload.Status, t.payload.ActivityDate])).toEqual([["Completed", "2026-11-25"], ["Open", "2026-12-11"]]);
  });
  it("only opens the follow-up when the completed RCE is already there", async () => {
    await runRceSalesforce({ ...base, takeOwnership: false, skipCompleted: true, followUpOn: "2026-12-11" });
    expect(calls.filter((c) => c.path === "sobjects/Task").map((t) => t.payload.Status)).toEqual(["Open"]);
  });
});

describe("takeovers are unchanged", () => {
  it("still moves the account and contact to Seb", async () => {
    await runRceSalesforce({ ...base });
    expect(calls.filter((c) => c.method === "PATCH").map((c) => c.path.split("/")[1])).toEqual(["Account", "Contact"]);
  });
  it("from Open Tasks: ownership only, no tasks", async () => {
    const result = await runRceSalesforce({ ...base, fromOpenTask: true });
    expect(calls.some((c) => c.path === "sobjects/Task")).toBe(false);
    expect(rceSalesforceSummary(result)).toBeNull();
  });
});
