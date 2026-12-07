import { describe, expect, it } from "vitest";
import { isSelfInflictedFlag, withoutSelfFlags, type E1Send, type ReviewFlag } from "@/lib/e1-sends";

describe("send queue review flags", () => {
  it("drops flags about things the app adds or leaves out on purpose", () => {
    // The two real flags from VEERUM, Nov 3 2026.
    expect(isSelfInflictedFlag({ kind: "other", message: "The email has no greeting or recipient name, so it opens straight into 'I have studied Veerum...'." })).toBe(true);
    expect(isSelfInflictedFlag({ kind: "restaurant", message: "The subject says 'Vintage' (Vintage Chophouse & Tavern, a valid Calgary candidate), but the body only says 'a good restaurant nearby', so the subject reference is unexplained." })).toBe(true);
    expect(isSelfInflictedFlag({ kind: "other", message: "Missing sign-off at the end." })).toBe(true);
    expect(isSelfInflictedFlag({ kind: "other", message: "The subject names Metropolitan Grill and Nov 25, but the body only says 'a good restaurant nearby'." })).toBe(true);
    const template = "I will be near [INSERT TOWN AND WEEK] and would love to discuss at your office or a good restaurant nearby. Please let me know if available.";
    expect(isSelfInflictedFlag({ kind: "spelling", message: "'Please let me know if available' is missing a word, such as 'if you are available'." }, template)).toBe(true);
  });
  it("keeps real problems", () => {
    expect(isSelfInflictedFlag({ kind: "restaurant", message: "Vintage Chophouse is in Calgary but the company is in Edmonton." })).toBe(false);
    expect(isSelfInflictedFlag({ kind: "other", message: "The email has two greetings." })).toBe(false);
    expect(isSelfInflictedFlag({ kind: "town", message: "Burnaby is not near the company's address in Ontario." })).toBe(false);
    expect(isSelfInflictedFlag({ kind: "spelling", message: "The company name is written 'Cce' but it is the acronym 'CCE'." }, "Please let me know if available.")).toBe(false);
  });
  it("a row left with no flags reads as clean", () => {
    const row = { status: "review", review_flags: [{ kind: "other", severity: "yellow", message: "The email has no greeting or recipient name." }] } as unknown as E1Send;
    const out = withoutSelfFlags(row);
    expect(out.review_flags).toEqual([]);
    expect(out.status).toBe("ready");
  });
});

describe("duplicate sign-off flags (Dec 2026)", () => {
  const body = "Hi Christopher,\n\nI have studied NMB Solutions going back to 2014.\n\nI will be near Charleston the week of December 21st. Please let me know if available.\n\nBest,\nSeb";
  const flags = [
    { kind: "other", severity: "red", message: 'The sign-off "Best, Seb" appears twice at the end of the email, so it would go out with a duplicate signature.' },
    { kind: "other", severity: "yellow", message: 'The sign-off "Best, Seb" appears twice, so the body probably already contains a sign-off in addition to the automatic one.' },
    { kind: "other", severity: "red", message: "Duplicate signature at the end of the email." },
  ] as ReviewFlag[];

  it("hides them when the body signs off once, and the row reads as clean", () => {
    for (const f of flags) expect(isSelfInflictedFlag(f, undefined, body)).toBe(true);
    const out = withoutSelfFlags({ status: "review", body, review_flags: flags } as unknown as E1Send);
    expect(out.review_flags).toEqual([]);
    expect(out.status).toBe("ready");
  });

  it("keeps them when the body really signs off twice", () => {
    const twice = `${body}\n\nBest,\nSebastian`;
    expect(isSelfInflictedFlag(flags[0], undefined, twice)).toBe(false);
    expect(withoutSelfFlags({ status: "review", body: twice, review_flags: flags } as unknown as E1Send).review_flags).toHaveLength(3);
  });

  it("leaves unrelated flags that mention two of something alone", () => {
    expect(isSelfInflictedFlag({ kind: "town", message: "The two towns named in the email do not match the sourced address." }, undefined, body)).toBe(false);
    expect(isSelfInflictedFlag({ kind: "other", message: "The company name appears twice with different spellings." }, undefined, body)).toBe(false);
  });
});
