import { beforeEach, describe, expect, it, vi } from "vitest";

// Fake Salesforce: only Contact and Account lookups, answered from these lists.
type Contact = { Email: string; AccountId: string; Account: { Name: string; Website: string | null } };
let contacts: Contact[] = [];
let accounts: Array<{ Id: string; Name: string; Website: string | null }> = [];
const queries: string[] = [];
vi.mock("@/lib/sf-query", () => ({
  sfQuery: async (soql: string) => {
    queries.push(soql);
    if (soql.includes("FROM Contact") && soql.includes("Email IN")) {
      return contacts.filter((c) => soql.includes(`'${c.Email.toLowerCase()}'`));
    }
    if (soql.includes("FROM Contact") && soql.includes("Email LIKE")) {
      return contacts.filter((c) => [...soql.matchAll(/Email LIKE '%@([^']+)'/g)].some((m) => c.Email.toLowerCase().endsWith(`@${m[1]}`)));
    }
    if (soql.includes("FROM Account")) return accounts;
    return [];
  },
}));
vi.mock("@/lib/supabase", () => ({ getSupabaseAdmin: () => ({ from: () => ({ select: () => ({ eq: async () => ({ data: [], error: null }) }) }) }) }));
vi.mock("@/lib/anthropic", () => ({ getAnthropicClient: () => null, MODELS: { drafting: "claude-sonnet-5-5", extraction: "claude-haiku-5-5" } }));

import { matchAccounts } from "@/lib/inbox";

const agile = { Name: "Agile Group", Website: "https://www.agilegroup.co.uk" };

beforeEach(() => {
  contacts = [];
  accounts = [{ Id: "001AGILE", Name: agile.Name, Website: agile.Website }];
  queries.length = 0;
});

describe("matching a reply from a parent company's domain", () => {
  it("uses a colleague's account when someone at that domain is already a Contact", async () => {
    contacts = [{ Email: "mark@redthorn.com", AccountId: "001AGILE", Account: agile }];
    const { byEmail, byDomain } = await matchAccounts(["pjones@redthorn.com"], ["redthorn.com"], []);
    expect(byEmail.size).toBe(0);
    expect(byDomain.get("redthorn.com")).toEqual({ accountId: "001AGILE", accountName: "Agile Group", website: agile.Website });
  });

  it("does not guess when Contacts at that domain sit on different accounts", async () => {
    contacts = [
      { Email: "mark@redthorn.com", AccountId: "001AGILE", Account: agile },
      { Email: "jo@redthorn.com", AccountId: "001OTHER", Account: { Name: "Other Co", Website: null } },
    ];
    const { byDomain } = await matchAccounts(["pjones@redthorn.com"], ["redthorn.com"], []);
    expect(byDomain.has("redthorn.com")).toBe(false);
  });

  it("keeps the website match first and skips the extra lookup when it already found one", async () => {
    contacts = [{ Email: "mark@agilegroup.co.uk", AccountId: "001OTHER", Account: { Name: "Other Co", Website: null } }];
    const { byDomain } = await matchAccounts(["phil@agilegroup.co.uk"], ["agilegroup.co.uk"], []);
    expect(byDomain.get("agilegroup.co.uk")?.accountId).toBe("001AGILE");
    expect(queries.some((q) => q.includes("Email LIKE"))).toBe(false);
  });

  it("falls back to the subject line: 'Agile Group & Valstone Partnership' finds Agile Group", async () => {
    const { byDomain, byName } = await matchAccounts(["pjones@redthorn.com"], ["redthorn.com"], ["Agile Group"]);
    expect(byDomain.has("redthorn.com")).toBe(false);
    expect(byName.get("Agile Group")?.accountId).toBe("001AGILE");
  });
});
