/**
 * Catch-up for reconnects that went out before Dec 2026 with nothing logged in
 * Salesforce (only takeovers were logged then; see lib/rce-takeover.ts).
 * Works out, per sent RCE row, what is missing:
 *   - a completed RCE task on (or within 3 days of) the day the email went out,
 *   - an open task of Seb's on the account.
 * Pure: the route does the reading and writing.
 */
import { readWeeklyOutreachSourceMetadata, type WeeklyOutreachItem } from "./weekly-outreach";

export type BackfillCandidate = {
  id: string;
  accountId: string;
  accountName: string;
  /** yyyy-MM-dd, Toronto time. */
  sentOn: string;
  /** No send time was stored (older rows), so the date is the row's last update in that week, else the week's Monday. */
  sentOnGuessed: boolean;
  subject: string;
  body: string;
  email: string | null;
};

export type ClosedTask = { AccountId: string | null; ActivityDate: string | null; Subject: string | null; Subject_Type__c?: string | null };

export type BackfillPlanRow = BackfillCandidate & {
  /** Date of the completed RCE already in Salesforce for this send, if any. */
  existingCompletedOn: string | null;
  hasOpenTask: boolean;
  createCompleted: boolean;
  createOpen: boolean;
};

const MATCH_DAYS = 3;

/** Salesforce ids compare on their first 15 characters (18-char ids add a checksum). */
export const sameId = (a: string | null | undefined, b: string | null | undefined) =>
  Boolean(a && b && a.slice(0, 15) === b.slice(0, 15));

export function torontoDate(iso: string): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "America/Toronto", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(iso));
}

function addDaysTo(date: string, days: number): string {
  const d = new Date(`${date}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

/** Sent RCE rows that never got their Salesforce tasks. */
export function backfillCandidates(items: WeeklyOutreachItem[]): BackfillCandidate[] {
  const out: BackfillCandidate[] = [];
  for (const item of items) {
    if (item.outreach_type !== "RCE" || item.status !== "sent" || item.source === "tasks") continue;
    const metadata = readWeeklyOutreachSourceMetadata(item.source_reference);
    if (metadata.takeover || metadata.salesforceLoggedAt) continue;
    const stamp = metadata.rceFirstSentAt ?? metadata.manualSentAt ?? null;
    let sentOn: string;
    let sentOnGuessed = false;
    if (stamp) {
      sentOn = torontoDate(stamp);
    } else {
      sentOnGuessed = true;
      const updated = item.updated_at ? torontoDate(item.updated_at) : null;
      const weekEnd = addDaysTo(item.week_start, 6);
      sentOn = updated && updated >= item.week_start && updated <= weekEnd ? updated : item.week_start;
    }
    out.push({
      id: item.id,
      accountId: item.sf_account_id,
      accountName: item.account_name,
      sentOn,
      sentOnGuessed,
      subject: metadata.replySubject ?? `Valstone / ${item.account_name} catch up`,
      body: item.draft ?? "",
      email: metadata.recipients[0]?.email ?? null,
    });
  }
  return out;
}

const isRce = (task: ClosedTask) => /^rce/i.test(task.Subject_Type__c ?? "") || /^rce/i.test(task.Subject ?? "");

export function planBackfill(
  candidates: BackfillCandidate[],
  closedTasks: ClosedTask[],
  openTaskAccountIds: string[],
): BackfillPlanRow[] {
  // The same account can be RCE'd twice in the window; open a follow-up once.
  const openPlanned = new Set<string>();
  return candidates.map((row) => {
    const lo = addDaysTo(row.sentOn, -MATCH_DAYS);
    const hi = addDaysTo(row.sentOn, MATCH_DAYS);
    const match = closedTasks.find(
      (t) => sameId(t.AccountId, row.accountId) && isRce(t) && t.ActivityDate && t.ActivityDate >= lo && t.ActivityDate <= hi,
    );
    const hasOpenTask = openTaskAccountIds.some((id) => sameId(id, row.accountId));
    const key = row.accountId.slice(0, 15);
    const createOpen = !hasOpenTask && !openPlanned.has(key);
    if (createOpen) openPlanned.add(key);
    return {
      ...row,
      existingCompletedOn: match?.ActivityDate ?? null,
      hasOpenTask,
      createCompleted: !match,
      createOpen,
    };
  });
}
