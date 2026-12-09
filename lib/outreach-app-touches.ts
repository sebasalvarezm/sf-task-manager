/**
 * The Outreach pool is rebuilt from Salesforce, so between rebuilds it cannot
 * see an E1 that just went out (Octane, Dec 2026: E1 sent Dec 4, the pool
 * last rebuilt Nov 23, still shown as "last contacted Sep 16" and ready).
 * The app knows about its own sends straight away, from the Send queue and
 * Weekly Outreach, so the list holds back any account it has touched lately.
 */
import { getSupabaseAdmin } from "./supabase";
import { addDays, formatDateShort } from "./outreach-rules";

export type AppTouchKind = "sent" | "scheduled" | "queued" | "planned";
export type AppTouch = { accountId: string; kind: AppTouchKind; date: string };

type SendRow = { sf_account_id: string; status: string; scheduled_for: string | null; approved_at: string | null; week_start: string; weekly_outreach_id: string | null };
type WeeklyRow = { id: string; sf_account_id: string; week_start: string; outreach_type: string };

const SCHEDULED = new Set(["approved", "scheduling", "dry_run", "scheduled", "sent"]);
const QUEUED = new Set(["pending", "review", "ready", "failed"]);

export function torontoDay(iso: string): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "America/Toronto", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(iso));
}

/** One touch per Send queue row (rejected ones excluded) and per Weekly Outreach E1 not yet in the Send queue. */
export function collectAppTouches(sends: SendRow[], weekly: WeeklyRow[], today: string): AppTouch[] {
  const touches: AppTouch[] = [];
  const inQueue = new Set<string>();
  for (const s of sends) {
    if (s.weekly_outreach_id) inQueue.add(s.weekly_outreach_id);
    if (s.status === "rejected") continue;
    if (SCHEDULED.has(s.status)) {
      // A send's status can stay "scheduled" after it goes out, so the date decides.
      const stamp = s.scheduled_for ?? s.approved_at;
      const date = stamp ? torontoDay(stamp) : s.week_start;
      touches.push({ accountId: s.sf_account_id, kind: date <= today ? "sent" : "scheduled", date });
    } else if (QUEUED.has(s.status)) {
      touches.push({ accountId: s.sf_account_id, kind: "queued", date: s.week_start });
    }
  }
  for (const w of weekly) {
    if (w.outreach_type !== "E1" || inQueue.has(w.id)) continue;
    touches.push({ accountId: w.sf_account_id, kind: "planned", date: w.week_start });
  }
  return touches;
}

type OverlayRow = {
  sf_account_id: string;
  last_e1_at: string | null;
  last_e1_by: string | null;
  rule_status: string;
  rule_reason: string;
  eligible_on: string | null;
  send_count?: number;
};

const sameAccount = (a: string, b: string) => a.slice(0, 15) === b.slice(0, 15);

function reasonFor(t: AppTouch, eligibleOn: string): string {
  const again = `Check again ${formatDateShort(eligibleOn)}.`;
  if (t.kind === "sent") return `E1 went out ${formatDateShort(t.date)} from the Send queue. ${again}`;
  if (t.kind === "scheduled") return `E1 scheduled for ${formatDateShort(t.date)} in the Send queue. ${again}`;
  if (t.kind === "queued") return `E1 in the Send queue for the week of ${formatDateShort(t.date)}. ${again}`;
  return `Already in Weekly Outreach for the week of ${formatDateShort(t.date)}. ${again}`;
}

/**
 * Holds back eligible rows the app has touched in the last inFlightDays and
 * Salesforce has not caught up on yet. Rows the rule already holds back, and
 * touches Salesforce already shows (last E1 on or after the touch), are left alone.
 */
export function overlayAppTouches<T extends OverlayRow>(rows: T[], touches: AppTouch[], today: string, inFlightDays: number): T[] {
  if (touches.length === 0) return rows;
  const since = addDays(today, -inFlightDays);
  return rows.map((row) => {
    if (row.rule_status !== "eligible") return row;
    const mine = touches
      .filter((t) => sameAccount(t.accountId, row.sf_account_id) && t.date >= since && (!row.last_e1_at || t.date > row.last_e1_at))
      .sort((a, b) => (a.date < b.date ? 1 : -1));
    const touch = mine[0];
    if (!touch) return row;
    const eligibleOn = addDays(touch.date, inFlightDays);
    const sent = touch.kind === "sent";
    return {
      ...row,
      rule_status: "wait",
      rule_reason: reasonFor(touch, eligibleOn),
      eligible_on: eligibleOn,
      last_e1_at: sent ? touch.date : row.last_e1_at,
      last_e1_by: sent ? null : row.last_e1_by,
      send_count: sent && typeof row.send_count === "number" ? row.send_count + 1 : row.send_count,
    };
  });
}

/** The app's own E1 activity recent enough to matter. Read only; empty on any error. */
export async function loadAppTouches(today: string, inFlightDays: number): Promise<AppTouch[]> {
  const from = addDays(today, -(inFlightDays + 7));
  try {
    const supabase = getSupabaseAdmin();
    const [sends, weekly] = await Promise.all([
      supabase.from("e1_sends").select("sf_account_id, status, scheduled_for, approved_at, week_start, weekly_outreach_id").gte("week_start", from),
      supabase.from("weekly_outreach").select("id, sf_account_id, week_start, outreach_type").eq("outreach_type", "E1").gte("week_start", from),
    ]);
    if (sends.error || weekly.error) return [];
    return collectAppTouches((sends.data ?? []) as SendRow[], (weekly.data ?? []) as WeeklyRow[], today);
  } catch {
    return [];
  }
}
