"use client";

import { Fragment, useEffect, useMemo, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import {
  BarChart,
  Bar,
  PieChart,
  Pie,
  Cell,
  XAxis,
  YAxis,
  CartesianGrid,
  Tooltip,
  Legend,
  ResponsiveContainer,
  LabelList,
} from "recharts";
import RangePicker from "../../components/RangePicker";
import { PageHeader } from "@/app/components/ui/PageHeader";
import { PageContent } from "@/app/components/ui/PageContent";
import ConnectSalesforce from "../../components/ConnectSalesforce";
import ActionCard, { ActionRow } from "../../components/ActionCard";
import Heatmap from "../../components/Heatmap";
import { RangePreset, computeRange } from "@/lib/date-ranges";
import { OTHER_ORIGINATOR, TEAM_CONFIG, type StatsTeam } from "@/lib/salesforce-stats";
import { Modal } from "@/app/components/ui/Modal";
import { Table } from "@/app/components/ui/Table";
import { Spinner } from "@/app/components/ui/Spinner";
import { Input } from "@/app/components/ui/Input";
import { Button } from "@/app/components/ui/Button";
import { ExportButton, exportName } from "@/app/components/ExportButton";
import { websiteCell, type ExportColumn } from "@/lib/xlsx-export-types";
import {
  ExternalLink,
  Loader2,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Star,
} from "lucide-react";
import { HeatmapData, EnrichedMultiOpen } from "@/lib/analytics-derivations";
import type { DealDoc } from "@/lib/deal-docs";
import {
  OutreachQualityModal,
  type OutreachQualityTarget,
} from "@/app/components/OutreachQualityModal";
import { OutreachQualityRules } from "@/app/components/OutreachQualityRules";
import {
  QUALITY_FLAG_LABELS,
  type QualityFlagKey,
  type QualityThresholds,
} from "@/lib/outreach-quality";
import { cacheLine } from "@/lib/cache-line";

// ── Types mirroring API responses ────────────────────────────────────────────

type PersonBreakdown = {
  owner: string;
  e1: number;
  rce1: number;
  de1: number;
  outreach: number;
  c1: number;
  rcc: number;
  f2f: number;
  openBRO: number;
};

type BucketRow = {
  bucketLabel: string;
  bucketStart: string;
  e1: number;
  rce1: number;
  de1: number;
  c1: number;
  rcc: number;
  f2f: number;
};

type StageRow = { stage: string; total: number };
type OriginatorRow = { owner: string; total: number };

type StuckOpp = {
  id: string;
  name: string;
  accountName: string;
  stage: string;
  amount: number;
  daysStuck: number;
  lastStageChangeDate: string;
  owner: string;
};

type ConversionBlock = { outreach: number; c1: number; rate: number };

type DrillDimension =
  | "outreach_by_person"
  | "e1_by_person"
  | "rce1_by_person"
  | "de1_by_person"
  | "calls_by_person"
  | "conversion_by_person"
  | "bro_by_originator"
  | "bro_by_stage";

type DrillTarget = {
  dimension: DrillDimension;
  title: string;
  owner?: string;
  stage?: string;
  callType?: "c1" | "rcc" | "f2f";
};

type DrillRow = {
  accountId: string | null;
  accountName: string;
  website: string | null;
  numberOfEmployees: number | null;
  country: string | null;
  yearEstablished: string | null;
  lastActivityDate: string | null;
  opportunityId?: string | null;
  opportunityName?: string | null;
  stage?: string | null;
  amount?: number | null;
  originator?: string | null;
};

type StatsResponse = {
  kpis: {
    totalOutreach: number;
    e1: number;
    rce1: number;
    de1: number;
    totalCalls: number;
    c1: number;
    rcc: number;
    totalF2F: number;
    totalOpenBRO: number;
    f2fThisYear: number;
  };
  conversion: {
    team: ConversionBlock;
    byPerson: Array<{ owner: string } & ConversionBlock>;
  };
  byPerson: PersonBreakdown[];
  byBucket: BucketRow[];
  byStage: StageRow[];
  byOriginator: OriginatorRow[];
  stuckOpps: StuckOpp[];
  outreachQuality: OutreachQuality;
};

// Outreach quality ("BS"): what share of outreach went to companies failing two
// of the three checks — geography, founded year, headcount. Rates are fractions
// 0–1, matching the `conversion` convention above.
type QualityRate = { sent: number; bs: number; warn: number; rate: number };

type OutreachQuality = {
  totals: QualityRate;
  /**
   * How often each signal fired, across flagged emails only. A flagged email
   * cites two or more, so these sum to MORE than `totals.bs` — never render
   * them as a breakdown of the total.
   */
  reasonCounts: Record<QualityFlagKey, number>;
  byBucket: Array<QualityRate & { label: string; start: string }>;
  byPerson: Array<QualityRate & { owner: string }>;
  thresholds: QualityThresholds;
  foundedFieldAvailable: boolean;
  /**
   * Outreach with no linked Salesforce account — real emails that cannot be
   * scored. `totals.sent + unscoreable` equals kpis.totalOutreach.
   */
  unscoreable: number;
};

type EngagementResponse = {
  heatmap: HeatmapData;
  multiOpens: EnrichedMultiOpen[];
  totals: { mailings: number; multiOpenCount: number };
  cdm?: {
    matchedOwners: string[];
    unmatchedOwners: string[];
    mailboxCount: number;
  };
  debug?: {
    rawCount: number;
    withDeliveredAt: number;
    withProspectId: number;
    countFilteredByMailbox: number;
    stateBreakdown: Record<string, number>;
    earliestCreatedAt: string | null;
    latestCreatedAt: string | null;
    countInRange: number;
    countBeforeRange: number;
    countAfterRange: number;
    sampleDates: string[];
    sampleRelationshipKeys: string[];
    requestedRange: { start: string; end: string };
  };
};

// ── Colors ───────────────────────────────────────────────────────────────────
// The original chart palette, kept by request: the charts are the one place
// the page is allowed colour. Chrome around them stays neutral.
const BLUE = "#6FA8F0";
const GREEN = "#8DD178";
const ORANGE = "#F2B84B";
const TEAL = "#5EC4C4";
const NAVY = "#1A1A1A"; // ink, used for bar labels
const LINE = "#E3E1DC"; // hairline gridlines
const TICK = { fontSize: 12, fill: "#5F5E5A" };
const CACHE_MS = 10 * 60_000;

/** Phone-width viewport: fewer axis ticks and smaller bar labels so nothing overlaps. */
function useNarrow(): boolean {
  const [narrow, setNarrow] = useState(false);
  useEffect(() => {
    const mq = window.matchMedia("(max-width: 640px)");
    const update = () => setNarrow(mq.matches);
    update();
    mq.addEventListener("change", update);
    return () => mq.removeEventListener("change", update);
  }, []);
  return narrow;
}
const BAR_RADIUS: [number, number, number, number] = [2, 2, 0, 0];
const TOOLTIP_STYLE = {
  borderRadius: 6,
  border: `1px solid ${LINE}`,
  boxShadow: "none",
  fontSize: 12,
  color: NAVY,
};
const TOOLTIP_CURSOR = { fill: "#F7F6F3" };

// Outreach quality: FLAGGED fails two or more checks (a verdict), WARN fails
// exactly one (worth a look), CLEAN passes all.
const FLAGGED = "#B5441F";
const WARN = "#F2B84B";
const CLEAN = BLUE;

// ── Formatters ───────────────────────────────────────────────────────────────

function fullNameFromFirst(
  first: string,
  ownerNames: readonly string[]
): string | null {
  return ownerNames.find((n) => n.startsWith(first + " ")) ?? null;
}

function firstName(full: string): string {
  return full.split(" ")[0];
}

function fmtMoney(n: number): string {
  if (n >= 1_000_000) return `$${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `$${Math.round(n / 1_000)}K`;
  return `$${n}`;
}

function fmtNumber(n: number): string {
  return n.toLocaleString();
}

function fmtPct(rate: number): string {
  return `${(rate * 100).toFixed(1)}%`;
}

/**
 * Percentage label above a bar. Blank at exactly zero (nothing to point at),
 * one decimal below 10% and whole numbers above.
 *
 * The decimal matters: a healthy team sits near 1%, where whole-number rounding
 * would print "0%" over a week that really did send a flagged email.
 */
function fmtBarPct(rate: number): string {
  if (!rate) return "";
  const pct = rate * 100;
  return pct < 10 ? `${pct.toFixed(1)}%` : `${Math.round(pct)}%`;
}

function daysAgo(iso: string): string {
  const ms = Date.now() - new Date(iso).getTime();
  const d = Math.floor(ms / (1000 * 60 * 60 * 24));
  if (d <= 0) return "today";
  if (d === 1) return "1d ago";
  return `${d}d ago`;
}

// ── Page ─────────────────────────────────────────────────────────────────────

export default function StatsPage() {
  const router = useRouter();
  const narrow = useNarrow();
  const labelStyle = { fontSize: narrow ? 10 : 12, fill: NAVY };
  // On a phone, show every nth category label so about five fit; wider screens let Recharts decide.
  const xInterval = (n: number): number | "preserveStartEnd" => (narrow ? Math.max(0, Math.ceil(n / 5) - 1) : "preserveStartEnd");
  const [preset, setPreset] = useState<RangePreset>("this_week");
  const [trailingN, setTrailingN] = useState<number>(4);
  // Which team's view is shown. Small M&A is the default; CDM is the legacy view.
  const [team, setTeam] = useState<StatsTeam>("small_ma");
  const ownerNames = TEAM_CONFIG[team].ownerNames;

  const [sfConnected, setSfConnected] = useState<boolean | null>(null);
  const [outreachConnected, setOutreachConnected] = useState<boolean | null>(null);

  const [statsLoading, setStatsLoading] = useState(false);
  const [statsError, setStatsError] = useState<string | null>(null);
  const [data, setData] = useState<StatsResponse | null>(null);

  const [engagementLoading, setEngagementLoading] = useState(false);
  const [engagementError, setEngagementError] = useState<string | null>(null);
  const [engagement, setEngagement] = useState<EngagementResponse | null>(null);

  const [drill, setDrill] = useState<DrillTarget | null>(null);

  // The honest sender measures from "What gets replies" (last 12 months of tracked
  // sends), shown next to the flagged rate so the page everyone reads carries them.
  const [senderScores, setSenderScores] = useState<Map<string, { cleanPer100: number; replyToCall: number | null }>>(new Map());
  useEffect(() => {
    fetch("/api/outcomes", { cache: "no-store" })
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => {
        const list = (d?.report?.senders ?? []) as Array<{ sender: string; cleanPer100: number; replyToCall: number | null }>;
        setSenderScores(new Map(list.map((p) => [p.sender, { cleanPer100: p.cleanPer100, replyToCall: p.replyToCall }])));
      })
      .catch(() => undefined);
  }, []);

  // Ranges already loaded this visit come back instantly when you switch to
  // them again; Refresh always goes to Salesforce. The sequence counters drop
  // a slow answer for a range you have since moved away from.
  const statsCache = useRef<Map<string, { at: number; data: StatsResponse }>>(new Map());
  const engagementCache = useRef<Map<string, { at: number; data: EngagementResponse }>>(new Map());
  const statsSeq = useRef(0);
  const engagementSeq = useRef(0);

  // Outreach quality ("BS") drill-down + the admin rules editor.
  const [qualityTarget, setQualityTarget] =
    useState<OutreachQualityTarget | null>(null);
  const [rulesOpen, setRulesOpen] = useState(false);

  // ── Star leads (BRO highlights) ────────────────────────────────────────────
  // Stars are per Salesforce OpportunityId, synced via Supabase so they follow
  // the user across browsers. Fetched once on mount; clicks update local set
  // optimistically and POST in the background (revert on failure).
  const [starredIds, setStarredIds] = useState<Set<string>>(new Set());

  useEffect(() => {
    (async () => {
      try {
        const res = await fetch("/api/stars/list", { cache: "no-store" });
        if (!res.ok) return;
        const body = await res.json();
        const ids: string[] = Array.isArray(body?.ids) ? body.ids : [];
        setStarredIds(new Set(ids));
      } catch {
        /* non-critical — stars just won't show until next reload */
      }
    })();
  }, []);

  async function toggleStar(opportunityId: string) {
    const isStarred = starredIds.has(opportunityId);
    // Optimistic flip.
    setStarredIds((prev) => {
      const next = new Set(prev);
      if (isStarred) next.delete(opportunityId);
      else next.add(opportunityId);
      return next;
    });
    try {
      const res = await fetch("/api/stars/toggle", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ opportunityId, starred: !isStarred }),
      });
      if (!res.ok) throw new Error(await res.text());
    } catch {
      // Revert on failure.
      setStarredIds((prev) => {
        const next = new Set(prev);
        if (isStarred) next.add(opportunityId);
        else next.delete(opportunityId);
        return next;
      });
    }
  }

  // Open the drill modal — convert chart's first-name string to a Salesforce
  // full owner name. If the first name doesn't match a CDM owner, no-op.
  const openOwnerDrill = (
    payload: Partial<{ name: string }> | null | undefined,
    base: Omit<DrillTarget, "owner" | "title">,
    titleFn: (firstName: string) => string,
  ) => {
    const first = payload?.name ?? "";
    const full = fullNameFromFirst(first, ownerNames);
    if (!full || !first) return;
    setDrill({ ...base, owner: full, title: titleFn(first) } as DrillTarget);
  };

  const range = useMemo(
    () => computeRange(preset, new Date(), trailingN),
    [preset, trailingN]
  );

  // ── Connection checks ──────────────────────────────────────────────────────
  useEffect(() => {
    (async () => {
      try {
        const [sfRes, oRes] = await Promise.all([
          fetch("/api/salesforce/status"),
          fetch("/api/outreach/status"),
        ]);
        const sfJson = sfRes.ok ? await sfRes.json() : { connected: false };
        const oJson = oRes.ok ? await oRes.json() : { connected: false };
        setSfConnected(Boolean(sfJson.connected));
        setOutreachConnected(Boolean(oJson.connected));
      } catch {
        setSfConnected(false);
        setOutreachConnected(false);
      }
    })();
  }, []);

  // ── Load stats + engagement when connected or range changes ────────────────
  useEffect(() => {
    if (sfConnected) loadStats();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sfConnected, preset, trailingN, team]);

  useEffect(() => {
    if (outreachConnected) loadEngagement();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [outreachConnected, preset, trailingN, team]);

  async function loadStats(force = false) {
    const params = new URLSearchParams({
      start: range.start,
      end: range.end,
      buckets: JSON.stringify(range.buckets),
      team,
    });
    const key = params.toString();
    const seq = ++statsSeq.current;
    const cached = statsCache.current.get(key);
    if (!force && cached && Date.now() - cached.at < CACHE_MS) {
      setData(cached.data);
      setStatsError(null);
      setStatsLoading(false);
      return;
    }
    setStatsLoading(true);
    setStatsError(null);
    try {
      const res = await fetch(`/api/salesforce/stats?${key}`);
      if (seq !== statsSeq.current) return; // a newer range was requested meanwhile
      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        if (body.error === "NOT_CONNECTED") {
          setSfConnected(false);
          return;
        }
        throw new Error(body.error ?? "Failed to load stats");
      }
      const json = (await res.json()) as StatsResponse;
      statsCache.current.set(key, { at: Date.now(), data: json });
      setData(json);
    } catch (err) {
      if (seq !== statsSeq.current) return;
      setStatsError(err instanceof Error ? err.message : "Unexpected error");
    } finally {
      if (seq === statsSeq.current) setStatsLoading(false);
    }
  }

  async function loadEngagement(force = false) {
    const params = new URLSearchParams({
      start: range.start,
      end: range.end,
      team,
    });
    const key = params.toString();
    const seq = ++engagementSeq.current;
    const cached = engagementCache.current.get(key);
    if (!force && cached && Date.now() - cached.at < CACHE_MS) {
      setEngagement(cached.data);
      setEngagementError(null);
      setEngagementLoading(false);
      return;
    }
    setEngagementLoading(true);
    setEngagementError(null);
    try {
      const res = await fetch(`/api/outreach/engagement?${key}`);
      if (seq !== engagementSeq.current) return;
      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        if (body.error === "OUTREACH_NOT_CONNECTED") {
          setOutreachConnected(false);
          return;
        }
        throw new Error(body.error ?? "Failed to load engagement");
      }
      const json = (await res.json()) as EngagementResponse;
      engagementCache.current.set(key, { at: Date.now(), data: json });
      setEngagement(json);
    } catch (err) {
      if (seq !== engagementSeq.current) return;
      setEngagementError(err instanceof Error ? err.message : "Unexpected error");
    } finally {
      if (seq === engagementSeq.current) setEngagementLoading(false);
    }
  }

  async function handleSfDisconnect() {
    if (!window.confirm("Disconnect Salesforce? This signs the whole app out of Salesforce until you reconnect.")) return;
    await fetch("/api/salesforce/status", { method: "DELETE" });
    setSfConnected(false);
    setData(null);
  }

  function handleRefresh() {
    if (sfConnected) loadStats(true);
    if (outreachConnected) loadEngagement(true);
  }

  // ── Derived chart data ─────────────────────────────────────────────────────

  const outreachByPersonData = useMemo(() => {
    if (!data) return [];
    return data.byPerson.map((p) => ({
      name: firstName(p.owner),
      Outreach: p.outreach,
    }));
  }, [data]);

  const e1VsRce1Data = useMemo(() => {
    if (!data) return [];
    return data.byPerson.map((p) => ({
      name: firstName(p.owner),
      E1: p.e1,
      RCE1: p.rce1,
      "D-E1": p.de1,
    }));
  }, [data]);

  const callsF2FByPersonData = useMemo(() => {
    if (!data) return [];
    return data.byPerson.map((p) => ({
      name: firstName(p.owner),
      C1: p.c1,
      RCC: p.rcc,
      F2F: p.f2f,
    }));
  }, [data]);

  // ── Outreach quality ("BS") derived data ───────────────────────────────────

  const quality = data?.outreachQuality ?? null;
  // "Potential" shows emails that fail exactly one check as a yellow slice.
  const [showWarn, setShowWarn] = useState(false);

  /** Donut: flagged first so it starts at 12 o'clock, then potential (optional), then clean. */
  const qualityDonutData = useMemo(() => {
    if (!quality) return [];
    const warn = showWarn ? quality.totals.warn ?? 0 : 0;
    return [
      { name: "Flagged", value: quality.totals.bs, fill: FLAGGED },
      ...(showWarn ? [{ name: "Potential", value: warn, fill: WARN }] : []),
      {
        name: "Clean",
        value: Math.max(0, quality.totals.sent - quality.totals.bs - warn),
        fill: CLEAN,
      },
    ];
  }, [quality, showWarn]);

  /** Stacked bars per bucket. `Rate` rides along for the label and tooltip. */
  const qualityBucketData = useMemo(() => {
    if (!quality) return [];
    return quality.byBucket.map((b) => ({
      name: b.label,
      start: b.start,
      Clean: Math.max(0, b.sent - b.bs - (showWarn ? b.warn ?? 0 : 0)),
      Potential: showWarn ? b.warn ?? 0 : 0,
      Flagged: b.bs,
      Rate: b.rate,
      Sent: b.sent,
    }));
  }, [quality, showWarn]);

  /** Senders who actually sent something, worst rate first. */
  const qualityByPerson = useMemo(() => {
    if (!quality) return [];
    return quality.byPerson.filter((p) => p.sent > 0);
  }, [quality]);

  const bucketNoun = range.bucket === "month" ? "month" : "week";

  /**
   * The last bucket of this_quarter / ytd is cut off at today, so its volume
   * reads low. Worth saying out loud rather than letting it look like a dip.
   */
  const partialLastBucket =
    (preset === "this_quarter" || preset === "ytd") &&
    qualityBucketData.length > 1;

  function openQualityRange(severity: "bs" | "warn" = "bs") {
    if (!quality) return;
    if (severity === "bs" && quality.totals.bs === 0) return;
    if (severity === "warn" && !(quality.totals.warn > 0)) return;
    setQualityTarget({
      title: `${severity === "warn" ? "Potential" : "Flagged"} outreach · ${range.label}`,
      start: range.start,
      end: range.end,
      severity,
    });
  }

  /** The donut passes the clicked slice; the yellow one opens the potential list. */
  function openQualitySlice(slice: { name?: string; payload?: { name?: string } } | null) {
    const name = slice?.name ?? slice?.payload?.name;
    if (name === "Clean") return;
    openQualityRange(name === "Potential" ? "warn" : "bs");
  }

  type BucketClick = {
    start?: string;
    name?: string;
    payload?: { start?: string; name?: string };
  };

  function openQualityBucket(clicked: BucketClick | null, severity: "bs" | "warn" = "bs") {
    // Recharts exposes the datum both spread onto the argument and nested under
    // `payload`, depending on the mark — read whichever is present.
    const start = clicked?.start ?? clicked?.payload?.start;
    if (!start) return;
    const bucket = quality?.byBucket.find((b) => b.start === start);
    if (!bucket) return;
    if (severity === "bs" ? bucket.bs === 0 : !(bucket.warn > 0)) return;
    const match = range.buckets.find((b) => b.start === start);
    setQualityTarget({
      title: `${severity === "warn" ? "Potential" : "Flagged"} outreach · ${clicked?.name ?? clicked?.payload?.name ?? bucket.label}`,
      start: bucket.start,
      end: match?.end ?? range.end,
      severity,
    });
  }

  function openQualityPerson(owner: string, severity: "bs" | "warn" = "bs") {
    const person = quality?.byPerson.find((p) => p.owner === owner);
    if (!person) return;
    if (severity === "bs" ? person.bs === 0 : !(person.warn > 0)) return;
    setQualityTarget({
      title: `${severity === "warn" ? "Potential" : "Flagged"} outreach · ${owner}`,
      start: range.start,
      end: range.end,
      owner,
      severity,
    });
  }

  const trendData = useMemo(() => {
    if (!data) return [];
    return data.byBucket.map((b) => ({
      name: b.bucketLabel,
      Outreach: b.e1 + b.rce1 + b.de1,
      Calls: b.c1 + b.rcc,
      F2F: b.f2f,
    }));
  }, [data]);

  const originatorData = useMemo(() => {
    if (!data) return [];
    return data.byOriginator.map((o) => ({
      name: firstName(o.owner),
      Amount: o.total,
    }));
  }, [data]);

  const stageData = useMemo(() => {
    if (!data) return [];
    return data.byStage.map((s) => ({ name: s.stage, Amount: s.total }));
  }, [data]);

  // Ordered drill targets matching the chart bars — power the modal's prev/next
  // arrows so the user can step between stages/originators without re-clicking.
  const stageDrills = useMemo<DrillTarget[]>(
    () =>
      stageData.map((s) => ({
        dimension: "bro_by_stage",
        stage: s.name,
        title: `Open BROs in ${s.name}`,
      })),
    [stageData],
  );

  const originatorDrills = useMemo<DrillTarget[]>(() => {
    const out: DrillTarget[] = [];
    for (const o of originatorData) {
      if (o.name === OTHER_ORIGINATOR) {
        out.push({
          dimension: "bro_by_originator",
          owner: OTHER_ORIGINATOR,
          title: "Open BROs — other originators",
        });
        continue;
      }
      const full = fullNameFromFirst(o.name, ownerNames);
      if (!full) continue;
      out.push({
        dimension: "bro_by_originator",
        owner: full,
        title: `Open BROs originated by ${o.name}`,
      });
    }
    return out;
  }, [originatorData, ownerNames]);

  const showTrend = range.buckets.length > 1;

  // ── Render ─────────────────────────────────────────────────────────────────

  return (
    <>
      <PageHeader
        title="Weekly stats"
        subtitle={`${TEAM_CONFIG[team].label} Group`}
        actions={
          <>
            {outreachConnected !== null && (
              <span
                className={
                  "inline-flex items-center gap-1.5 text-xs rounded-sm px-3 h-9 border " +
                  (outreachConnected
                    ? "text-ok bg-ok-soft border-ok/20"
                    : "text-warn bg-warn-soft border-warn/20")
                }
              >
                <span
                  className={
                    "w-1.5 h-1.5 rounded-full " +
                    (outreachConnected ? "bg-ok" : "bg-warn")
                  }
                />
                Outreach {outreachConnected ? "connected" : "not connected"}
              </span>
            )}
            {sfConnected !== null && (
              <ConnectSalesforce
                connected={sfConnected}
                onDisconnect={handleSfDisconnect}
              />
            )}
          </>
        }
      />
      <PageContent>
        {/* Top controls */}
        <div className="flex items-center justify-between flex-wrap gap-3 mb-3">
          <RangePicker
            value={preset}
            trailingN={trailingN}
            onChange={(p, n) => {
              setPreset(p);
              setTrailingN(n);
            }}
          />
          <div className="flex items-center gap-3">
            <div className="flex gap-0.5 bg-surface-4 rounded-sm p-0.5 w-fit">
              {(["small_ma", "cdm"] as StatsTeam[]).map((t) => (
                <button
                  key={t}
                  onClick={() => setTeam(t)}
                  className={
                    team === t
                      ? "px-3 py-1.5 text-sm font-normal rounded-sm bg-navy text-white"
                      : "px-3 py-1.5 text-sm font-normal rounded-sm text-ink-secondary hover:bg-surface-3 hover:text-ink"
                  }
                >
                  {TEAM_CONFIG[t].label}
                </button>
              ))}
            </div>
            <Button variant="primary" size="md" onClick={handleRefresh}>
              Refresh
            </Button>
            <CdmTeamBadge team={team} />
          </div>
        </div>
        <p className="text-sm text-ink-secondary mb-8">
          Showing <span className="text-ink">{range.label}</span>
        </p>

        {sfConnected === false && (
          <p className="text-sm text-ink-secondary mb-6">
            Salesforce is not connected. Connect to see stats.
          </p>
        )}

        {/* ── ACTIVITY SUMMARY ─────────────────────────────────────────────── */}
        <SectionHeader title="Activity summary" color="bg-blue-500" />

        {sfConnected === true && statsLoading && !data && <LoadingSpinner />}
        {sfConnected === true && statsError && (
          <div className="bg-danger-soft border border-danger/20 rounded-md p-4 text-sm text-danger mb-6">
            {statsError}
          </div>
        )}

        {sfConnected === true && data && (
          <>
            <div className="grid grid-cols-2 md:grid-cols-5 gap-4 mb-10">
              <KpiCard
                label="Total outreach"
                sublabel={`${fmtNumber(data.kpis.e1)} E1 · ${fmtNumber(data.kpis.rce1)} RCE1 · ${fmtNumber(data.kpis.de1)} D-E1`}
                value={fmtNumber(data.kpis.totalOutreach)}
              />
              <KpiCard
                label="Total calls"
                sublabel="C1 + RCC"
                value={fmtNumber(data.kpis.totalCalls)}
              />
              <KpiCard
                label="Conversion"
                sublabel={`${fmtNumber(data.conversion.team.c1)} calls / ${fmtNumber(data.conversion.team.outreach)} outreach`}
                value={fmtPct(data.conversion.team.rate)}
              />
              <KpiCard
                label="F2F this year"
                sublabel={`${fmtNumber(data.kpis.totalF2F)} in selected range`}
                value={fmtNumber(data.kpis.f2fThisYear)}
              />
              <KpiCard
                label="Total open BRO"
                sublabel="All stages combined"
                value={fmtMoney(data.kpis.totalOpenBRO)}
              />
            </div>

            {range.weeks > 1 && (
              <div className="mb-10">
                <h3 className="text-[13px] text-ink-secondary mb-3">
                  Weekly averages
                </h3>
                <div className="grid grid-cols-2 gap-4">
                  <KpiCard
                    label="Avg outreach / week"
                    sublabel={`over ${range.weeks} weeks`}
                    value={(data.kpis.totalOutreach / range.weeks).toFixed(1)}
                  />
                  <KpiCard
                    label="Avg calls / week"
                    sublabel={`over ${range.weeks} weeks`}
                    value={(data.kpis.totalCalls / range.weeks).toFixed(1)}
                  />
                </div>
              </div>
            )}

            {/* ── ACTION ITEMS ───────────────────────────────────────────── */}
            <SectionHeader title="Action items" color="bg-red-500" />

            <div className="grid grid-cols-1 lg:grid-cols-2 gap-4 mb-10">
              <ActionCard
                pill="WARM"
                tone="warm"
                value={
                  engagement ? fmtNumber(engagement.totals.multiOpenCount) : "—"
                }
                title="Highly engaged — opened an email 3+ times"
                subtitle={
                  !outreachConnected
                    ? "Outreach not connected — connect to see warm leads."
                    : engagementError
                    ? engagementError
                    : engagementLoading
                    ? "Loading..."
                    : engagement
                    ? `${engagement.totals.multiOpenCount} prospect${engagement.totals.multiOpenCount === 1 ? "" : "s"} with a single email opened 3+ times` +
                      (engagement.cdm && engagement.cdm.unmatchedOwners.length > 0
                        ? ` · ⚠ couldn't find Outreach mailbox for: ${engagement.cdm.unmatchedOwners.join(", ")}`
                        : "")
                    : undefined
                }
              >
                {engagement &&
                  engagement.multiOpens.slice(0, 10).map((m) => (
                    <ActionRow
                      key={m.prospectId}
                      title={
                        `${m.firstName} ${m.lastName}`.trim() || "(unknown)"
                      }
                      subtitle={`${m.company || "—"} · sent ${daysAgo(m.sentAt)}`}
                      right={
                        <span className="text-ink tabular-nums">
                          {m.openCount} opens
                        </span>
                      }
                    />
                  ))}
              </ActionCard>
            </div>

            {/* ── TEAM BREAKDOWN ─────────────────────────────────────────── */}
            <SectionHeader title="Team breakdown" color="bg-navy" />

            <div className="grid grid-cols-1 lg:grid-cols-2 gap-6 mb-6">
              <ChartCard title="Outreach by person">
                <ResponsiveContainer width="100%" height={260}>
                  <BarChart data={outreachByPersonData} margin={{ top: 24, right: 16, left: 0, bottom: 5 }}>
                    <CartesianGrid stroke={LINE} vertical={false} />
                    <XAxis dataKey="name" tick={TICK} axisLine={false} tickLine={false} interval={xInterval(outreachByPersonData.length)} minTickGap={12} />
                    <YAxis tick={TICK} axisLine={false} tickLine={false} allowDecimals={false} />
                    <Tooltip contentStyle={TOOLTIP_STYLE} cursor={TOOLTIP_CURSOR} />
                    <Bar
                      dataKey="Outreach"
                      fill={BLUE}
                      radius={BAR_RADIUS}
                      cursor="pointer"
                      onClick={(d) =>
                        openOwnerDrill(
                          d as { name?: string },
                          { dimension: "outreach_by_person" },
                          (n) => `Outreach by ${n}`,
                        )
                      }
                    >
                      <LabelList dataKey="Outreach" position="top" style={labelStyle} />
                    </Bar>
                  </BarChart>
                </ResponsiveContainer>
              </ChartCard>

              <ChartCard title={showTrend ? "Outreach trend" : "E1 / RCE1 / D-E1"}>
                {showTrend ? (
                  <ResponsiveContainer width="100%" height={260}>
                    <BarChart data={trendData} margin={{ top: 24, right: 16, left: 0, bottom: 5 }}>
                      <CartesianGrid stroke={LINE} vertical={false} />
                      <XAxis dataKey="name" tick={TICK} axisLine={false} tickLine={false} interval={xInterval(trendData.length)} minTickGap={12} />
                      <YAxis tick={TICK} axisLine={false} tickLine={false} allowDecimals={false} />
                      <Tooltip contentStyle={TOOLTIP_STYLE} cursor={TOOLTIP_CURSOR} />
                      <Bar dataKey="Outreach" fill={BLUE} radius={BAR_RADIUS} />
                    </BarChart>
                  </ResponsiveContainer>
                ) : (
                  <ResponsiveContainer width="100%" height={260}>
                    <BarChart data={e1VsRce1Data} margin={{ top: 24, right: 16, left: 0, bottom: 5 }}>
                      <CartesianGrid stroke={LINE} vertical={false} />
                      <XAxis dataKey="name" tick={TICK} axisLine={false} tickLine={false} interval={xInterval(e1VsRce1Data.length)} minTickGap={12} />
                      <YAxis tick={TICK} axisLine={false} tickLine={false} allowDecimals={false} />
                      <Tooltip contentStyle={TOOLTIP_STYLE} cursor={TOOLTIP_CURSOR} />
                      <Legend wrapperStyle={{ fontSize: 12, color: "#5F5E5A" }} iconType="square" iconSize={8} />
                      <Bar
                        dataKey="E1"
                        fill={BLUE}
                        radius={BAR_RADIUS}
                        cursor="pointer"
                        onClick={(d) =>
                          openOwnerDrill(
                            d as { name?: string },
                            { dimension: "e1_by_person" },
                            (n) => `E1 by ${n}`,
                          )
                        }
                      />
                      <Bar
                        dataKey="RCE1"
                        fill={GREEN}
                        radius={BAR_RADIUS}
                        cursor="pointer"
                        onClick={(d) =>
                          openOwnerDrill(
                            d as { name?: string },
                            { dimension: "rce1_by_person" },
                            (n) => `RCE1 by ${n}`,
                          )
                        }
                      />
                      <Bar
                        dataKey="D-E1"
                        fill={ORANGE}
                        radius={BAR_RADIUS}
                        cursor="pointer"
                        onClick={(d) =>
                          openOwnerDrill(
                            d as { name?: string },
                            { dimension: "de1_by_person" },
                            (n) => `D-E1 by ${n}`,
                          )
                        }
                      />
                    </BarChart>
                  </ResponsiveContainer>
                )}
              </ChartCard>
            </div>

            <div className="grid grid-cols-1 lg:grid-cols-2 gap-6 mb-6">
              <ChartCard title="Calls + F2F by person">
                <ResponsiveContainer width="100%" height={260}>
                  <BarChart data={callsF2FByPersonData} margin={{ top: 24, right: 16, left: 0, bottom: 5 }}>
                    <CartesianGrid stroke={LINE} vertical={false} />
                    <XAxis dataKey="name" tick={TICK} axisLine={false} tickLine={false} interval={xInterval(callsF2FByPersonData.length)} minTickGap={12} />
                    <YAxis tick={TICK} axisLine={false} tickLine={false} allowDecimals={false} />
                    <Tooltip contentStyle={TOOLTIP_STYLE} cursor={TOOLTIP_CURSOR} />
                    <Legend wrapperStyle={{ fontSize: 12, color: "#5F5E5A" }} iconType="square" iconSize={8} />
                    <Bar
                      dataKey="C1"
                      fill={BLUE}
                      radius={BAR_RADIUS}
                      cursor="pointer"
                      onClick={(d) =>
                        openOwnerDrill(
                          d as { name?: string },
                          { dimension: "calls_by_person", callType: "c1" },
                          (n) => `C1 calls by ${n}`,
                        )
                      }
                    />
                    <Bar
                      dataKey="RCC"
                      fill={TEAL}
                      radius={BAR_RADIUS}
                      cursor="pointer"
                      onClick={(d) =>
                        openOwnerDrill(
                          d as { name?: string },
                          { dimension: "calls_by_person", callType: "rcc" },
                          (n) => `RCC calls by ${n}`,
                        )
                      }
                    />
                    <Bar
                      dataKey="F2F"
                      fill={ORANGE}
                      radius={BAR_RADIUS}
                      cursor="pointer"
                      onClick={(d) =>
                        openOwnerDrill(
                          d as { name?: string },
                          { dimension: "calls_by_person", callType: "f2f" },
                          (n) => `F2F by ${n}`,
                        )
                      }
                    />
                  </BarChart>
                </ResponsiveContainer>
              </ChartCard>

              <ChartCard title="C1 to outreach">
                <ResponsiveContainer width="100%" height={260}>
                  <BarChart
                    data={data.conversion.byPerson.map((p) => ({
                      name: firstName(p.owner),
                      Rate: parseFloat((p.rate * 100).toFixed(1)),
                    }))}
                    margin={{ top: 24, right: 16, left: 0, bottom: 5 }}
                  >
                    <CartesianGrid stroke={LINE} vertical={false} />
                    <XAxis dataKey="name" tick={TICK} axisLine={false} tickLine={false} interval={xInterval(data.conversion.byPerson.length)} minTickGap={12} />
                    <YAxis tick={TICK} axisLine={false} tickLine={false} tickFormatter={(v) => `${v}%`} />
                    <Tooltip contentStyle={TOOLTIP_STYLE} cursor={TOOLTIP_CURSOR} formatter={(v) => `${v}%`} />
                    <Bar
                      dataKey="Rate"
                      fill={GREEN}
                      radius={BAR_RADIUS}
                      cursor="pointer"
                      onClick={(d) =>
                        openOwnerDrill(
                          d as { name?: string },
                          { dimension: "conversion_by_person" },
                          (n) => `Calls converted by ${n}`,
                        )
                      }
                    >
                      <LabelList dataKey="Rate" position="top" formatter={(v: number) => `${v}%`} style={labelStyle} />
                    </Bar>
                  </BarChart>
                </ResponsiveContainer>
              </ChartCard>
            </div>

            {/* ── OUTREACH QUALITY ("BS") ────────────────────────────────── */}
            {/* What share of outreach went to companies failing two of the
                three checks. Still inside Team Breakdown. */}
            {quality && (
              <>
                <div className="grid grid-cols-1 lg:grid-cols-2 gap-6 mb-6">
                  <ChartCard
                    title="BS meter"
                    actions={
                      <div className="flex items-center gap-3">
                        <label className="flex cursor-pointer items-center gap-1.5 text-xs text-ink-secondary">
                          <input type="checkbox" className="h-3.5 w-3.5 accent-[#1A1A1A]" checked={showWarn} onChange={(e) => setShowWarn(e.target.checked)} />
                          Show potential
                        </label>
                        <button
                          type="button"
                          onClick={() => setRulesOpen(true)}
                          className="text-xs text-ink-secondary hover:text-ink transition-colors"
                        >
                          Rules
                        </button>
                      </div>
                    }
                  >
                    {quality.totals.sent === 0 ? (
                      <p className="py-16 text-center text-sm text-ink-muted">
                        No outreach in this period.
                      </p>
                    ) : (
                      <>
                        <div className="relative">
                          <ResponsiveContainer width="100%" height={200}>
                            <PieChart>
                              <Pie
                                data={qualityDonutData}
                                dataKey="value"
                                nameKey="name"
                                innerRadius="66%"
                                outerRadius="92%"
                                startAngle={90}
                                endAngle={-270}
                                paddingAngle={2}
                                strokeWidth={2}
                                stroke="#FFFFFF"
                                cursor={quality.totals.bs > 0 || (showWarn && quality.totals.warn > 0) ? "pointer" : "default"}
                                onClick={(slice) => openQualitySlice(slice as { name?: string; payload?: { name?: string } })}
                              >
                                {qualityDonutData.map((slice) => (
                                  <Cell key={slice.name} fill={slice.fill} />
                                ))}
                              </Pie>
                              <Tooltip
                                contentStyle={TOOLTIP_STYLE}
                                formatter={(v: number, n) => [
                                  `${fmtNumber(v)} ${v === 1 ? "email" : "emails"}`,
                                  n,
                                ]}
                              />
                            </PieChart>
                          </ResponsiveContainer>

                          {/* Hero number, centred in the donut hole. */}
                          <div className="pointer-events-none absolute inset-0 flex flex-col items-center justify-center">
                            <span className="text-2xl font-normal tabular-nums text-ink">
                              {fmtPct(quality.totals.rate)}
                            </span>
                            <span className="mt-0.5 text-xs text-ink-muted">
                              flagged
                            </span>
                          </div>
                        </div>

                        <p className="mt-1 text-center text-xs text-ink-secondary tabular-nums">
                          {fmtNumber(quality.totals.bs)} of{" "}
                          {fmtNumber(quality.totals.sent)} emails
                          {showWarn ? ` · ${fmtNumber(quality.totals.warn ?? 0)} potential (one check failed)` : ""}
                        </p>

                        {/* Legend — identity is never colour-alone. */}
                        <div className="mt-3 flex items-center justify-center gap-4 text-xs text-ink-secondary">
                          <span className="inline-flex items-center gap-1.5">
                            <span
                              className="h-2 w-2 rounded-sm"
                              style={{ background: FLAGGED }}
                            />
                            Flagged
                          </span>
                          {showWarn ? (
                            <span className="inline-flex items-center gap-1.5">
                              <span className="h-2 w-2 rounded-sm" style={{ background: WARN }} />
                              Potential
                            </span>
                          ) : null}
                          <span className="inline-flex items-center gap-1.5">
                            <span
                              className="h-2 w-2 rounded-sm"
                              style={{ background: CLEAN }}
                            />
                            Clean
                          </span>
                        </div>

                        {quality.totals.bs > 0 && (
                          <p className="mt-3 border-t border-line pt-3 text-center text-xs text-ink-muted">
                            <span>Reasons cited</span>
                            <span className="mt-1 block tabular-nums text-ink-secondary">
                              {(
                                ["geography", "founded", "employees"] as QualityFlagKey[]
                              )
                                .filter((k) => quality.reasonCounts[k] > 0)
                                .map(
                                  (k) =>
                                    `${QUALITY_FLAG_LABELS[k]} ${quality.reasonCounts[k]}`,
                                )
                                .join(" · ")}
                            </span>
                          </p>
                        )}

                        {!quality.foundedFieldAvailable && (
                          <p className="mt-3 text-center text-xs text-ink-secondary">
                            Year founded is unavailable in Salesforce — scored on
                            geography and headcount only.
                          </p>
                        )}

                        {quality.unscoreable > 0 && (
                          <p className="mt-2 text-center text-xs text-ink-muted">
                            {fmtNumber(quality.unscoreable)} more{" "}
                            {quality.unscoreable === 1 ? "email has" : "emails have"}{" "}
                            no linked account and could not be scored.
                          </p>
                        )}
                      </>
                    )}
                  </ChartCard>

                  <ChartCard title={`Flagged outreach by ${bucketNoun}`}>
                    <ResponsiveContainer width="100%" height={260}>
                      <BarChart
                        data={qualityBucketData}
                        margin={{ top: 24, right: 16, left: 0, bottom: 5 }}
                      >
                        <CartesianGrid stroke={LINE} vertical={false} />
                        <XAxis dataKey="name" tick={TICK} axisLine={false} tickLine={false} interval={xInterval(qualityBucketData.length)} minTickGap={12} />
                        <YAxis tick={TICK} axisLine={false} tickLine={false} allowDecimals={false} />
                        <Tooltip
                          contentStyle={TOOLTIP_STYLE}
                          cursor={TOOLTIP_CURSOR}
                          formatter={(v: number, n) => [fmtNumber(v), n]}
                          labelFormatter={(label, payload) => {
                            const row = payload?.[0]?.payload as
                              | { Sent?: number; Rate?: number }
                              | undefined;
                            if (!row) return String(label);
                            return `${label} — ${fmtPct(row.Rate ?? 0)} of ${fmtNumber(
                              row.Sent ?? 0,
                            )}`;
                          }}
                        />
                        <Legend wrapperStyle={{ fontSize: 12, color: "#5F5E5A" }} iconType="square" iconSize={8} />
                        {/*
                          No white stroke between these two stacked segments.
                          A healthy team's flagged share is ~1% of a 200-email
                          week — a 2-3px sliver — and a 2px surface gap paints
                          straight over it. The two fills are far enough apart
                          in colour (CVD ΔE 27.7) to read without a gap.

                          minPointSize keeps a non-zero flagged count visible
                          at ~3px instead of vanishing. It marks "not zero",
                          and the exact figure is on the label above the bar.
                        */}
                        <Bar
                          dataKey="Clean"
                          stackId="q"
                          fill={CLEAN}
                          cursor="pointer"
                          onClick={(d) => openQualityBucket(d as BucketClick)}
                        />
                        {showWarn ? (
                          <Bar
                            dataKey="Potential"
                            stackId="q"
                            fill={WARN}
                            cursor="pointer"
                            onClick={(d) => openQualityBucket(d as BucketClick, "warn")}
                          />
                        ) : null}
                        <Bar
                          dataKey="Flagged"
                          stackId="q"
                          fill={FLAGGED}
                          minPointSize={3}
                          radius={BAR_RADIUS}
                          cursor="pointer"
                          onClick={(d) => openQualityBucket(d as BucketClick)}
                        >
                          <LabelList
                            dataKey="Rate"
                            position="top"
                            formatter={fmtBarPct}
                            style={labelStyle}
                          />
                        </Bar>
                      </BarChart>
                    </ResponsiveContainer>
                    {partialLastBucket && (
                      <p className="mt-2 text-xs text-ink-muted">
                        The final {bucketNoun} stops at today, so its volume reads
                        low. The percentage is still comparable.
                      </p>
                    )}
                  </ChartCard>
                </div>

                <div className="mb-10">
                  <ChartCard title="By sender">
                    {qualityByPerson.length === 0 ? (
                      <p className="py-8 text-center text-sm text-ink-muted">
                        No outreach in this period.
                      </p>
                    ) : (
                      <Table>
                        <Table.Head>
                          <Table.HeadRow>
                            <Table.HeadCell>Sender</Table.HeadCell>
                            <Table.HeadCell className="text-right">
                              Emails sent
                            </Table.HeadCell>
                            <Table.HeadCell className="text-right">
                              Flagged
                            </Table.HeadCell>
                            {showWarn ? (
                              <Table.HeadCell className="text-right">
                                Potential
                              </Table.HeadCell>
                            ) : null}
                            {senderScores.size > 0 ? (
                              <>
                                <Table.HeadCell className="text-right" title="Replies from companies passing all 3 checks, per 100 tracked sends, last 12 months">
                                  Clean replies / 100
                                </Table.HeadCell>
                                <Table.HeadCell className="text-right" title="Share of replies that became a C1 or RCC within 90 days, last 12 months">
                                  Reply → call
                                </Table.HeadCell>
                              </>
                            ) : null}
                          </Table.HeadRow>
                        </Table.Head>
                        <Table.Body>
                          {qualityByPerson.map((p) => (
                            <Table.Row
                              key={p.owner}
                              className={p.bs > 0 ? "cursor-pointer" : ""}
                              onClick={() => openQualityPerson(p.owner)}
                            >
                              <Table.Cell className="font-medium text-ink">
                                {p.owner}
                              </Table.Cell>
                              <Table.Cell className="text-right tabular-nums text-ink-secondary">
                                {fmtNumber(p.sent)}
                              </Table.Cell>
                              {/* Count and share of that sender's emails, in the tier's colour. */}
                              <Table.Cell
                                className={`text-right tabular-nums ${p.bs > 0 ? "text-danger" : "text-ink-muted"}`}
                              >
                                {fmtNumber(p.bs)} · {fmtPct(p.rate)}
                              </Table.Cell>
                              {showWarn ? (
                                <Table.Cell
                                  className={`text-right tabular-nums ${(p.warn ?? 0) > 0 ? "cursor-pointer text-[#8A6A1A] underline decoration-dotted" : "text-ink-muted"}`}
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    openQualityPerson(p.owner, "warn");
                                  }}
                                >
                                  {fmtNumber(p.warn ?? 0)} · {fmtPct(p.sent > 0 ? (p.warn ?? 0) / p.sent : 0)}
                                </Table.Cell>
                              ) : null}
                              {senderScores.size > 0 ? (
                                <>
                                  <Table.Cell className="text-right tabular-nums text-ink">
                                    {senderScores.get(p.owner) ? senderScores.get(p.owner)!.cleanPer100.toFixed(1) : <span className="text-ink-muted">–</span>}
                                  </Table.Cell>
                                  <Table.Cell className="text-right tabular-nums text-ink-secondary">
                                    {senderScores.get(p.owner)?.replyToCall != null ? `${Math.round(senderScores.get(p.owner)!.replyToCall! * 100)}%` : <span className="text-ink-muted">–</span>}
                                  </Table.Cell>
                                </>
                              ) : null}
                            </Table.Row>
                          ))}
                        </Table.Body>
                      </Table>
                    )}
                  </ChartCard>
                </div>
              </>
            )}

            {/* ── BEST SEND TIMES ────────────────────────────────────────── */}
            <SectionHeader title="Best send times (ET)" color="bg-green-500" />

            <div className="bg-white rounded-md border border-line p-5 mb-10">
              {!outreachConnected ? (
                <p className="text-sm text-ink-secondary">
                  Connect Outreach.io to see the send-times heatmap.
                </p>
              ) : engagementLoading && !engagement ? (
                <p className="text-sm text-ink-secondary">Loading engagement data…</p>
              ) : engagementError ? (
                <p className="text-sm text-danger">{engagementError}</p>
              ) : engagement && engagement.totals.mailings === 0 ? (
                <div>
                  <p className="text-sm text-ink-secondary">
                    No sends in this range yet. Try a wider range.
                  </p>
                  {engagement.debug && (
                    <pre className="text-xs text-ink-muted mt-3 bg-surface-3 rounded-sm p-2 overflow-x-auto whitespace-pre-wrap">
                      {[
                        `Outreach returned ${engagement.debug.rawCount} raw mailings, ${engagement.debug.withDeliveredAt} with deliveredAt, ${engagement.debug.withProspectId} with prospectId.`,
                        `Requested: ${engagement.debug.requestedRange.start} → ${engagement.debug.requestedRange.end}`,
                        `createdAt span: ${engagement.debug.earliestCreatedAt ?? "—"} → ${engagement.debug.latestCreatedAt ?? "—"}`,
                        `In range: ${engagement.debug.countInRange} · Before: ${engagement.debug.countBeforeRange} · After: ${engagement.debug.countAfterRange}`,
                        `Relationship keys on first record: ${engagement.debug.sampleRelationshipKeys.join(", ") || "(none)"}`,
                        `Sample dates: ${engagement.debug.sampleDates.join(", ")}`,
                        `States: ${JSON.stringify(engagement.debug.stateBreakdown)}`,
                      ].join("\n")}
                    </pre>
                  )}
                </div>
              ) : engagement ? (
                <Heatmap data={engagement.heatmap} />
              ) : null}
            </div>

            {/* ── BRO PIPELINE ───────────────────────────────────────────── */}
            <SectionHeader
              title="BRO pipeline"
              color="bg-purple-500"
              subtitle="current open snapshot"
            />

            <div className="grid grid-cols-1 lg:grid-cols-2 gap-6 mb-8">
              <ChartCard title="Open BRO by originator">
                <ResponsiveContainer width="100%" height={260}>
                  <BarChart data={originatorData} margin={{ top: 24, right: 16, left: 0, bottom: 5 }}>
                    <CartesianGrid stroke={LINE} vertical={false} />
                    <XAxis dataKey="name" tick={TICK} axisLine={false} tickLine={false} interval={xInterval(originatorData.length)} minTickGap={12} />
                    <YAxis tick={TICK} axisLine={false} tickLine={false} tickFormatter={(v) => fmtMoney(Number(v))} />
                    <Tooltip contentStyle={TOOLTIP_STYLE} cursor={TOOLTIP_CURSOR} formatter={(v) => fmtMoney(Number(v))} />
                    <Bar
                      dataKey="Amount"
                      fill={BLUE}
                      radius={BAR_RADIUS}
                      cursor="pointer"
                      onClick={(d) => {
                        const name = (d as { name?: string })?.name;
                        if (name === OTHER_ORIGINATOR) {
                          setDrill({
                            dimension: "bro_by_originator",
                            owner: OTHER_ORIGINATOR,
                            title: "Open BROs — other originators",
                          });
                          return;
                        }
                        openOwnerDrill(
                          d as { name?: string },
                          { dimension: "bro_by_originator" },
                          (n) => `Open BROs originated by ${n}`,
                        );
                      }}
                    >
                      <LabelList
                        dataKey="Amount"
                        position="top"
                        formatter={(v: number) => fmtMoney(Number(v))}
                        style={labelStyle}
                      />
                    </Bar>
                  </BarChart>
                </ResponsiveContainer>
              </ChartCard>

              <ChartCard title="All BRO by stage">
                <ResponsiveContainer width="100%" height={260}>
                  <BarChart data={stageData} margin={{ top: 24, right: 16, left: 0, bottom: 5 }}>
                    <CartesianGrid stroke={LINE} vertical={false} />
                    <XAxis dataKey="name" tick={{ ...TICK, fontSize: 11 }} axisLine={false} tickLine={false} interval={xInterval(stageData.length)} minTickGap={12} />
                    <YAxis tick={TICK} axisLine={false} tickLine={false} tickFormatter={(v) => fmtMoney(Number(v))} />
                    <Tooltip contentStyle={TOOLTIP_STYLE} cursor={TOOLTIP_CURSOR} formatter={(v) => fmtMoney(Number(v))} />
                    <Bar
                      dataKey="Amount"
                      fill={BLUE}
                      radius={BAR_RADIUS}
                      cursor="pointer"
                      onClick={(d) => {
                        const stage = (d as { name?: string })?.name;
                        if (stage) {
                          setDrill({
                            dimension: "bro_by_stage",
                            stage,
                            title: `Open BROs in ${stage}`,
                          });
                        }
                      }}
                    >
                      <LabelList
                        dataKey="Amount"
                        position="top"
                        formatter={(v: number) => fmtMoney(Number(v))}
                        style={labelStyle}
                      />
                    </Bar>
                  </BarChart>
                </ResponsiveContainer>
              </ChartCard>
            </div>
          </>
        )}

        {drill && (
          <DrillModal
            target={drill}
            siblings={
              drill.dimension === "bro_by_stage"
                ? stageDrills
                : drill.dimension === "bro_by_originator"
                  ? originatorDrills
                  : []
            }
            onNavigate={setDrill}
            starredIds={starredIds}
            onToggleStar={toggleStar}
            rangeStart={range.start}
            rangeEnd={range.end}
            team={team}
            onClose={() => setDrill(null)}
          />
        )}

        <SpendCard />

        <OutreachQualityModal
          target={qualityTarget}
          team={team}
          onClose={() => setQualityTarget(null)}
          // A backfilled field changes the score, so refresh the charts too.
          onDataChanged={loadStats}
        />

        <OutreachQualityRules
          open={rulesOpen}
          onClose={() => setRulesOpen(false)}
          thresholds={quality?.thresholds ?? null}
          onSaved={loadStats}
        />
      </PageContent>
    </>
  );
}

// ── Small presentational components ──────────────────────────────────────────

// `color` is kept for API compatibility; section headings carry no coloured
// bar (DESIGN.md §6: headings sit outside the card, regular weight).
function SectionHeader({
  title,
  subtitle,
}: {
  title: string;
  color: string;
  subtitle?: string;
}) {
  return (
    <div className="flex items-baseline gap-2 mb-4">
      <h2 className="text-lg font-normal text-ink">{title}</h2>
      {subtitle && (
        <span className="text-[13px] text-ink-secondary">· {subtitle}</span>
      )}
    </div>
  );
}

function LoadingSpinner() {
  return (
    <div className="flex justify-center py-12">
      <div className="animate-spin rounded-full h-8 w-8 border-2 border-line border-t-ink" />
    </div>
  );
}

function KpiCard({
  label,
  sublabel,
  value,
  accent,
}: {
  label: string;
  sublabel: string;
  value: string;
  accent?: string;
}) {
  return (
    <div className="bg-white rounded-md border border-line p-5">
      <p className="text-[13px] text-ink-secondary">{label}</p>
      <p className={`text-2xl font-normal mt-2 tabular-nums ${accent ?? "text-ink"}`}>
        {value}
      </p>
      <p className="text-[13px] text-ink-muted mt-1">{sublabel}</p>
    </div>
  );
}

function ChartCard({
  title,
  actions,
  children,
}: {
  title: string;
  actions?: React.ReactNode;
  children: React.ReactNode;
}) {
  return (
    <div className="bg-white rounded-md border border-line p-5">
      <div className="mb-3 flex items-start justify-between gap-3">
        <h3 className="text-[15px] font-medium text-ink">{title}</h3>
        {actions}
      </div>
      {children}
    </div>
  );
}

function CdmTeamBadge({ team }: { team: StatsTeam }) {
  const cfg = TEAM_CONFIG[team];
  return (
    <div className="relative group inline-block">
      <span className="inline-flex items-center gap-2 text-xs font-normal text-ink bg-white border border-line-strong rounded-sm px-3 py-1.5 cursor-help select-none">
        <span className="w-1.5 h-1.5 rounded-full bg-ink-muted" />
        {cfg.label} team
        <svg className="w-3 h-3 text-ink-muted" fill="none" stroke="currentColor" viewBox="0 0 24 24">
          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.5} d="M13 16h-1v-4h-1m1-4h.01M21 12a9 9 0 11-18 0 9 9 0 0118 0z" />
        </svg>
      </span>
      <div className="absolute right-0 top-full mt-2 w-56 bg-white rounded-md border border-line shadow-xl p-3 opacity-0 invisible group-hover:opacity-100 group-hover:visible transition-opacity z-20 pointer-events-none">
        <p className="text-xs text-ink-secondary mb-2">Team members</p>
        <ul className="text-sm text-ink space-y-1">
          {cfg.ownerNames.map((n) => (
            <li key={n} className="flex items-center gap-2">
              <span className="w-1.5 h-1.5 rounded-full bg-ink-muted" />
              {n}
            </li>
          ))}
        </ul>
      </div>
    </div>
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// Drill modal — fetches /api/salesforce/stats/drill and renders the company
// table for the clicked bar.
// ─────────────────────────────────────────────────────────────────────────────

// ── Deal Doc state (uploaded memo/teaser + AI metrics) ───────────────────────

type DocState =
  | { status: "loading" }
  | { status: "uploading" }
  | { status: "none" }
  | { status: "found"; doc: DealDoc }
  | { status: "error"; message: string };

type EditableMetrics = {
  hq: string;
  revUsd: string;
  arrUsd: string;
  ebitda: string;
  numCustomers: string;
  growthRate: string;
  churn: string;
};

const METRIC_FIELDS: { key: keyof EditableMetrics; label: string }[] = [
  { key: "hq", label: "HQ" },
  { key: "revUsd", label: "Rev (USD)" },
  { key: "arrUsd", label: "ARR (USD)" },
  { key: "ebitda", label: "EBITDA" },
  { key: "numCustomers", label: "# Customers" },
  { key: "growthRate", label: "Growth rate" },
  { key: "churn", label: "Churn" },
];

const DOC_ACCEPT =
  ".pdf,.docx,.pptx,.xlsx,application/pdf,application/vnd.openxmlformats-officedocument.wordprocessingml.document,application/vnd.openxmlformats-officedocument.presentationml.presentation,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";

const EXT_TO_MIME: Record<string, string> = {
  pdf: "application/pdf",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
};

// Prefer the file extension for the MIME (more reliable across browsers than
// File.type, which is sometimes empty), falling back to the browser's value.
function resolveMime(file: File): string {
  const ext = file.name.split(".").pop()?.toLowerCase() ?? "";
  return EXT_TO_MIME[ext] ?? file.type ?? "";
}

function DrillModal({
  target,
  siblings = [],
  onNavigate,
  starredIds,
  onToggleStar,
  rangeStart,
  rangeEnd,
  team,
  onClose,
}: {
  target: DrillTarget;
  siblings?: DrillTarget[];
  onNavigate?: (t: DrillTarget) => void;
  starredIds?: Set<string>;
  onToggleStar?: (opportunityId: string) => void;
  rangeStart: string;
  rangeEnd: string;
  team: StatsTeam;
  onClose: () => void;
}) {
  const [rows, setRows] = useState<DrillRow[] | null>(null);
  const [movingId, setMovingId] = useState<string | null>(null);
  const [moveError, setMoveError] = useState<string | null>(null);

  /** Move a BRO to another stage in Salesforce and reflect it in the table at once. */
  async function moveStage(opportunityId: string, stage: string) {
    setMovingId(opportunityId);
    setMoveError(null);
    try {
      const res = await fetch("/api/salesforce/opportunity-stage", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ opportunityId, stage }),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(body.error ?? "Could not move the opportunity");
      setRows((prev) => (prev ? prev.map((r) => (r.opportunityId === opportunityId ? { ...r, stage } : r)) : prev));
    } catch (err) {
      setMoveError(err instanceof Error ? err.message : "Could not move the opportunity");
    } finally {
      setMovingId(null);
    }
  }
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      setRows(null);
      setError(null);
      const params = new URLSearchParams({ dimension: target.dimension });
      if (target.owner) params.set("owner", target.owner);
      if (target.stage) params.set("stage", target.stage);
      if (target.callType) params.set("callType", target.callType);
      // BRO drills don't filter by date but the helper accepts them harmlessly.
      params.set("start", rangeStart);
      params.set("end", rangeEnd);
      params.set("team", team);
      try {
        const res = await fetch(
          `/api/salesforce/stats/drill?${params.toString()}`,
          { cache: "no-store" },
        );
        const body = await res.json();
        if (cancelled) return;
        if (!res.ok) {
          setError(body.error ?? "Failed to load drill data");
        } else {
          setRows((body.rows ?? []) as DrillRow[]);
        }
      } catch (err) {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : "Network error");
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [target, rangeStart, rangeEnd, team]);

  const isOpps =
    target.dimension === "bro_by_originator" ||
    target.dimension === "bro_by_stage";

  // ── Memo lookup (only for opportunity drills) ────────────────────────────
  // For each unique account name, fire one /api/memos/find request and store
  // the result. Outlook search is per-account; results render inline as a
  // "See Memo" link that opens the email in Outlook on the web.
  type MemoState =
    | { status: "loading" }
    | { status: "none" }
    | {
        status: "found";
        webLink: string;
        sentDateTime: string;
        hasAttachments: boolean;
      };
  const [memos, setMemos] = useState<Record<string, MemoState>>({});

  useEffect(() => {
    if (!rows || !isOpps) return;
    const uniqueAccounts = Array.from(
      new Set(
        rows
          .map((r) => r.accountName)
          .filter((n): n is string => !!n && n !== "(no account)"),
      ),
    );
    if (uniqueAccounts.length === 0) return;

    let cancelled = false;
    setMemos((prev) => {
      const next = { ...prev };
      for (const name of uniqueAccounts) {
        if (!next[name]) next[name] = { status: "loading" };
      }
      return next;
    });

    (async () => {
      // Fire all lookups in parallel; cap to avoid hammering Graph if there
      // are dozens of accounts.
      const BATCH = 6;
      for (let i = 0; i < uniqueAccounts.length; i += BATCH) {
        if (cancelled) return;
        const batch = uniqueAccounts.slice(i, i + BATCH);
        await Promise.all(
          batch.map(async (name) => {
            try {
              const res = await fetch(
                `/api/memos/find?accountName=${encodeURIComponent(name)}`,
                { cache: "no-store" },
              );
              if (!res.ok) {
                if (!cancelled) {
                  setMemos((prev) => ({
                    ...prev,
                    [name]: { status: "none" },
                  }));
                }
                return;
              }
              const data = await res.json();
              const m = data.memo;
              if (!cancelled) {
                setMemos((prev) => ({
                  ...prev,
                  [name]: m
                    ? {
                        status: "found",
                        webLink: m.webLink,
                        sentDateTime: m.sentDateTime,
                        hasAttachments: m.hasAttachments,
                      }
                    : { status: "none" },
                }));
              }
            } catch {
              if (!cancelled) {
                setMemos((prev) => ({ ...prev, [name]: { status: "none" } }));
              }
            }
          }),
        );
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [rows, isOpps]);

  function renderMemoCell(accountName: string) {
    const state = memos[accountName];
    if (!state || state.status === "loading") {
      return <span className="text-ink-muted text-xs">…</span>;
    }
    if (state.status === "none") {
      return <span className="text-ink-muted">—</span>;
    }
    const dateStr = state.sentDateTime
      ? new Date(state.sentDateTime).toLocaleDateString(undefined, {
          month: "short",
          day: "numeric",
        })
      : "";
    return (
      <a
        href={state.webLink}
        target="_blank"
        rel="noopener noreferrer"
        className="inline-flex items-center gap-1 text-info hover:underline whitespace-nowrap"
      >
        See memo
        {state.hasAttachments && <span className="text-xs">📎</span>}
        {dateStr && (
          <span className="text-xs text-ink-muted">· {dateStr}</span>
        )}
      </a>
    );
  }

  // ── Deal Docs (uploaded memo/teaser + AI metrics) ────────────────────────
  // Mirrors the memo machinery above, but keyed by accountId and fetched in a
  // single batched request. Lets the user upload/open/replace a stored PDF or
  // Office doc and view/edit the 7 auto-extracted metrics inline.
  const [docs, setDocs] = useState<Record<string, DocState>>({});
  const [expandedAcct, setExpandedAcct] = useState<string | null>(null);
  const [draft, setDraft] = useState<EditableMetrics | null>(null);
  const [savingMetrics, setSavingMetrics] = useState(false);

  // Stepping to another stage/originator swaps `target`; close any open metrics
  // panel so it doesn't linger over a row that isn't in the new table.
  useEffect(() => {
    setExpandedAcct(null);
    setDraft(null);
  }, [target]);

  useEffect(() => {
    if (!rows || !isOpps) return;
    const ids = Array.from(
      new Set(rows.map((r) => r.accountId).filter((x): x is string => !!x)),
    );
    if (ids.length === 0) return;

    let cancelled = false;
    setDocs((prev) => {
      const next = { ...prev };
      for (const id of ids) if (!next[id]) next[id] = { status: "loading" };
      return next;
    });

    (async () => {
      try {
        const res = await fetch(
          `/api/deal-docs/list?accountIds=${encodeURIComponent(ids.join(","))}`,
          { cache: "no-store" },
        );
        const body = res.ok ? await res.json() : { docs: {} };
        const found: Record<string, DealDoc> = body.docs ?? {};
        if (cancelled) return;
        setDocs((prev) => {
          const next = { ...prev };
          for (const id of ids) {
            // Don't clobber a row that's mid-upload.
            if (next[id]?.status === "uploading") continue;
            next[id] = found[id]
              ? { status: "found", doc: found[id] }
              : { status: "none" };
          }
          return next;
        });
      } catch {
        if (cancelled) return;
        setDocs((prev) => {
          const next = { ...prev };
          for (const id of ids) {
            if (next[id]?.status === "loading") next[id] = { status: "none" };
          }
          return next;
        });
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [rows, isOpps]);

  async function uploadDoc(accountId: string, accountName: string, file: File) {
    const mimeType = resolveMime(file);
    setDocs((p) => ({ ...p, [accountId]: { status: "uploading" } }));
    try {
      const signRes = await fetch("/api/deal-docs/sign-upload", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ accountId, mimeType }),
      });
      const signBody = await signRes.json();
      if (!signRes.ok) {
        throw new Error(signBody.error ?? "Could not start upload");
      }

      // PUT the file straight to Supabase Storage (multipart form, mirroring
      // the Supabase JS uploadToSignedUrl format) — never through our route,
      // so it bypasses Vercel's ~4.5MB request body limit.
      const form = new FormData();
      form.append("cacheControl", "3600");
      const typed =
        file.type === mimeType ? file : new Blob([file], { type: mimeType });
      form.append("", typed, file.name);
      const putRes = await fetch(signBody.signedUrl, {
        method: "PUT",
        headers: { "x-upsert": "true" },
        body: form,
      });
      if (!putRes.ok) throw new Error("Upload to storage failed");

      const saveRes = await fetch("/api/deal-docs/save", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          accountId,
          accountName,
          path: signBody.path,
          filename: file.name,
          mimeType,
          fileSize: file.size,
        }),
      });
      const saveBody = await saveRes.json();
      if (!saveRes.ok) throw new Error(saveBody.error ?? "Could not save");

      setDocs((p) => ({
        ...p,
        [accountId]: { status: "found", doc: saveBody.doc },
      }));
    } catch (err) {
      setDocs((p) => ({
        ...p,
        [accountId]: {
          status: "error",
          message: err instanceof Error ? err.message : "Upload failed",
        },
      }));
    }
  }

  function openMetrics(accountId: string) {
    if (expandedAcct === accountId) {
      setExpandedAcct(null);
      setDraft(null);
      return;
    }
    const state = docs[accountId];
    const doc = state?.status === "found" ? state.doc : null;
    setDraft({
      hq: doc?.hq ?? "",
      revUsd: doc?.revUsd ?? "",
      arrUsd: doc?.arrUsd ?? "",
      ebitda: doc?.ebitda ?? "",
      numCustomers: doc?.numCustomers ?? "",
      growthRate: doc?.growthRate ?? "",
      churn: doc?.churn ?? "",
    });
    setExpandedAcct(accountId);
  }

  async function saveMetrics(accountId: string) {
    if (!draft) return;
    setSavingMetrics(true);
    try {
      const res = await fetch("/api/deal-docs/metrics", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ accountId, metrics: draft }),
      });
      const body = await res.json();
      if (res.ok && body.doc) {
        setDocs((p) => ({
          ...p,
          [accountId]: { status: "found", doc: body.doc },
        }));
        setExpandedAcct(null);
        setDraft(null);
      }
    } finally {
      setSavingMetrics(false);
    }
  }

  function fileInputLabel(
    accountId: string,
    accountName: string,
    label: string,
  ) {
    return (
      <label className="cursor-pointer text-info hover:underline">
        {label}
        <input
          type="file"
          accept={DOC_ACCEPT}
          className="hidden"
          onChange={(e) => {
            const f = e.target.files?.[0];
            e.target.value = "";
            if (f) uploadDoc(accountId, accountName, f);
          }}
        />
      </label>
    );
  }

  function renderFileCell(accountId: string | null, accountName: string) {
    if (!accountId) return <span className="text-ink-muted">—</span>;
    const state = docs[accountId];
    if (!state || state.status === "loading") {
      return <span className="text-ink-muted text-xs">…</span>;
    }
    if (state.status === "uploading") {
      return (
        <span className="inline-flex items-center gap-1 text-ink-muted text-xs">
          <Loader2 className="h-3 w-3 animate-spin" strokeWidth={2} />
          Uploading…
        </span>
      );
    }
    if (state.status === "error") {
      return (
        <span className="inline-flex items-center gap-2 text-xs">
          <span className="text-danger">{state.message}</span>
          {fileInputLabel(accountId, accountName, "Retry")}
        </span>
      );
    }
    if (state.status === "none") {
      return fileInputLabel(accountId, accountName, "Upload");
    }
    // found
    return (
      <div className="inline-flex items-center gap-3 whitespace-nowrap">
        <a
          href={`/api/deal-docs/open?accountId=${encodeURIComponent(accountId)}`}
          target="_blank"
          rel="noopener noreferrer"
          className="inline-flex items-center gap-1 text-info hover:underline"
        >
          Open
          <ExternalLink className="h-3 w-3" strokeWidth={2} />
        </a>
        <button
          type="button"
          onClick={() => openMetrics(accountId)}
          className="inline-flex items-center gap-0.5 text-xs text-ink-muted hover:text-ink"
        >
          metrics
          <ChevronDown
            className={`h-3 w-3 transition-transform ${
              expandedAcct === accountId ? "rotate-180" : ""
            }`}
            strokeWidth={2}
          />
        </button>
        {fileInputLabel(accountId, accountName, "Replace")}
      </div>
    );
  }

  function renderMetricsEditor(accountId: string) {
    if (!draft) return null;
    const state = docs[accountId];
    const status =
      state?.status === "found" ? state.doc.extractionStatus : undefined;
    return (
      <div className="py-1">
        <div className="mb-2 flex items-center gap-3">
          <h4 className="text-[13px] text-ink-secondary">
            Key metrics
          </h4>
          {status === "failed" && (
            <span className="text-xs text-ink-muted">
              Couldn’t auto-read this file — enter manually
            </span>
          )}
          {status === "skipped" && (
            <span className="text-xs text-ink-muted">
              Auto-summary runs on PDFs — enter manually
            </span>
          )}
        </div>
        <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
          {METRIC_FIELDS.map((f) => (
            <label key={f.key} className="block">
              <span className="mb-1 block text-xs text-ink-muted">
                {f.label}
              </span>
              <Input
                value={draft[f.key]}
                onChange={(e) =>
                  setDraft((d) => (d ? { ...d, [f.key]: e.target.value } : d))
                }
                placeholder="—"
              />
            </label>
          ))}
        </div>
        <div className="mt-3 flex items-center gap-2">
          <Button
            size="sm"
            variant="secondary"
            loading={savingMetrics}
            onClick={() => saveMetrics(accountId)}
          >
            Save
          </Button>
          <Button
            size="sm"
            variant="ghost"
            onClick={() => {
              setExpandedAcct(null);
              setDraft(null);
            }}
          >
            Cancel
          </Button>
        </div>
      </div>
    );
  }

  // Custom stage ordering for opportunity drills (different from the
  // OPPORTUNITY_STAGES enum order — user preference for the stats UI).
  const STAGE_DISPLAY_ORDER = [
    "Incoming",
    "Pre-DD",
    "IOI",
    "LOI",
    "DD",
    "On Ice",
  ] as const;

  // Group opps by stage in the requested order. Rows with an unknown stage
  // bucket into "Other" at the end (rare, but defensive).
  const grouped = (() => {
    if (!rows || !isOpps) return null;
    const map = new Map<string, DrillRow[]>();
    for (const r of rows) {
      const key = r.stage ?? "Other";
      const arr = map.get(key) ?? [];
      arr.push(r);
      map.set(key, arr);
    }
    const sorted: Array<{ stage: string; rows: DrillRow[] }> = [];
    for (const stage of STAGE_DISPLAY_ORDER) {
      const arr = map.get(stage);
      if (arr && arr.length > 0) {
        sorted.push({ stage, rows: arr });
        map.delete(stage);
      }
    }
    // Anything left over (unknown stages)
    for (const [stage, arr] of map) {
      sorted.push({ stage, rows: arr });
    }
    return sorted;
  })();

  function renderTable(visibleRows: DrillRow[], includeStageColumn: boolean) {
    // Base 5 cols (Company, URL, Employees, Country, Founded) + optional Stage;
    // opps add Amount/Memo/File, non-opps add Last Activity. Used for the
    // expander span.
    const colCount = 5 + (includeStageColumn ? 1 : 0) + (isOpps ? 3 : 1);
    return (
      <Table>
        <Table.Head>
          <Table.HeadRow>
            <Table.HeadCell>Company</Table.HeadCell>
            <Table.HeadCell>URL</Table.HeadCell>
            <Table.HeadCell className="text-right">Employees</Table.HeadCell>
            <Table.HeadCell>Country</Table.HeadCell>
            <Table.HeadCell>Founded</Table.HeadCell>
            {includeStageColumn && <Table.HeadCell>Stage</Table.HeadCell>}
            {isOpps && (
              <Table.HeadCell className="text-right">Amount</Table.HeadCell>
            )}
            {isOpps && <Table.HeadCell>Memo</Table.HeadCell>}
            {isOpps && <Table.HeadCell>File</Table.HeadCell>}
            {!isOpps && <Table.HeadCell>Last activity</Table.HeadCell>}
          </Table.HeadRow>
        </Table.Head>
        <Table.Body>
          {visibleRows.map((r, i) => {
            const expanded =
              isOpps && !!r.accountId && expandedAcct === r.accountId;
            const oppId = r.opportunityId;
            const starred = !!(isOpps && oppId && starredIds?.has(oppId));
            return (
              <Fragment key={(r.opportunityId ?? r.accountId ?? "") + i}>
                <Table.Row
                  className={starred ? "bg-[#FEF9C3] hover:bg-[#FEF08A]" : ""}
                >
                  <Table.Cell className="font-medium text-ink">
                    <div className="flex items-start gap-2">
                      {isOpps && oppId && (
                        <button
                          type="button"
                          onClick={() => onToggleStar?.(oppId)}
                          aria-label={
                            starred ? "Unstar this lead" : "Star this lead"
                          }
                          title={
                            starred ? "Unstar this lead" : "Star this lead"
                          }
                          className="mt-0.5 shrink-0 text-ink-muted hover:text-ink transition-colors"
                        >
                          <Star
                            className={`h-3.5 w-3.5 ${
                              starred ? "fill-[#FACC15] text-[#EAB308]" : ""
                            }`}
                            strokeWidth={1.5}
                          />
                        </button>
                      )}
                      <div className="min-w-0">
                        {r.accountName}
                        {r.opportunityName && (
                          <div className="text-xs text-ink-muted mt-0.5">
                            {r.opportunityName}
                          </div>
                        )}
                        {r.originator && (
                          <div className="text-xs text-ink-muted mt-0.5">
                            Originator: {r.originator}
                          </div>
                        )}
                      </div>
                    </div>
                  </Table.Cell>
                  <Table.Cell>
                    {r.website ? (
                      <a
                        href={
                          r.website.startsWith("http")
                            ? r.website
                            : `https://${r.website}`
                        }
                        target="_blank"
                        rel="noopener noreferrer"
                        className="inline-flex items-center gap-1 text-info hover:underline"
                      >
                        {r.website.replace(/^https?:\/\/(www\.)?/, "")}
                        <ExternalLink className="h-3 w-3" strokeWidth={2} />
                      </a>
                    ) : (
                      <span className="text-ink-muted">—</span>
                    )}
                  </Table.Cell>
                  <Table.Cell className="text-right tabular-nums">
                    {r.numberOfEmployees != null
                      ? fmtNumber(r.numberOfEmployees)
                      : "—"}
                  </Table.Cell>
                  <Table.Cell>
                    {r.country ?? <span className="text-ink-muted">—</span>}
                  </Table.Cell>
                  <Table.Cell className="tabular-nums">
                    {r.yearEstablished ?? (
                      <span className="text-ink-muted">—</span>
                    )}
                  </Table.Cell>
                  {includeStageColumn && (
                    <Table.Cell>
                      {isOpps && oppId ? (
                        <select
                          value={STAGE_DISPLAY_ORDER.includes((r.stage ?? "") as (typeof STAGE_DISPLAY_ORDER)[number]) ? (r.stage as string) : ""}
                          disabled={movingId === oppId}
                          onChange={(e) => {
                            if (e.target.value && e.target.value !== r.stage) void moveStage(oppId, e.target.value);
                          }}
                          aria-label={`Stage for ${r.accountName}`}
                          className="h-8 rounded-sm border border-line-strong bg-white px-2 text-xs text-ink focus:border-ink focus:outline-none focus:ring-2 focus:ring-surface-4 disabled:text-ink-muted"
                        >
                          {!r.stage || !STAGE_DISPLAY_ORDER.includes(r.stage as (typeof STAGE_DISPLAY_ORDER)[number]) ? <option value="">{r.stage ?? "—"}</option> : null}
                          {STAGE_DISPLAY_ORDER.map((stage) => (
                            <option key={stage} value={stage}>{stage}</option>
                          ))}
                        </select>
                      ) : (
                        r.stage ?? "—"
                      )}
                    </Table.Cell>
                  )}
                  {isOpps && (
                    <Table.Cell className="text-right tabular-nums">
                      {r.amount != null ? fmtMoney(r.amount) : "—"}
                    </Table.Cell>
                  )}
                  {isOpps && (
                    <Table.Cell className="whitespace-nowrap">
                      {renderMemoCell(r.accountName)}
                    </Table.Cell>
                  )}
                  {isOpps && (
                    <Table.Cell className="whitespace-nowrap">
                      {renderFileCell(r.accountId, r.accountName)}
                    </Table.Cell>
                  )}
                  {!isOpps && (
                    <Table.Cell className="text-ink-muted whitespace-nowrap">
                      {r.lastActivityDate ?? "—"}
                    </Table.Cell>
                  )}
                </Table.Row>
                {expanded && r.accountId && (
                  <Table.Row className="bg-surface-2">
                    <Table.Cell colSpan={colCount}>
                      {renderMetricsEditor(r.accountId)}
                    </Table.Cell>
                  </Table.Row>
                )}
              </Fragment>
            );
          })}
        </Table.Body>
      </Table>
    );
  }

  // Title with optional prev/next arrows to step through sibling drills (the
  // BRO-by-stage / BRO-by-originator bars, in chart order). No wrap-around.
  function renderTitleWithNav() {
    const idx = siblings.findIndex(
      (sib) =>
        sib.dimension === target.dimension &&
        (sib.stage ?? null) === (target.stage ?? null) &&
        (sib.owner ?? null) === (target.owner ?? null),
    );
    if (idx < 0 || siblings.length <= 1) return target.title;
    const go = (delta: number) => {
      const next = siblings[idx + delta];
      if (next) onNavigate?.(next);
    };
    const arrowCls =
      "shrink-0 rounded-sm p-0.5 text-ink-muted hover:text-ink hover:bg-surface-3 disabled:opacity-30 disabled:hover:bg-transparent disabled:cursor-not-allowed transition-colors";
    return (
      <span className="flex items-center gap-1.5">
        <button
          type="button"
          onClick={() => go(-1)}
          disabled={idx <= 0}
          aria-label="Previous"
          className={arrowCls}
        >
          <ChevronLeft className="h-5 w-5" strokeWidth={2} />
        </button>
        <span>{target.title}</span>
        <button
          type="button"
          onClick={() => go(1)}
          disabled={idx >= siblings.length - 1}
          aria-label="Next"
          className={arrowCls}
        >
          <ChevronRight className="h-5 w-5" strokeWidth={2} />
        </button>
      </span>
    );
  }

  /** The list as shown: opportunities in stage order, with the same columns. */
  function buildExport() {
    if (!rows || rows.length === 0) return null;
    const ordered = isOpps && grouped ? grouped.flatMap((g) => g.rows) : rows;
    const columns: ExportColumn[] = [
      { key: "company", header: "Company" },
      ...(isOpps ? [{ key: "opportunity", header: "Opportunity" }, { key: "originator", header: "Originator" }] : []),
      { key: "website", header: "Website" },
      { key: "employees", header: "Employees", type: "integer" },
      { key: "country", header: "Country" },
      { key: "founded", header: "Founded", type: "year" },
      ...(isOpps
        ? ([{ key: "stage", header: "Stage" }, { key: "amount", header: "Amount", type: "money" }, { key: "starred", header: "Starred" }] as ExportColumn[])
        : ([{ key: "lastActivity", header: "Last activity", type: "date" }] as ExportColumn[])),
    ];
    const range = isOpps ? "current snapshot" : `${rangeStart} to ${rangeEnd}`;
    return {
      filename: exportName(target.title, isOpps ? new Date().toISOString().slice(0, 10) : range),
      sheets: [
        {
          name: target.title,
          title: target.title,
          subtitle: `${range} · ${TEAM_CONFIG[team]?.label ?? team}`,
          columns,
          rows: ordered.map((r) => ({
            company: r.accountName,
            opportunity: r.opportunityName ?? null,
            originator: r.originator ?? null,
            website: websiteCell(r.website),
            employees: r.numberOfEmployees,
            country: r.country,
            founded: r.yearEstablished,
            stage: r.stage ?? null,
            amount: r.amount ?? null,
            starred: r.opportunityId && starredIds?.has(r.opportunityId) ? { value: "Starred", tone: "warn" as const } : null,
            lastActivity: r.lastActivityDate,
          })),
        },
      ],
    };
  }

  return (
    <Modal
      open
      onClose={onClose}
      footer={rows && rows.length > 0 ? <ExportButton build={buildExport} /> : undefined}
      title={renderTitleWithNav()}
      description={
        rows == null
          ? undefined
          : `${rows.length} ${rows.length === 1 ? "company" : "companies"}`
      }
      size="xl"
    >
      {error && (
        <p className="text-sm text-danger mb-4">{error}</p>
      )}
      {rows == null && !error && <Spinner center label="Loading…" />}
      {rows != null && rows.length === 0 && (
        <p className="text-sm text-ink-muted">
          No companies match this filter.
        </p>
      )}
      {rows != null && rows.length > 0 && !isOpps && renderTable(rows, false)}
      {moveError ? <p className="mb-3 text-sm text-danger">{moveError}</p> : null}
      {rows != null && rows.length > 0 && isOpps && grouped && (
        <div className="space-y-6">
          {grouped.map(({ stage, rows: stageRows }) => (
            <div key={stage}>
              <div className="flex items-baseline justify-between mb-2">
                <h3 className="text-[15px] font-medium text-ink">
                  {stage}
                </h3>
                <span className="text-xs text-ink-muted">
                  {stageRows.length} opportunit
                  {stageRows.length === 1 ? "y" : "ies"}
                </span>
              </div>
              {renderTable(stageRows, true)}
            </div>
          ))}
        </div>
      )}
    </Modal>
  );
}

type SpendRow = { feature: string; calls: number; searches: number; cost: number };
const FEATURE_LABEL: Record<string, string> = {
  sourcing: "Sourcing",
  outreach_screen: "Outreach check",
  outreach_linkedin: "LinkedIn lookup",
  call_prep: "Call prep",
  inbox: "Inbox",
  inmail: "InMail queue",
  rce_draft: "RCE drafts",
  call_logger: "Call logger",
  accounts_enrich: "Accounts",
  trip: "Trip planner",
  send_review: "Send queue review",
  hook_research: "Hook deep research",
  reply_search: "Reply search (Voyage)",
  draft_learning: "Learning from your edits",
  sequence_change: "Sequence change rewrites",
  nudges: "Nudges",
  deal_docs: "Deal docs",
  triage: "Email triage",
  discovery_parallel: "Discovery (Parallel)",
  discovery_pdl: "Discovery staff check (PDL credits)",
};

/** AI spend by feature, logged by the app itself, so the console is not the only place that knows. */
type SpendBlock = { rows: SpendRow[]; total: number; cache?: { readShare: number; savedUsd: number } };

function SpendCard() {
  const [data, setData] = useState<{ week: SpendBlock; month: SpendBlock; missing?: boolean } | null>(null);
  const [range, setRange] = useState<"week" | "month">("week");
  useEffect(() => {
    fetch("/api/stats/spend")
      .then((r) => r.json())
      .then((d) => setData(d))
      .catch(() => setData(null));
  }, []);
  if (!data) return null;
  if (data.missing) return null;
  const block = data[range];
  return (
    <ChartCard
      title="AI spend"
      actions={
        <div className="flex gap-1 text-xs">
          {(["week", "month"] as const).map((r) => (
            <button key={r} type="button" onClick={() => setRange(r)} className={`rounded-sm px-2 py-1 ${range === r ? "bg-surface-3 text-ink" : "text-ink-secondary hover:text-ink"}`}>
              {r === "week" ? "7 days" : "30 days"}
            </button>
          ))}
        </div>
      }
    >
      <p className={`${cacheLine(block.cache) ? "mb-1" : "mb-3"} text-2xl font-normal text-ink`}>${block.total.toFixed(2)}</p>
      {cacheLine(block.cache) && <p className="mb-3 text-xs text-ink-secondary">{cacheLine(block.cache)}</p>}
      {block.rows.length === 0 ? (
        <p className="text-sm text-ink-secondary">No logged calls yet. Spend appears here as the app runs.</p>
      ) : (
        <table className="w-full text-sm">
          <tbody>
            {block.rows.map((r) => (
              <tr key={r.feature} className="border-t border-line">
                <td className="py-1.5 text-ink">{FEATURE_LABEL[r.feature] ?? r.feature}</td>
                <td className="py-1.5 text-right tabular-nums text-ink-secondary">{r.calls} calls{r.searches ? ` · ${r.searches} searches` : ""}</td>
                <td className="py-1.5 pl-4 text-right tabular-nums text-ink">${r.cost.toFixed(2)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </ChartCard>
  );
}
