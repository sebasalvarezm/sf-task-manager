/**
 * One-off catch-up for reconnects sent before Dec 2026 that never got their
 * Salesforce tasks (lib/rce-backfill.ts).
 *   GET  ?since=yyyy-MM-dd            what is missing, read only
 *   POST { since, followUpOn, ids? }  writes it: a completed RCE on the day
 *        each email went out (unless one is there), and an open follow-up on
 *        followUpOn only when the account has no open task of Seb's.
 * Each row written is marked, so running it again does nothing.
 */
import { NextRequest, NextResponse } from "next/server";
import { isAdmin } from "@/lib/auth";
import { getSupabaseAdmin } from "@/lib/supabase";
import { getValidCredentials } from "@/lib/token-manager";
import { assertSalesforceId, sfQuery } from "@/lib/sf-query";
import { backfillCandidates, planBackfill, type ClosedTask } from "@/lib/rce-backfill";
import { runRceSalesforce } from "@/lib/rce-takeover";
import {
  readWeeklyOutreachSourceMetadata,
  writeWeeklyOutreachSourceMetadata,
  type WeeklyOutreachItem,
} from "@/lib/weekly-outreach";

const DATE = /^\d{4}-\d{2}-\d{2}$/;

async function buildPlan(since: string) {
  const { data, error } = await getSupabaseAdmin()
    .from("weekly_outreach")
    .select("*")
    .eq("outreach_type", "RCE")
    .eq("status", "sent")
    .gte("week_start", since)
    .order("week_start", { ascending: true });
  if (error) throw new Error(error.message);
  const items = (data ?? []) as WeeklyOutreachItem[];
  const candidates = backfillCandidates(items);
  if (candidates.length === 0) return { items, plan: [] };

  const credentials = await getValidCredentials();
  if (!credentials) throw new Error("NOT_CONNECTED");
  const me = credentials.salesforce_user_id;
  const ids = [...new Set(candidates.map((c) => assertSalesforceId(c.accountId, "account id")))];
  const earliest = candidates.map((c) => c.sentOn).sort()[0];
  const from = new Date(`${earliest}T12:00:00Z`);
  from.setUTCDate(from.getUTCDate() - 3);
  const closed: ClosedTask[] = [];
  const open: string[] = [];
  for (let i = 0; i < ids.length; i += 100) {
    const list = ids.slice(i, i + 100).map((id) => `'${id}'`).join(",");
    closed.push(
      ...(await sfQuery<ClosedTask>(
        `SELECT AccountId, ActivityDate, Subject, Subject_Type__c FROM Task WHERE AccountId IN (${list}) AND IsClosed = true AND ActivityDate >= ${from.toISOString().slice(0, 10)}`,
        credentials,
      )),
    );
    open.push(
      ...(await sfQuery<{ AccountId: string }>(
        `SELECT AccountId FROM Task WHERE AccountId IN (${list}) AND OwnerId = '${me}' AND IsClosed = false`,
        credentials,
      )).map((t) => t.AccountId),
    );
  }
  return { items, plan: planBackfill(candidates, closed, open) };
}

function sinceParam(value: string | null | undefined): string | null {
  return value && DATE.test(value) ? value : null;
}

export async function GET(request: NextRequest) {
  if (!(await isAdmin())) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  const since = sinceParam(new URL(request.url).searchParams.get("since"));
  if (!since) return NextResponse.json({ error: "Pass since=yyyy-MM-dd" }, { status: 400 });
  try {
    const { plan } = await buildPlan(since);
    return NextResponse.json({ since, plan });
  } catch (error) {
    return NextResponse.json({ error: error instanceof Error ? error.message : "Could not build the list" }, { status: 500 });
  }
}

export async function POST(request: NextRequest) {
  if (!(await isAdmin())) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  const body = (await request.json().catch(() => ({}))) as { since?: string; followUpOn?: string; ids?: string[] };
  const since = sinceParam(body.since);
  const followUpOn = sinceParam(body.followUpOn);
  if (!since || !followUpOn) return NextResponse.json({ error: "Pass since and followUpOn as yyyy-MM-dd" }, { status: 400 });
  const today = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Toronto" }).format(new Date());
  if (followUpOn < today) return NextResponse.json({ error: "The follow-up date is in the past" }, { status: 400 });
  try {
    const { items, plan } = await buildPlan(since);
    const only = Array.isArray(body.ids) && body.ids.length > 0 ? new Set(body.ids) : null;
    const results: Array<{ account: string; sentOn: string; completed: string; followUp: string; notes: string[] }> = [];
    for (const row of plan) {
      if (only && !only.has(row.id)) continue;
      if (!row.createCompleted && !row.createOpen && row.hasOpenTask) {
        results.push({ account: row.accountName, sentOn: row.sentOn, completed: `already there (${row.existingCompletedOn})`, followUp: "already open", notes: [] });
      } else {
        const result = await runRceSalesforce({
          accountId: row.accountId,
          contactId: null,
          newContact: null,
          email: row.email,
          subject: row.subject,
          body: row.body,
          takeOwnership: false,
          completedOn: row.sentOn,
          followUpOn,
          skipCompleted: !row.createCompleted,
        });
        results.push({
          account: row.accountName,
          sentOn: row.sentOn,
          completed: row.createCompleted ? (result.notes.some((n) => n.startsWith("Logging")) ? "failed" : `logged ${row.sentOn}`) : `already there (${row.existingCompletedOn})`,
          followUp: result.followUpDate ? `opened ${result.followUpDate}` : result.hadOpenTask ? "already open" : "not opened",
          notes: result.notes,
        });
        if (result.notes.length > 0) continue;
      }
      // Mark the row so neither this nor a later send logs it again.
      const item = items.find((i) => i.id === row.id);
      if (!item) continue;
      const metadata = readWeeklyOutreachSourceMetadata(item.source_reference);
      metadata.salesforceLoggedAt = new Date().toISOString();
      await getSupabaseAdmin()
        .from("weekly_outreach")
        .update({ source_reference: writeWeeklyOutreachSourceMetadata(metadata) })
        .eq("id", item.id);
    }
    return NextResponse.json({ since, followUpOn, results });
  } catch (error) {
    return NextResponse.json({ error: error instanceof Error ? error.message : "Could not catch up" }, { status: 500 });
  }
}
