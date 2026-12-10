"use client";

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import Link from "next/link";
import WeekPicker from "@/app/components/WeekPicker";
import { useRouter } from "next/navigation";
import { addDays, format, startOfWeek } from "date-fns";
import { PageHeader } from "@/app/components/ui/PageHeader";
import { PageContent } from "@/app/components/ui/PageContent";
import { Button } from "@/app/components/ui/Button";
import { Alert } from "@/app/components/ui/Alert";
import { Badge } from "@/app/components/ui/Badge";
import { useJobs } from "@/app/hooks/useJobs";
import type {
  WeeklyOutreachItem,
  WeeklyOutreachStatus,
  WeeklyOutreachType,
} from "@/lib/weekly-outreach";

const WEEKLY_GOAL = 30;
const MINIMUM_SHEET_ROWS = 35;
const LIVE_REFRESH_MS = 5_000;
const GRID_COLUMN_COUNT = 11;
/** The "Add a company" box at the top of the sheet (desktop header, mobile card). */
const QUICK_ROW_KEY = "quick";
const QUICK_TYPE_STORAGE = "weekly-outreach:quick-type";

const STATUSES: Array<{ value: WeeklyOutreachStatus; label: string }> = [
  { value: "queued", label: "Queued" },
  { value: "needs_context", label: "Needs context" },
  { value: "researching", label: "Researching" },
  { value: "draft_ready", label: "Draft ready" },
  { value: "approved", label: "Approved" },
  { value: "sent", label: "Sent" },
];

type AccountSearchResult = {
  accountId: string;
  accountName: string;
  accountUrl: string;
  website: string | null;
};

type DraftSheetRow = {
  key: string;
  outreachType: "" | WeeklyOutreachType;
  accountName: string;
  results: AccountSearchResult[];
  searching: boolean;
  saving: boolean;
  error: string | null;
};

type WeeklyRowChanges = {
  status?: WeeklyOutreachStatus;
  notes?: string | null;
  draft?: string | null;
  outreachType?: WeeklyOutreachType;
  accountName?: string;
  website?: string | null;
  industry?: string | null;
  country?: string | null;
  city?: string | null;
  tier?: string | null;
  groupName?: string | null;
  rceDraftEnabled?: boolean;
  rceSecondSent?: boolean;
};

type GridCellElement = HTMLInputElement | HTMLSelectElement | HTMLButtonElement;

function thisWeek(): string {
  return format(startOfWeek(new Date(), { weekStartsOn: 1 }), "yyyy-MM-dd");
}

function weekLabel(weekStart: string): string {
  const monday = new Date(`${weekStart}T12:00:00`);
  return `${format(monday, "MMM d")} – ${format(addDays(monday, 6), "MMM d, yyyy")}`;
}

function clipboardGrid(text: string): string[][] {
  return text
    .replace(/\r/g, "")
    .split("\n")
    .map((line) => line.split("\t").map((cell) => cell.trim()))
    .filter((row) => row.some(Boolean))
    .slice(0, 50);
}

function createQuickRow(outreachType: WeeklyOutreachType = "E1"): DraftSheetRow {
  return { key: QUICK_ROW_KEY, outreachType, accountName: "", results: [], searching: false, saving: false, error: null };
}

function createDraftRows(): DraftSheetRow[] {
  return Array.from({ length: MINIMUM_SHEET_ROWS }, (_, index) => ({
    key: `draft-${index}`,
    outreachType: "",
    accountName: "",
    results: [],
    searching: false,
    saving: false,
    error: null,
  }));
}

function csvCell(value: unknown): string {
  const valueText = value == null ? "" : String(value);
  return `"${valueText.replace(/"/g, '""')}"`;
}

function sortItems(items: WeeklyOutreachItem[]): WeeklyOutreachItem[] {
  return [...items].sort((a, b) => a.created_at.localeCompare(b.created_at));
}

function isE1ReadyForSourcing(
  item: WeeklyOutreachItem,
  retryableJobIds: Set<string>,
): boolean {
  if (item.outreach_type !== "E1" || item.status === "sent") return false;
  if (item.sourcing_job_id) return retryableJobIds.has(item.sourcing_job_id);
  // No draft means not sourced, whatever the status says. A row set to
  // "Draft ready" by hand with no draft (Connixt, Oct 2026) was skipped by
  // both this button and the send queue.
  return !item.draft && item.status !== "researching";
}

/** Row colour code, kept by request: green once an email is out, amber when an RCE still owes its second email. */
function sentRowTone(item: WeeklyOutreachItem): string {
  if (item.status !== "sent") return "bg-white hover:bg-surface-3";
  if (item.outreach_type === "RCE" && !item.rce_second_sent) return "bg-warn-soft hover:bg-[#F1E7C8]";
  return "bg-ok-soft hover:bg-[#D9EBE1]";
}

/** 0 = still to do, 1 = half done (RCE first sent), 2 = done. */
function finishRank(item: WeeklyOutreachItem): number {
  if (item.status !== "sent") return 0;
  if (item.outreach_type === "RCE" && !item.rce_second_sent) return 1;
  return 2;
}

/** Plain-English note explaining how the Outlook chain above the draft was chosen. */
function replyMatchNote(item: WeeklyOutreachItem): string {
  if (item.takeover) {
    const group = item.takeover.groupName
      ? `Sub-group: ${item.takeover.groupName}${
          item.takeover.groupConfidence !== null ? ` (${item.takeover.groupConfidence}/100)` : ""
        }.`
      : "No confident sub-group match, so the draft describes our interest in general terms.";
    const contact = item.takeover.contactName
      ? `${item.takeover.contactName}${item.takeover.contactEmail ? ` <${item.takeover.contactEmail}>` : ""}`
      : "an unnamed contact";
    return `Takeover: no chain in your Outlook. Context from Salesforce, where ${item.takeover.colleagueName} exchanged with ${contact}, last on ${item.takeover.lastExchangeDate}. This is a new email to ${item.takeover.contactName ?? "them"}, not a reply. ${group}`;
  }
  if (item.outlook_reply_confidence === "domain") {
    return `Chain confirmed: ${item.outlook_reply_reason}`;
  }
  if (item.outlook_reply_reason) return item.outlook_reply_reason;
  if (item.outlook_reply_subject) {
    return "This chain was picked before thread checking existed, so it has not been verified. Dismiss the draft and prepare it again to check it.";
  }
  return "No Outlook chain attached. Paste this into the right chain yourself.";
}

export default function WeeklyOutreachPage() {
  const router = useRouter();
  const { jobs } = useJobs();
  const [weekStart, setWeekStart] = useState(thisWeek);
  const [items, setItems] = useState<WeeklyOutreachItem[]>([]);
  const [draftRows, setDraftRows] = useState<DraftSheetRow[]>(createDraftRows);
  // The top add box: its type sticks between adds (and across visits).
  const [quickRow, setQuickRow] = useState<DraftSheetRow>(() => createQuickRow());
  useEffect(() => {
    try {
      const saved = window.localStorage.getItem(QUICK_TYPE_STORAGE);
      if (saved === "E1" || saved === "RCE") setQuickRow((previous) => ({ ...previous, outreachType: saved }));
    } catch {
      /* no storage */
    }
  }, []);
  function setQuickType(outreachType: WeeklyOutreachType) {
    patchDraftRow(QUICK_ROW_KEY, { outreachType, error: null });
    try {
      window.localStorage.setItem(QUICK_TYPE_STORAGE, outreachType);
    } catch {
      /* no storage */
    }
  }
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [saving, setSaving] = useState(false);
  const [pasting, setPasting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [preparingRces, setPreparingRces] = useState<Set<string>>(new Set());
  const [movingRows, setMovingRows] = useState<Set<string>>(new Set());
  const [reviewingRceId, setReviewingRceId] = useState<string | null>(null);
  const [reviewDraft, setReviewDraft] = useState("");
  const [reviewSaving, setReviewSaving] = useState(false);
  // The review queue is fixed when the sheet opens, so the counter keeps
  // reading "14 of 25" after a send instead of shrinking as rows turn "sent".
  const [reviewQueueIds, setReviewQueueIds] = useState<string[]>([]);
  // "Approve & Send" turns into "Confirm send" in place for a few seconds.
  const [confirmingSend, setConfirmingSend] = useState(false);
  // Tap-twice confirms (no browser popups): which row/button is armed right now.
  const [armedKey, setArmedKey] = useState<string | null>(null);
  const armedTimer = useRef<number | null>(null);
  function armOrRun(key: string, run: () => void) {
    if (armedTimer.current !== null) window.clearTimeout(armedTimer.current);
    if (armedKey === key) {
      armedTimer.current = null;
      setArmedKey(null);
      run();
      return;
    }
    setArmedKey(key);
    armedTimer.current = window.setTimeout(() => {
      armedTimer.current = null;
      setArmedKey(null);
    }, 3000);
  }
  // Takeover contact picker in the review box.
  const [takeoverContacts, setTakeoverContacts] = useState<
    Array<{ id: string; name: string; firstName: string | null; email: string | null; title: string | null }> | null
  >(null);
  const [newContactOpen, setNewContactOpen] = useState(false);
  const [newContact, setNewContact] = useState({ firstName: "", lastName: "", email: "", title: "" });
  const [recipientSaving, setRecipientSaving] = useState(false);
  const confirmSendTimer = useRef<number | null>(null);
  // One-line error shown next to the sheet's buttons (not at the top of the page).
  const [sheetError, setSheetError] = useState<string | null>(null);
  // Blocks a second send while the first is still in flight, even within one click burst.
  const sendInFlight = useRef(false);
  // Auto-save of the draft text to Outlook, 1.5s after typing stops.
  const [autoSave, setAutoSave] = useState<
    { state: "idle" | "saving" | "saved" } | { state: "error"; message: string }
  >({ state: "idle" });
  const autoSaveTimer = useRef<number | null>(null);
  // Serialises saves so an older one can never land after a newer one.
  const saveChain = useRef<Promise<boolean>>(Promise.resolve(true));
  // What is known to be stored for the open row, and the live text (for timers).
  const savedDraftRef = useRef<{ id: string; text: string } | null>(null);
  const reviewDraftRef = useRef("");
  const reviewingIdRef = useRef<string | null>(null);
  // Short follow-up after a sent reconnect (see /api/weekly-outreach/followup-rce).
  const [followUpItemId, setFollowUpItemId] = useState<string | null>(null);
  const [followUpBody, setFollowUpBody] = useState("");
  const [followUpLoading, setFollowUpLoading] = useState(false);
  const [followUpSending, setFollowUpSending] = useState(false);
  const [followUpError, setFollowUpError] = useState<string | null>(null);
  const [followUpIgnoreReply, setFollowUpIgnoreReply] = useState(false);
  const [followUpPreview, setFollowUpPreview] = useState<{
    daysSinceFirst: number;
    firstSentAt: string;
    recipients: Array<{ name: string | null; email: string }>;
    threadFound: boolean;
    threadChecked: boolean;
    threadError: string | null;
    firstNamePlaceholder: boolean;
    replyDetected: { from: string; at: string; preview: string } | null;
    /** Set when the row was sent by hand and its chain was just found in Sent Items. */
    linkNote?: string | null;
  } | null>(null);
  const [followUpNotTracked, setFollowUpNotTracked] = useState(false);
  // Phone layout for the review sheets: context collapsed, secondary actions
  // behind a "..." menu, and the sheet sized to the visible viewport so the
  // action bar stays above the keyboard.
  const [reviewContextOpen, setReviewContextOpen] = useState(false);
  const [reviewMenuOpen, setReviewMenuOpen] = useState(false);
  const [followUpMenuOpen, setFollowUpMenuOpen] = useState(false);
  const [visibleViewport, setVisibleViewport] = useState<{ height: number; keyboard: boolean } | null>(null);
  const [outlookReconnectRequired, setOutlookReconnectRequired] = useState(false);
  const [selectedRowId, setSelectedRowId] = useState<string | null>(null);
  // Rows ticked for a bulk move or remove (desktop table only).
  const [checkedRows, setCheckedRows] = useState<Set<string>>(new Set());
  const [bulkBusy, setBulkBusy] = useState<string | null>(null);
  const loadingRef = useRef(false);
  const searchTimers = useRef<Map<string, number>>(new Map());
  const companyInputs = useRef<Map<string, HTMLInputElement>>(new Map());
  const gridCells = useRef<Map<string, GridCellElement>>(new Map());

  const load = useCallback(
    async (silent = false) => {
      if (loadingRef.current) return;
      loadingRef.current = true;
      if (silent) setRefreshing(true);
      else setLoading(true);
      try {
        const res = await fetch(`/api/weekly-outreach?weekStart=${weekStart}`, {
          cache: "no-store",
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error ?? "Could not load the week");
        setItems(sortItems(data.items ?? []));
        if (!silent) setError(null);
      } catch (loadError) {
        if (!silent) {
          setError(
            loadError instanceof Error ? loadError.message : "Could not load the week",
          );
        }
      } finally {
        loadingRef.current = false;
        setLoading(false);
        setRefreshing(false);
      }
    },
    [weekStart],
  );

  useEffect(() => {
    setItems([]);
    setDraftRows(createDraftRows());
    setQuickRow((previous) => createQuickRow(previous.outreachType || "E1"));
    setError(null);
    setMessage(null);
    setSelectedRowId(null);
    setCheckedRows(new Set());
    void load(false);

    // Only poll while the tab is actually being looked at. This used to run
    // unconditionally every 5s — 720 requests an hour against an endpoint that
    // returns full generated email bodies, whether or not anyone was watching.
    const interval = window.setInterval(() => {
      if (document.visibilityState !== "visible") return;
      void load(true);
    }, LIVE_REFRESH_MS);

    // One refresh on re-entry. `focus` and `visibilitychange` both fire when
    // returning to the tab, so guard against the duplicate.
    let lastManualRefresh = 0;
    const refreshWhenVisible = () => {
      if (document.visibilityState !== "visible") return;
      const now = Date.now();
      if (now - lastManualRefresh < 1000) return;
      lastManualRefresh = now;
      void load(true);
    };
    window.addEventListener("focus", refreshWhenVisible);
    document.addEventListener("visibilitychange", refreshWhenVisible);
    return () => {
      window.clearInterval(interval);
      window.removeEventListener("focus", refreshWhenVisible);
      document.removeEventListener("visibilitychange", refreshWhenVisible);
    };
  }, [load]);

  useEffect(
    () => () => {
      for (const timer of searchTimers.current.values()) window.clearTimeout(timer);
    },
    [],
  );

  // Kept on a ref so the Escape listener always sees the current draft text.
  const closeRceReviewRef = useRef<() => void>(() => {});
  // Ctrl/Cmd+Enter: first press arms Approve & send, second press sends.
  const sendShortcutRef = useRef<() => void>(() => {});
  useEffect(() => {
    closeRceReviewRef.current = () => void closeRceReview();
    sendShortcutRef.current = () => {
      if (!reviewingRce?.outlook_draft_ready || reviewSaving || !reviewDraft.trim()) return;
      if (confirmingSend) void reviewRce("send");
      else startConfirmSend();
    };
  });
  useEffect(() => {
    if (!reviewingRceId) return;
    function onKey(event: KeyboardEvent) {
      if (event.key === "Escape") closeRceReviewRef.current();
      if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
        event.preventDefault();
        sendShortcutRef.current();
      }
    }
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [reviewingRceId]);

  const counts = useMemo(
    () => ({
      total: items.length,
      e1: items.filter((item) => item.outreach_type === "E1").length,
      rce: items.filter((item) => item.outreach_type === "RCE").length,
      rceToDraft: items.filter(
        (item) =>
          item.outreach_type === "RCE" &&
          item.rce_draft_enabled !== false &&
          item.status !== "sent" &&
          !item.draft,
      ).length,
      rceSkipped: items.filter(
        (item) => item.outreach_type === "RCE" && item.rce_draft_enabled === false,
      ).length,
      ready: items.filter((item) => item.status === "draft_ready").length,
    }),
    [items],
  );

  const blankRowCount = Math.max(5, MINIMUM_SHEET_ROWS - items.length);
  const visibleDraftRows = draftRows.slice(0, blankRowCount);

  // "Unfinished first": E1s not yet sent and RCEs still owing their second email float to the top.
  const [unfinishedFirst, setUnfinishedFirst] = useState(false);
  useEffect(() => {
    try {
      setUnfinishedFirst(window.localStorage.getItem("weekly-outreach:unfinished-first") === "1");
    } catch {
      /* no storage */
    }
  }, []);
  function toggleUnfinishedFirst() {
    setUnfinishedFirst((v) => {
      try {
        window.localStorage.setItem("weekly-outreach:unfinished-first", v ? "0" : "1");
      } catch {
        /* no storage */
      }
      return !v;
    });
  }
  const orderedItems = useMemo(
    () => (unfinishedFirst ? [...items].sort((a, b) => finishRank(a) - finishRank(b) || a.created_at.localeCompare(b.created_at)) : items),
    [items, unfinishedFirst],
  );
  const checkedItems = useMemo(() => items.filter((item) => checkedRows.has(item.id)), [items, checkedRows]);
  const anyChecked = checkedItems.length > 0;
  const allChecked = items.length > 0 && checkedItems.length === items.length;
  function toggleChecked(id: string) {
    setCheckedRows((previous) => {
      const next = new Set(previous);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }
  const goalPercent = Math.min(100, (counts.total / WEEKLY_GOAL) * 100);
  const retryableSourcingJobIds = useMemo(
    () =>
      new Set(
        jobs
          .filter(
            (job) =>
              job.kind === "sourcing_bulk" &&
              (job.status === "failed" || job.status === "cancelled"),
          )
          .map((job) => job.id),
      ),
    [jobs],
  );
  const e1ToSourceCount = useMemo(
    () =>
      items.filter((item) =>
        isE1ReadyForSourcing(item, retryableSourcingJobIds),
      ).length,
    [items, retryableSourcingJobIds],
  );
  const totalGridRows = items.length + visibleDraftRows.length;
  const reviewingRce = reviewingRceId
    ? items.find((item) => item.id === reviewingRceId) ?? null
    : null;
  // Same rule that decides whether a row shows the Review button, in sheet order.
  const pendingRceReviews = useMemo(
    () =>
      items.filter(
        (item) =>
          item.outreach_type === "RCE" && Boolean(item.draft) && item.status !== "sent",
      ),
    [items],
  );
  // Next draft after the current one in the queue order, skipping rows already
  // sent. If nothing is left below, wrap to anything skipped above.
  const nextPendingRceReview = useMemo(() => {
    if (!reviewingRce) return null;
    const pendingById = new Map(pendingRceReviews.map((item) => [item.id, item]));
    const queue = reviewQueueIds.includes(reviewingRce.id)
      ? reviewQueueIds
      : pendingRceReviews.map((item) => item.id);
    const index = queue.indexOf(reviewingRce.id);
    const after = queue.slice(index + 1).find((id) => pendingById.has(id));
    const before = queue.slice(0, Math.max(0, index)).find((id) => pendingById.has(id));
    const nextId = after ?? before;
    return nextId ? pendingById.get(nextId) ?? null : null;
  }, [pendingRceReviews, reviewQueueIds, reviewingRce]);
  const reviewPosition = useMemo(() => {
    if (!reviewingRce) return null;
    const index = reviewQueueIds.indexOf(reviewingRce.id);
    if (index < 0 || reviewQueueIds.length < 2) return null;
    return { current: index + 1, total: reviewQueueIds.length };
  }, [reviewQueueIds, reviewingRce]);

  function registerGridCell(rowIndex: number, columnIndex: number) {
    return (element: GridCellElement | null) => {
      const key = `${rowIndex}:${columnIndex}`;
      if (element) gridCells.current.set(key, element);
      else gridCells.current.delete(key);
    };
  }

  function focusGridCell(rowIndex: number, columnIndex: number) {
    gridCells.current.get(`${rowIndex}:${columnIndex}`)?.focus();
  }

  function handleGridNavigation(
    event: React.KeyboardEvent<GridCellElement>,
    rowIndex: number,
    columnIndex: number,
  ): boolean {
    let nextRow = rowIndex;
    let nextColumn = columnIndex;
    const element = event.currentTarget;
    const savedRow = rowIndex < items.length ? items[rowIndex] : null;

    if (event.shiftKey && (event.key === " " || event.code === "Space")) {
      if (!savedRow) return false;
      event.preventDefault();
      setSelectedRowId(savedRow.id);
      return true;
    }

    if (
      (event.ctrlKey || event.metaKey) &&
      (event.key === "-" ||
        event.code === "Minus" ||
        event.code === "NumpadSubtract")
    ) {
      const selectedRow =
        items.find((item) => item.id === selectedRowId) ?? savedRow;
      if (!selectedRow) return false;
      event.preventDefault();
      void removeRow(selectedRow);
      return true;
    }

    if (event.key === "Enter") {
      nextRow += event.shiftKey ? -1 : 1;
    } else if (event.key === "Tab") {
      nextColumn += event.shiftKey ? -1 : 1;
      if (nextColumn >= GRID_COLUMN_COUNT) {
        nextColumn = 0;
        nextRow += 1;
      } else if (nextColumn < 0) {
        nextColumn = GRID_COLUMN_COUNT - 1;
        nextRow -= 1;
      }
    } else if (event.key === "ArrowUp") {
      nextRow -= 1;
    } else if (event.key === "ArrowDown") {
      nextRow += 1;
    } else if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
      if (element instanceof HTMLInputElement && !element.readOnly) {
        const atLeftEdge = (element.selectionStart ?? 0) === 0;
        const atRightEdge = (element.selectionEnd ?? 0) === element.value.length;
        if (event.key === "ArrowLeft" && !atLeftEdge) return false;
        if (event.key === "ArrowRight" && !atRightEdge) return false;
      }
      nextColumn += event.key === "ArrowLeft" ? -1 : 1;
    } else {
      return false;
    }

    if (
      nextRow < 0 ||
      nextRow >= totalGridRows ||
      nextColumn < 0 ||
      nextColumn >= GRID_COLUMN_COUNT
    ) {
      return false;
    }
    event.preventDefault();
    focusGridCell(nextRow, nextColumn);
    return true;
  }

  function patchDraftRow(key: string, changes: Partial<DraftSheetRow>) {
    if (key === QUICK_ROW_KEY) {
      setQuickRow((previous) => ({ ...previous, ...changes }));
      return;
    }
    setDraftRows((previous) =>
      previous.map((row) => (row.key === key ? { ...row, ...changes } : row)),
    );
  }

  function resetDraftRow(key: string) {
    patchDraftRow(key, {
      outreachType: "",
      accountName: "",
      results: [],
      searching: false,
      saving: false,
      error: null,
    });
  }

  async function handleSheetPaste(
    event: React.ClipboardEvent<HTMLElement>,
    gridRowIndex: number,
    gridColumnIndex: number,
    defaultType?: WeeklyOutreachType,
  ) {
    const rows = clipboardGrid(event.clipboardData.getData("text/plain"));
    if (rows.length === 0) return;
    event.preventDefault();
    const startDraftIndex = Math.max(0, gridRowIndex - items.length);
    const maxColumns = Math.max(...rows.map((row) => row.length));
    const typeColumn = Array.from({ length: maxColumns }, (_, column) => column).find(
      (column) =>
        rows.every((row) => {
          const value = row[column]?.toUpperCase();
          return !value || value === "E1" || value === "RCE";
        }) && rows.some((row) => ["E1", "RCE"].includes(row[column]?.toUpperCase())),
    );

    if (rows.every((row) => row.length === 1) && gridColumnIndex === 0) {
      const types = rows.map((row) => row[0].toUpperCase());
      if (!types.every((type) => type === "E1" || type === "RCE")) {
        setError("The Type column accepts only E1 or RCE.");
        return;
      }
      setDraftRows((previous) =>
        previous.map((row, index) => {
          const pastedType = types[index - startDraftIndex];
          return pastedType
            ? { ...row, outreachType: pastedType as WeeklyOutreachType, error: null }
            : row;
        }),
      );
      setMessage(`${types.length} contact types pasted. Paste the company column beside them.`);
      return;
    }

    let entries: Array<{ outreachType: WeeklyOutreachType; accountName: string }> = [];
    if (typeColumn !== undefined && maxColumns > 1) {
      const companyColumn = Array.from({ length: maxColumns }, (_, column) => column).find(
        (column) =>
          column !== typeColumn &&
          column > typeColumn &&
          rows.some((row) => Boolean(row[column])),
      );
      if (companyColumn !== undefined) {
        entries = rows
          .map((row) => ({
            outreachType: row[typeColumn]?.toUpperCase() as WeeklyOutreachType,
            accountName: row[companyColumn] ?? "",
          }))
          .filter(
            (entry) =>
              ["E1", "RCE"].includes(entry.outreachType) && Boolean(entry.accountName),
          );
      }
    } else if (rows.every((row) => row.length === 1) && gridColumnIndex === 1) {
      const names = rows.map((row) => row[0]).filter(Boolean);
      setDraftRows((previous) =>
        previous.map((row, index) => {
          const accountName = names[index - startDraftIndex];
          return accountName ? { ...row, accountName, error: null } : row;
        }),
      );
      entries = names.flatMap((accountName, index) => {
        const outreachType = draftRows[startDraftIndex + index]?.outreachType || defaultType;
        return outreachType ? [{ outreachType, accountName }] : [];
      });
      if (entries.length !== names.length) {
        setMessage(
          `${names.length} company names pasted. Add E1 or RCE in the missing Type cells to save them.`,
        );
        return;
      }
    } else if (rows.every((row) => row.length === 1)) {
      entries = rows.flatMap((row) => {
        const match = row[0].match(/^(E1|RCE)\s+(.+)$/i);
        return match
          ? [{ outreachType: match[1].toUpperCase() as WeeklyOutreachType, accountName: match[2].trim() }]
          : [];
      });
    }

    if (entries.length === 0) {
      setError("Paste Type and Company columns, for example E1 followed by the Salesforce company name or website URL.");
      return;
    }

    setPasting(true);
    setError(null);
    setMessage(null);
    setDraftRows((previous) =>
      previous.map((row, index) => {
        const entry = entries[index - startDraftIndex];
        return entry
          ? {
              ...row,
              outreachType: entry.outreachType,
              accountName: entry.accountName,
              results: [],
              saving: true,
              error: null,
            }
          : row;
      }),
    );
    try {
      const res = await fetch("/api/weekly-outreach", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ entries, weekStart }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error ?? "Could not paste companies");
      const results = (data.results ?? []) as Array<{
        index: number;
        item?: WeeklyOutreachItem;
        error?: string;
      }>;
      const savedItems = results.flatMap((result) => (result.item ? [result.item] : []));
      setItems((previous) => {
        const byId = new Map(previous.map((item) => [item.id, item]));
        for (const item of savedItems) byId.set(item.id, item);
        return sortItems([...byId.values()]);
      });
      setDraftRows((previous) =>
        previous.map((row, index) => {
          const result = results.find(
            (candidate) => candidate.index === index - startDraftIndex,
          );
          if (!result) return row;
          if (result.item) {
            return {
              ...row,
              outreachType: "",
              accountName: "",
              results: [],
              searching: false,
              saving: false,
              error: null,
            };
          }
          return { ...row, saving: false, error: result.error ?? "Could not save row" };
        }),
      );
      const failedCount = results.filter((result) => result.error).length;
      setMessage(
        `${savedItems.length} compan${savedItems.length === 1 ? "y" : "ies"} pasted and autofilled${
          failedCount ? `. ${failedCount} row${failedCount === 1 ? " needs" : "s need"} attention.` : "."
        }`,
      );
    } catch (pasteError) {
      setDraftRows((previous) =>
        previous.map((row, index) =>
          index >= startDraftIndex && index < startDraftIndex + entries.length
            ? { ...row, saving: false }
            : row,
        ),
      );
      setError(pasteError instanceof Error ? pasteError.message : "Could not paste companies");
    } finally {
      setPasting(false);
    }
  }

  function handleCompanyChange(row: DraftSheetRow, accountName: string) {
    const previousTimer = searchTimers.current.get(row.key);
    if (previousTimer) window.clearTimeout(previousTimer);
    patchDraftRow(row.key, {
      accountName,
      results: [],
      searching: accountName.trim().length >= 2,
      error: null,
    });
    if (accountName.trim().length < 2) return;

    const timer = window.setTimeout(async () => {
      try {
        const res = await fetch(
          `/api/salesforce/search-accounts?q=${encodeURIComponent(accountName.trim())}`,
        );
        const data = await res.json();
        if (!res.ok) throw new Error(data.error ?? "Salesforce search failed");
        patchDraftRow(row.key, {
          results: data.accounts ?? [],
          searching: false,
        });
      } catch (searchError) {
        patchDraftRow(row.key, {
          results: [],
          searching: false,
          error:
            searchError instanceof Error ? searchError.message : "Salesforce search failed",
        });
      }
    }, 300);
    searchTimers.current.set(row.key, timer);
  }

  async function addAccountFromRow(
    row: DraftSheetRow,
    selectedAccount?: AccountSearchResult,
  ) {
    if (row.saving) return;
    if (!row.outreachType) {
      patchDraftRow(row.key, { error: "Choose E1 or RCE first." });
      return;
    }
    const accountName = selectedAccount?.accountName ?? row.accountName.trim();
    if (!accountName) {
      patchDraftRow(row.key, { error: "Enter a Salesforce company name or website URL." });
      return;
    }

    patchDraftRow(row.key, {
      accountName,
      results: [],
      searching: false,
      saving: true,
      error: null,
    });
    setError(null);
    setMessage(null);
    try {
      const body = selectedAccount
        ? {
            accountId: selectedAccount.accountId,
            outreachType: row.outreachType,
            weekStart,
            source: "manual",
          }
        : { entry: `${row.outreachType} ${accountName}`, weekStart };
      const res = await fetch("/api/weekly-outreach", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      const data = await res.json();
      if (!res.ok) {
        const matches = Array.isArray(data.candidates)
          ? ` Choose one of: ${data.candidates.join(", ")}`
          : "";
        throw new Error(`${data.error ?? "Could not add company"}${matches}`);
      }
      setItems((previous) => {
        const withoutDuplicate = previous.filter((item) => item.id !== data.item.id);
        return sortItems([...withoutDuplicate, data.item]);
      });
      if (row.key === QUICK_ROW_KEY) {
        patchDraftRow(row.key, { accountName: "", results: [], searching: false, saving: false, error: null });
      } else {
        resetDraftRow(row.key);
      }
      setMessage(`${data.item.account_name} added as ${data.item.outreach_type}.`);
      window.setTimeout(() => companyInputs.current.get(row.key)?.focus(), 0);
    } catch (addError) {
      patchDraftRow(row.key, {
        saving: false,
        error: addError instanceof Error ? addError.message : "Could not add company",
      });
    }
  }

  function handleCompanyKeyDown(
    event: React.KeyboardEvent<HTMLInputElement>,
    row: DraftSheetRow,
    rowIndex: number,
  ) {
    if (event.key === "Escape") {
      patchDraftRow(row.key, { results: [], error: null });
      return;
    }
    if (event.key !== "Enter" || event.shiftKey) {
      handleGridNavigation(event, rowIndex, 1);
      return;
    }
    event.preventDefault();
    const exact = row.results.find(
      (result) =>
        result.accountName.trim().toLowerCase() === row.accountName.trim().toLowerCase(),
    );
    const onlyResult = row.results.length === 1 ? row.results[0] : undefined;
    void addAccountFromRow(row, exact ?? onlyResult);
  }

  function handleQuickKeyDown(event: React.KeyboardEvent<HTMLInputElement>) {
    if (event.key === "Escape") {
      patchDraftRow(QUICK_ROW_KEY, { results: [], error: null });
      return;
    }
    if (event.key !== "Enter" || event.shiftKey) return;
    event.preventDefault();
    const exact = quickRow.results.find(
      (result) => result.accountName.trim().toLowerCase() === quickRow.accountName.trim().toLowerCase(),
    );
    void addAccountFromRow(quickRow, exact ?? (quickRow.results.length === 1 ? quickRow.results[0] : undefined));
  }

  // One name or URL pastes as text and searches; several rows (or Type + Company
  // columns from Excel) save in one go, like pasting into the empty rows below.
  function handleQuickPaste(event: React.ClipboardEvent<HTMLInputElement>) {
    const text = event.clipboardData.getData("text/plain").trim();
    if (!text.includes("\n") && !text.includes("\t")) return;
    void handleSheetPaste(event, items.length, 1, quickRow.outreachType || undefined);
  }

  // "/" from anywhere on the page jumps to the add box.
  useEffect(() => {
    function onKey(event: KeyboardEvent) {
      if (event.key !== "/" || event.metaKey || event.ctrlKey || event.altKey) return;
      const target = event.target as HTMLElement | null;
      if (target && (target.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(target.tagName))) return;
      const input = companyInputs.current.get(QUICK_ROW_KEY);
      if (!input || input.offsetParent === null) return;
      event.preventDefault();
      input.scrollIntoView({ block: "center", behavior: "smooth" });
      input.focus({ preventScroll: true });
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  // Text cells are uncontrolled inputs keyed on their saved value, so a value
  // written in the background (E1 classification) shows up. While a cell has
  // focus its key is frozen, so a poll can't remount it mid-typing.
  const editingCells = useRef(new Map<string, string>());
  function cellKey(itemId: string, field: string, value: string | null) {
    const id = `${itemId}:${field}`;
    return `${field}-${editingCells.current.get(id) ?? value ?? ""}`;
  }
  function freezeCell(itemId: string, field: string, value: string | null) {
    editingCells.current.set(`${itemId}:${field}`, value ?? "");
  }
  function releaseCell(itemId: string, field: string) {
    editingCells.current.delete(`${itemId}:${field}`);
  }

  async function updateRow(
    item: WeeklyOutreachItem,
    requested: WeeklyRowChanges,
  ) {
    // Leaving a text cell without editing it must not write anything. That
    // used to PATCH the cell's stale value back over a value a background
    // job had just filled in (e.g. Industry from the E1 sourcing batch).
    const changes: WeeklyRowChanges = { ...requested };
    const textFields = {
      notes: "notes",
      industry: "industry",
      country: "country",
      city: "city",
      tier: "tier",
      groupName: "group_name",
    } as const;
    for (const [field, column] of Object.entries(textFields) as Array<
      [keyof typeof textFields, (typeof textFields)[keyof typeof textFields]]
    >) {
      if (changes[field] !== undefined && (changes[field] ?? null) === (item[column] ?? null)) {
        delete changes[field];
      }
    }
    if (Object.values(changes).every((value) => value === undefined)) return true;

    const optimisticChanges: Partial<WeeklyOutreachItem> = {};
    if (changes.status !== undefined) optimisticChanges.status = changes.status;
    if (changes.notes !== undefined) optimisticChanges.notes = changes.notes;
    if (changes.draft !== undefined) optimisticChanges.draft = changes.draft;
    if (changes.outreachType !== undefined) optimisticChanges.outreach_type = changes.outreachType;
    if (changes.accountName !== undefined) optimisticChanges.account_name = changes.accountName;
    if (changes.website !== undefined) optimisticChanges.website = changes.website;
    if (changes.industry !== undefined) optimisticChanges.industry = changes.industry;
    if (changes.country !== undefined) optimisticChanges.country = changes.country;
    if (changes.city !== undefined) optimisticChanges.city = changes.city;
    if (changes.tier !== undefined) optimisticChanges.tier = changes.tier;
    if (changes.groupName !== undefined) optimisticChanges.group_name = changes.groupName;
    if (changes.rceDraftEnabled !== undefined) {
      optimisticChanges.rce_draft_enabled = changes.rceDraftEnabled;
    }
    if (changes.rceSecondSent !== undefined) {
      optimisticChanges.rce_second_sent = changes.rceSecondSent;
    }
    setItems((previous) =>
      previous.map((row) => (row.id === item.id ? { ...row, ...optimisticChanges } : row)),
    );
    try {
      const res = await fetch("/api/weekly-outreach", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id: item.id, ...changes }),
      });
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        setError(data.error ?? "Could not update row");
        await load(true);
        return false;
      }
      return true;
    } catch {
      // Offline or the request never arrived: undo the optimistic edit so
      // the screen doesn't show a change that was never saved.
      setError(`Couldn't save the change to ${item.account_name}. Check your connection and try again.`);
      await load(true).catch(() => {});
      return false;
    }
  }

  async function removeRow(item: WeeklyOutreachItem) {
    if (!window.confirm(`Remove ${item.account_name} from this week?`)) return;
    const res = await fetch(`/api/weekly-outreach?id=${item.id}`, { method: "DELETE" }).catch(
      () => null,
    );
    if (!res || !res.ok) {
      const data = res ? await res.json().catch(() => ({})) : {};
      setError(data.error ?? `Couldn't remove ${item.account_name}. Check your connection and try again.`);
      return;
    }
    setItems((previous) => previous.filter((row) => row.id !== item.id));
    setSelectedRowId((selected) => (selected === item.id ? null : selected));
    setMessage(`${item.account_name} was removed from this week's outreach list.`);
  }

  async function moveRowToNextWeek(item: WeeklyOutreachItem) {
    if (movingRows.has(item.id)) return;
    setMovingRows((previous) => new Set(previous).add(item.id));
    setError(null);
    try {
      const res = await fetch("/api/weekly-outreach", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          id: item.id,
          moveToNextWeekFrom: item.week_start,
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error ?? "Could not move row to next week");
      setItems((previous) => previous.filter((row) => row.id !== item.id));
      setSelectedRowId((selected) => (selected === item.id ? null : selected));
      setMessage(
        `${item.account_name} moved to ${weekLabel(data.movedToWeekStart)}. Its draft and prepared information were kept.`,
      );
    } catch (moveError) {
      setError(
        moveError instanceof Error ? moveError.message : "Could not move row to next week",
      );
      await load(true);
    } finally {
      setMovingRows((previous) => {
        const next = new Set(previous);
        next.delete(item.id);
        return next;
      });
    }
  }

  // Bulk actions run one row at a time so the server places each move in
  // order, and a failure on one row never undoes the others.
  async function moveCheckedToNextWeek() {
    const rows = checkedItems.filter((item) => !movingRows.has(item.id));
    if (rows.length === 0 || bulkBusy) return;
    setError(null);
    setMovingRows((previous) => new Set([...previous, ...rows.map((row) => row.id)]));
    const moved = new Set<string>();
    const failed: string[] = [];
    let target: string | null = null;
    for (const [i, item] of rows.entries()) {
      setBulkBusy(`Moving ${i + 1} of ${rows.length}…`);
      try {
        const res = await fetch("/api/weekly-outreach", {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ id: item.id, moveToNextWeekFrom: item.week_start }),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.error ?? "move failed");
        moved.add(item.id);
        target = typeof data.movedToWeekStart === "string" ? data.movedToWeekStart : target;
      } catch {
        failed.push(item.account_name);
      }
    }
    setItems((previous) => previous.filter((row) => !moved.has(row.id)));
    setCheckedRows((previous) => new Set([...previous].filter((id) => !moved.has(id))));
    setSelectedRowId((selected) => (selected && moved.has(selected) ? null : selected));
    setMovingRows((previous) => new Set([...previous].filter((id) => !rows.some((row) => row.id === id))));
    setBulkBusy(null);
    if (moved.size > 0) {
      setMessage(
        `${moved.size} ${moved.size === 1 ? "company" : "companies"} moved to ${target ? weekLabel(target) : "next week"}. Drafts and prepared information were kept.`,
      );
    }
    if (failed.length > 0) {
      setError(`Couldn't move ${failed.join(", ")}. Check your connection and try again.`);
      await load(true);
    }
  }

  async function removeChecked() {
    const rows = checkedItems;
    if (rows.length === 0 || bulkBusy) return;
    if (!window.confirm(`Remove ${rows.length} ${rows.length === 1 ? "company" : "companies"} from this week?`)) return;
    setError(null);
    const removed = new Set<string>();
    const failed: string[] = [];
    for (const [i, item] of rows.entries()) {
      setBulkBusy(`Removing ${i + 1} of ${rows.length}…`);
      const res = await fetch(`/api/weekly-outreach?id=${item.id}`, { method: "DELETE" }).catch(() => null);
      if (res?.ok) removed.add(item.id);
      else failed.push(item.account_name);
    }
    setItems((previous) => previous.filter((row) => !removed.has(row.id)));
    setCheckedRows((previous) => new Set([...previous].filter((id) => !removed.has(id))));
    setSelectedRowId((selected) => (selected && removed.has(selected) ? null : selected));
    setBulkBusy(null);
    if (removed.size > 0) setMessage(`${removed.size} ${removed.size === 1 ? "company" : "companies"} removed from this week's outreach list.`);
    if (failed.length > 0) setError(`Couldn't remove ${failed.join(", ")}. Check your connection and try again.`);
  }

  const followUpItem = followUpItemId
    ? items.find((item) => item.id === followUpItemId) ?? null
    : null;

  const anySheetOpen = Boolean(reviewingRceId || followUpItemId);
  useEffect(() => {
    if (!anySheetOpen || typeof window === "undefined") return;
    const vv = window.visualViewport;
    if (!vv) return;
    const update = () => {
      const keyboard = window.innerHeight - vv.height > 120;
      setVisibleViewport({ height: Math.round(vv.height), keyboard });
    };
    update();
    vv.addEventListener("resize", update);
    vv.addEventListener("scroll", update);
    return () => {
      vv.removeEventListener("resize", update);
      vv.removeEventListener("scroll", update);
      setVisibleViewport(null);
    };
  }, [anySheetOpen]);
  useEffect(() => {
    setReviewContextOpen(false);
    setReviewMenuOpen(false);
  }, [reviewingRceId]);
  useEffect(() => {
    setFollowUpMenuOpen(false);
  }, [followUpItemId]);
  // On phones the sheet is exactly the visible viewport (keyboard excluded);
  // on larger screens the old centred box.
  const sheetStyle: React.CSSProperties | undefined =
    visibleViewport && typeof window !== "undefined" && window.innerWidth < 640
      ? { height: visibleViewport.height, maxHeight: visibleViewport.height }
      : undefined;
  const keyboardOpen = Boolean(visibleViewport?.keyboard);
  function blurActive() {
    (document.activeElement as HTMLElement | null)?.blur?.();
  }

  /** Rows still waiting on their follow-up, in the order shown, so Send can move on to the next one. */
  function nextFollowUpAfter(currentId: string, list: WeeklyOutreachItem[] = orderedItems): WeeklyOutreachItem | null {
    const waiting = (row: WeeklyOutreachItem) =>
      row.outreach_type === "RCE" && row.status === "sent" && !row.rce_second_sent && row.rce_follow_up_trackable && row.id !== currentId;
    const at = list.findIndex((row) => row.id === currentId);
    return list.slice(at + 1).find(waiting) ?? list.slice(0, Math.max(0, at)).find(waiting) ?? null;
  }
  const followUpsLeft = followUpItemId
    ? orderedItems.filter((row) => row.outreach_type === "RCE" && row.status === "sent" && !row.rce_second_sent && row.rce_follow_up_trackable && row.id !== followUpItemId).length
    : 0;

  function closeFollowUp() {
    setFollowUpItemId(null);
    setFollowUpBody("");
    setFollowUpPreview(null);
    setFollowUpError(null);
    setFollowUpNotTracked(false);
    setFollowUpIgnoreReply(false);
  }

  async function openFollowUp(item: WeeklyOutreachItem) {
    setFollowUpItemId(item.id);
    setFollowUpBody("");
    setFollowUpPreview(null);
    setFollowUpError(null);
    setFollowUpIgnoreReply(false);
    // Sent by hand and not linked yet: the preview looks in Sent Items for the chain.
    const canTry = Boolean(item.rce_follow_up_trackable || item.rce_manual_link_pending);
    setFollowUpNotTracked(!canTry);
    if (!canTry) return;
    setFollowUpLoading(true);
    try {
      const res = await fetch("/api/weekly-outreach/followup-rce", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id: item.id, action: "preview" }),
      });
      const data = await res.json();
      if (!res.ok) {
        if (data.code === "NOT_TRACKED") {
          setFollowUpNotTracked(true);
          if ((item.rce_manual_link_pending || data.wrongThread) && data.error) setFollowUpError(data.error);
          return;
        }
        if (data.code === "OUTLOOK_RECONNECT_REQUIRED") setOutlookReconnectRequired(true);
        throw new Error(data.error ?? "Could not prepare the follow-up");
      }
      setFollowUpBody(data.body ?? "");
      setFollowUpPreview({
        daysSinceFirst: data.daysSinceFirst ?? 0,
        firstSentAt: data.firstSentAt,
        recipients: data.recipients ?? [],
        threadFound: Boolean(data.threadFound),
        threadChecked: Boolean(data.threadChecked),
        threadError: data.threadError ?? null,
        firstNamePlaceholder: Boolean(data.firstNamePlaceholder),
        replyDetected: data.replyDetected ?? null,
        linkNote: data.linkNote ?? null,
      });
    } catch (previewError) {
      setFollowUpError(
        previewError instanceof Error ? previewError.message : "Could not prepare the follow-up",
      );
    } finally {
      setFollowUpLoading(false);
    }
  }

  async function sendFollowUp() {
    if (!followUpItem || followUpSending) return;
    setFollowUpSending(true);
    setFollowUpError(null);
    try {
      const res = await fetch("/api/weekly-outreach/followup-rce", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          id: followUpItem.id,
          action: "send",
          body: followUpBody,
          ignoreReply: followUpIgnoreReply,
        }),
      });
      const data = await res.json().catch(() => ({
        error: "The server didn't answer properly. Check Outlook's Sent Items before trying again.",
      }));
      if (!res.ok) {
        if (data.code === "OUTLOOK_RECONNECT_REQUIRED") setOutlookReconnectRequired(true);
        throw new Error(data.error ?? "Could not send the follow-up");
      }
      setItems((previous) =>
        sortItems(previous.map((row) => (row.id === data.item.id ? data.item : row))),
      );
      const next = nextFollowUpAfter(followUpItem.id);
      setMessage(`Follow-up sent to ${followUpItem.account_name}.${next ? ` Next: ${next.account_name}.` : " That was the last one."}`);
      closeFollowUp();
      // Straight on to the next row still waiting, like the RCE review.
      if (next) void openFollowUp(next);
    } catch (sendError) {
      setFollowUpError(sendError instanceof Error ? sendError.message : "Could not send the follow-up");
    } finally {
      setFollowUpSending(false);
    }
  }

  async function confirmSecondRceSent(item: WeeklyOutreachItem) {
    await updateRow(item, { status: "sent", rceSecondSent: true });
    setMessage(`${item.account_name} is complete after the second reconnect email.`);
  }

  async function prepareE1s() {
    const e1s = items.filter(
      (item) => isE1ReadyForSourcing(item, retryableSourcingJobIds),
    );
    if (e1s.length === 0) {
      setMessage("There are no unsourced E1s in this week.");
      return;
    }
    setSaving(true);
    setError(null);
    try {
      const res = await fetch("/api/jobs/start", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          kind: "sourcing_bulk",
          input: {
            entries: e1s.map((item) => item.website || item.account_name),
            weeklyOutreachIds: e1s.map((item) => item.id),
          },
          label: `Weekly Outreach: ${e1s.length} E1${e1s.length === 1 ? "" : "s"}`,
          resultRoute: "/sourcing?jobId={jobId}",
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error ?? "Could not create sourcing batch");
      const markRes = await fetch("/api/weekly-outreach", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          ids: e1s.map((item) => item.id),
          status: "researching",
          sourcingJobId: data.jobId,
        }),
      });
      if (!markRes.ok) {
        // The batch is running, but the rows weren't marked, so they still
        // look unsourced. Say so, so the button isn't pressed again.
        setError(
          "The Sourcing batch started, but these rows couldn't be marked as researching. Don't start another batch; refresh in a minute.",
        );
      }
      setMessage(`Created one Sourcing batch for ${e1s.length} E1s. Nothing was sent.`);
      await load(true);
      router.push(`/sourcing?jobId=${data.jobId}`);
    } catch (prepareError) {
      setError(
        prepareError instanceof Error
          ? prepareError.message
          : "Could not create sourcing batch",
      );
    } finally {
      setSaving(false);
    }
  }

  async function prepareRce(item: WeeklyOutreachItem): Promise<boolean> {
    if (item.rce_draft_enabled === false) {
      setMessage(`${item.account_name} is opted out of RCE drafting.`);
      return false;
    }
    setPreparingRces((previous) => new Set(previous).add(item.id));
    setError(null);
    try {
      const res = await fetch("/api/weekly-outreach/prepare-rce", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id: item.id }),
      });
      // A timeout returns an HTML error page, not JSON.
      const data = await res.json().catch(() => ({
        error: "Preparing this reconnect took too long or failed on the server. Try again.",
      }));
      if (!res.ok) {
        if (data.code === "OUTLOOK_RECONNECT_REQUIRED") {
          setOutlookReconnectRequired(true);
        }
        throw new Error(data.error ?? "Could not prepare reconnect");
      }
      setItems((previous) =>
        previous.map((row) => (row.id === item.id ? data.item : row)),
      );
      if (data.warning) setMessage(data.warning);
      return true;
    } catch (prepareError) {
      setError(
        prepareError instanceof Error ? prepareError.message : "Could not prepare reconnect",
      );
      return false;
    } finally {
      setPreparingRces((previous) => {
        const next = new Set(previous);
        next.delete(item.id);
        return next;
      });
    }
  }

  async function prepareAllRces() {
    const rces = items.filter(
      (item) =>
        item.outreach_type === "RCE" &&
        item.rce_draft_enabled !== false &&
        item.status !== "sent" &&
        !item.draft,
    );
    if (rces.length === 0) {
      setMessage("No undrafted RCEs are currently selected for drafting.");
      return;
    }
    let preparedCount = 0;
    // Two at a time: each one runs several Outlook searches, and the mailbox
    // refuses too many at once.
    for (let index = 0; index < rces.length; index += 2) {
      const results = await Promise.all(rces.slice(index, index + 2).map(prepareRce));
      preparedCount += results.filter(Boolean).length;
    }
    if (preparedCount > 0) {
      setMessage(
        `Prepared ${preparedCount} Outlook reply draft${preparedCount === 1 ? "" : "s"}. Nothing was sent.${counts.rceSkipped > 0 ? ` ${counts.rceSkipped} opted-out RCE${counts.rceSkipped === 1 ? " was" : "s were"} skipped.` : ""}`,
      );
    }
  }

  function clearConfirmSend() {
    if (confirmSendTimer.current !== null) window.clearTimeout(confirmSendTimer.current);
    confirmSendTimer.current = null;
    setConfirmingSend(false);
  }

  /**
   * `fromQueue` = moving within an open sheet (next draft), which keeps the
   * queue fixed. Opening from the sheet rows starts a fresh queue.
   */
  function openRceReview(item: WeeklyOutreachItem, options?: { fromQueue?: boolean }) {
    if (!options?.fromQueue) {
      const ids = pendingRceReviews.map((row) => row.id);
      setReviewQueueIds(ids.includes(item.id) ? ids : [...ids, item.id]);
    }
    cancelAutoSaveTimer();
    setReviewingRceId(item.id);
    setTakeoverContacts(null);
    setNewContactOpen(false);
    setNewContact({ firstName: "", lastName: "", email: "", title: "" });
    if (item.takeover) {
      void fetch("/api/weekly-outreach/review-rce", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id: item.id, action: "contacts" }),
      })
        .then((res) => res.json())
        .then((data) => {
          if (reviewingIdRef.current === item.id) setTakeoverContacts(data.contacts ?? []);
        })
        .catch(() => setTakeoverContacts([]));
    }
    setReviewDraft(item.draft ?? "");
    reviewDraftRef.current = item.draft ?? "";
    reviewingIdRef.current = item.id;
    savedDraftRef.current = { id: item.id, text: item.draft ?? "" };
    setAutoSave({ state: "idle" });
    clearConfirmSend();
    setSheetError(null);
    setError(null);
  }

  function closeReviewSheet() {
    cancelAutoSaveTimer();
    reviewingIdRef.current = null;
    savedDraftRef.current = null;
    setAutoSave({ state: "idle" });
    clearConfirmSend();
    setSheetError(null);
    setReviewingRceId(null);
    setReviewDraft("");
    setReviewQueueIds([]);
  }

  /** After a send or "mark sent": open the next draft, or finish. */
  function advanceRceReview(next: WeeklyOutreachItem | null) {
    if (next) {
      openRceReview(next, { fromQueue: true });
      return;
    }
    closeReviewSheet();
    setMessage("All RCEs reviewed.");
  }

  function startConfirmSend() {
    clearConfirmSend();
    setSheetError(null);
    setConfirmingSend(true);
    // Back to "Approve & Send" if not confirmed within a few seconds.
    confirmSendTimer.current = window.setTimeout(() => {
      confirmSendTimer.current = null;
      setConfirmingSend(false);
    }, 5000);
  }

  useEffect(
    () => () => {
      if (confirmSendTimer.current !== null) window.clearTimeout(confirmSendTimer.current);
    },
    [],
  );

  // ── Auto-save ──────────────────────────────────────────────────────────
  function cancelAutoSaveTimer() {
    if (autoSaveTimer.current !== null) window.clearTimeout(autoSaveTimer.current);
    autoSaveTimer.current = null;
  }

  function hasUnsavedDraft(): boolean {
    const id = reviewingIdRef.current;
    const text = reviewDraftRef.current;
    if (!id || !text.trim()) return false;
    return savedDraftRef.current?.id !== id || savedDraftRef.current.text !== text;
  }

  /** Saves the current text if it differs from what's stored. Queued behind any save in flight. */
  function saveDraftNow(): Promise<boolean> {
    const run = saveChain.current.then(async () => {
      const id = reviewingIdRef.current;
      const text = reviewDraftRef.current;
      if (!id || !hasUnsavedDraft()) return true;
      setAutoSave({ state: "saving" });
      try {
        const res = await fetch("/api/weekly-outreach/review-rce", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ id, action: "save", draft: text }),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) {
          if (data.code === "OUTLOOK_RECONNECT_REQUIRED") setOutlookReconnectRequired(true);
          throw new Error(data.error ?? "Couldn't save to Outlook.");
        }
        if (data.item) {
          setItems((previous) => previous.map((row) => (row.id === id ? data.item : row)));
        }
        // Only counts for the row it was saved on (the sheet may have moved on).
        if (reviewingIdRef.current === id) {
          savedDraftRef.current = { id, text };
          setAutoSave(
            reviewDraftRef.current === text ? { state: "saved" } : { state: "saving" },
          );
        }
        return true;
      } catch (saveError) {
        if (reviewingIdRef.current === id) {
          setAutoSave({
            state: "error",
            message:
              saveError instanceof TypeError
                ? "Couldn't save. Check your connection."
                : saveError instanceof Error
                  ? saveError.message
                  : "Couldn't save to Outlook.",
          });
        }
        return false;
      }
    });
    saveChain.current = run.catch(() => false);
    return run;
  }

  function handleReviewDraftChange(text: string) {
    setReviewDraft(text);
    reviewDraftRef.current = text;
    cancelAutoSaveTimer();
    if (!hasUnsavedDraft()) return;
    autoSaveTimer.current = window.setTimeout(() => {
      autoSaveTimer.current = null;
      void saveDraftNow();
    }, 1500);
  }

  /**
   * Finish any pending save before sending, closing or moving on, so the
   * stored text is exactly what's in the box. False if that last save failed.
   */
  async function flushDraftSave(): Promise<boolean> {
    cancelAutoSaveTimer();
    await saveChain.current;
    if (!hasUnsavedDraft()) return true;
    return saveDraftNow();
  }

  useEffect(() => {
    if (!reviewingRceId) return;
    // Closing the tab inside the 1.5s window would drop the last edit: warn.
    function onBeforeUnload(event: BeforeUnloadEvent) {
      if (!hasUnsavedDraft()) return;
      event.preventDefault();
      event.returnValue = "";
    }
    window.addEventListener("beforeunload", onBeforeUnload);
    return () => window.removeEventListener("beforeunload", onBeforeUnload);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [reviewingRceId]);

  useEffect(() => () => cancelAutoSaveTimer(), []);

  async function goToNextRceReview(next: WeeklyOutreachItem) {
    if (reviewSaving) return;
    setReviewSaving(true);
    try {
      if (!(await flushDraftSave())) {
        setSheetError("Your last edit didn't save, so this email stays open. Retry the save first.");
        return;
      }
      openRceReview(next, { fromQueue: true });
    } finally {
      setReviewSaving(false);
    }
  }

  function reportSalesforceNotes(account: string, notes: unknown) {
    if (Array.isArray(notes) && notes.length > 0) {
      setError(`${account}: email sent, but Salesforce needs a hand. ${notes.join(" ")}`);
    }
  }

  /** Swap the greeting's name when the recipient changes. */
  function withFirstName(text: string, firstName: string | null): string {
    if (!firstName) return text;
    return text.replace(/^(\s*(?:Hi|Hello|Hey|Dear)\s+)[^,\n]+,/i, `$1${firstName},`);
  }

  async function changeTakeoverRecipient(choice: { contactId: string } | { newContact: typeof newContact }) {
    if (!reviewingRce || recipientSaving) return;
    setRecipientSaving(true);
    setSheetError(null);
    try {
      const res = await fetch("/api/weekly-outreach/review-rce", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id: reviewingRce.id, action: "recipient", ...choice }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error ?? "Could not change the contact");
      setItems((previous) => previous.map((row) => (row.id === data.item.id ? data.item : row)));
      const first =
        "contactId" in choice
          ? takeoverContacts?.find((c) => c.id === choice.contactId)?.firstName ?? null
          : choice.newContact.firstName.trim();
      const swapped = withFirstName(reviewDraftRef.current, first);
      if (swapped !== reviewDraftRef.current) handleReviewDraftChange(swapped);
      setNewContactOpen(false);
    } catch (recipientError) {
      setSheetError(recipientError instanceof Error ? recipientError.message : "Could not change the contact");
    } finally {
      setRecipientSaving(false);
    }
  }

  async function copyReviewDraft() {
    if (!reviewDraft.trim()) return;
    await navigator.clipboard.writeText(reviewDraft);
    setMessage("Reconnect draft copied. Paste it into the existing Outlook chain.");
  }

  async function reviewRce(action: "send" | "dismiss") {
    if (!reviewingRce || reviewSaving) return false;
    if (action === "send") {
      // Confirmed in place by the "Confirm send" button; never twice at once.
      if (sendInFlight.current) return false;
      sendInFlight.current = true;
      clearConfirmSend();
    }
    // Worked out before the send, because the row leaves the queue once it turns "sent".
    const next = nextPendingRceReview;
    if (
      action === "dismiss" &&
      !window.confirm("Dismiss this reconnect draft and remove the matching Outlook draft?")
    ) {
      return false;
    }
    setReviewSaving(true);
    setError(null);
    setSheetError(null);
    try {
      if (action === "send") {
        // The sent email must be exactly the text in the box: finish the
        // pending save first, and don't send if it fails.
        if (!(await flushDraftSave())) {
          throw new Error("Your latest edit didn't save to Outlook, so nothing was sent. Retry the save, then send.");
        }
      } else {
        cancelAutoSaveTimer();
        await saveChain.current;
      }
      const res = await fetch("/api/weekly-outreach/review-rce", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          id: reviewingRce.id,
          action,
          draft: reviewDraftRef.current,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        if (data.code === "OUTLOOK_RECONNECT_REQUIRED") {
          setOutlookReconnectRequired(true);
        }
        throw new Error(
          data.error ??
            (action === "send" ? "The email was not sent. Try again." : "Could not review reconnect"),
        );
      }
      setItems((previous) =>
        previous.map((item) => (item.id === reviewingRce.id ? data.item : item)),
      );
      if (action === "send") {
        if (typeof data.salesforceSummary === "string" && data.salesforceSummary) {
          setMessage(`${reviewingRce.account_name} sent. ${data.salesforceSummary}`);
        }
        reportSalesforceNotes(reviewingRce.account_name, data.salesforceNotes);
      }
      if (action === "send") {
        advanceRceReview(next);
      } else {
        closeReviewSheet();
        setMessage(`Reconnect draft for ${reviewingRce.account_name} dismissed.`);
      }
      return true;
    } catch (reviewError) {
      // Stay on this email: the error sits next to the buttons, nothing advances.
      const text =
        reviewError instanceof TypeError
          ? "Couldn't reach the server. Check your connection and try again."
          : reviewError instanceof Error
            ? reviewError.message
            : "Could not review reconnect";
      setSheetError(text);
      return false;
    } finally {
      if (action === "send") sendInFlight.current = false;
      setReviewSaving(false);
    }
  }

  // Manual copy-and-paste flow: the email was already sent from Outlook by hand, so this
  // only records the row as sent and jumps straight to the next draft awaiting review.
  async function markRceSentAndOpenNext() {
    if (!reviewingRce || reviewSaving) return;
    const sentItem = reviewingRce;
    // Worked out before the update, because the row leaves the queue once it turns "sent".
    const next = nextPendingRceReview;
    clearConfirmSend();
    setReviewSaving(true);
    setError(null);
    setSheetError(null);
    try {
      if (!(await flushDraftSave())) {
        setSheetError("Your last edit didn't save, so this email stays open. Retry the save first.");
        return;
      }
      // Every row goes through mark_sent: it also finds the email in Sent
      // Items and links the row to the chain it actually went into, so the
      // follow-up lands there (lib/rce-manual-send.ts).
      let saved = false;
      const res = await fetch("/api/weekly-outreach/review-rce", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id: sentItem.id, action: "mark_sent", draft: reviewDraftRef.current }),
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok && data.item) {
        saved = true;
        setItems((previous) => previous.map((row) => (row.id === sentItem.id ? data.item : row)));
        reportSalesforceNotes(sentItem.account_name, data.salesforceNotes);
        const parts = [data.linkNote, data.salesforceSummary].filter((part): part is string => typeof part === "string" && part.length > 0);
        if (parts.length > 0) setMessage(`${sentItem.account_name}: ${parts.join(" ")}`);
      }
      if (!saved) {
        setSheetError(`Couldn't mark ${sentItem.account_name} sent. Try again.`);
        return;
      }
      advanceRceReview(next);
    } finally {
      setReviewSaving(false);
    }
  }

  // Used by the X button, a click on the dimmed backdrop, and the Escape key.
  async function closeRceReview() {
    if (!reviewingRce || reviewSaving) return;
    // Finish the pending save on the way out. If it fails the sheet stays open
    // with the error showing, so an edit is never lost without warning.
    setReviewSaving(true);
    try {
      if (!(await flushDraftSave())) {
        setSheetError("Your last edit didn't save, so the email stays open. Retry, or copy your text first.");
        return;
      }
      closeReviewSheet();
    } finally {
      setReviewSaving(false);
    }
  }

  async function copyCsv() {
    const headers = [
      "Week",
      "Type",
      "Company",
      "Industry",
      "Country",
      "City",
      "Tier",
      "Subgroup / Sequence",
      "Source",
      "RCE Days",
      "Status",
      "Notes",
    ];
    const rows = items.map((item) => [
      item.week_start,
      item.outreach_type,
      item.account_name,
      item.industry,
      item.country,
      item.city,
      item.tier,
      item.group_name,
      item.source,
      item.rce_days,
      item.status,
      item.notes,
    ]);
    const csv = [headers, ...rows]
      .map((row) => row.map(csvCell).join(","))
      .join("\n");
    await navigator.clipboard.writeText(csv);
    setMessage("Weekly Outreach copied as CSV.");
  }

  function downloadExcel() {
    window.location.assign(
      `/api/weekly-outreach/export?weekStart=${encodeURIComponent(weekStart)}`,
    );
  }

  return (
    <>
      <PageHeader
        title="Weekly outreach"
        subtitle={`${counts.total} / ${WEEKLY_GOAL} weekly goal · ${counts.rce} RCE · ${counts.e1} E1 · ${counts.ready} drafts ready`}
        actions={
          <WeekPicker value={weekStart} onChange={setWeekStart} />
        }
      />
      <PageContent>
        {error && (
          <Alert variant="danger" onDismiss={() => setError(null)}>
            {error}
          </Alert>
        )}
        {message && (
          <p className="flex items-start justify-between gap-3 text-sm text-ink-secondary" role="status">
            <span className="min-w-0 flex-1">{message}</span>
            <button
              type="button"
              onClick={() => setMessage(null)}
              className="shrink-0 text-ink-muted hover:text-ink"
              aria-label="Dismiss"
            >
              Dismiss
            </button>
          </p>
        )}
        {outlookReconnectRequired && (
          <Alert variant="info" onDismiss={() => setOutlookReconnectRequired(false)}>
            Outlook needs one permission refresh before it can create editable reply drafts.{" "}
            <a className="text-info underline underline-offset-2" href="/api/microsoft/connect">
              Reconnect Outlook
            </a>
          </Alert>
        )}

        <div className="rounded-md border border-line bg-white p-4">
          <div className="flex flex-col gap-4 xl:flex-row xl:items-center xl:justify-between">
            <div className="min-w-0 flex-1">
              <div className="flex items-baseline gap-2">
                <span className="text-2xl font-normal tabular-nums text-ink">{counts.total}</span>
                <span className="text-sm tabular-nums text-ink-secondary">/ {WEEKLY_GOAL}</span>
                <span className="text-sm text-ink-secondary">
                  {counts.total >= WEEKLY_GOAL
                    ? `${counts.total - WEEKLY_GOAL} above goal`
                    : `${WEEKLY_GOAL - counts.total} remaining`}
                </span>
              </div>
              <div className="mt-2 h-1.5 max-w-xl overflow-hidden rounded-sm bg-surface-4">
                <div
                  className={`h-full rounded-sm transition-all ${
                    counts.total >= WEEKLY_GOAL ? "bg-ok" : "bg-info"
                  }`}
                  style={{ width: `${goalPercent}%` }}
                />
              </div>
            </div>
            <div className="grid w-full grid-cols-2 gap-2 sm:flex sm:w-auto sm:flex-wrap sm:items-center">
              <Button className="w-full sm:w-auto" variant={unfinishedFirst ? "secondary" : "ghost"} onClick={toggleUnfinishedFirst} disabled={items.length === 0}>
                {unfinishedFirst ? "Unfinished first ✓" : "Unfinished first"}
              </Button>
              <Button className="w-full sm:w-auto" variant="ghost" onClick={copyCsv} disabled={items.length === 0}>
                Copy CSV
              </Button>
              <Button className="w-full sm:w-auto" variant="ghost" onClick={downloadExcel} disabled={items.length === 0}>
                Download Excel
              </Button>
              <Button
                variant="secondary"
                onClick={prepareAllRces}
                disabled={pasting || preparingRces.size > 0 || counts.rceToDraft === 0}
                className="col-span-2 w-full sm:col-span-1 sm:w-auto"
              >
                Prepare RCE drafts ({counts.rceToDraft})
              </Button>
              <Button className="col-span-2 w-full sm:col-span-1 sm:w-auto" onClick={prepareE1s} disabled={pasting || saving || e1ToSourceCount === 0}>
                Prepare E1 sourcing batch ({e1ToSourceCount})
              </Button>
            </div>
          </div>
        </div>

        <div className="space-y-3 md:hidden">
          {quickRow ? (
            <div className="rounded-md border border-line bg-white p-4">
              <div className="mb-3 flex items-center justify-between">
                <h2 className="text-sm text-ink">Add to this week</h2>
                <span className="text-xs text-ink-secondary">Salesforce autofill</span>
              </div>
              <div className="mb-3 grid grid-cols-2 gap-2">
                {(["E1", "RCE"] as WeeklyOutreachType[]).map((type) => (
                  <button
                    key={type}
                    type="button"
                    onClick={() => setQuickType(type)}
                    className={`h-11 rounded-sm border text-sm font-medium ${
                      quickRow.outreachType === type
                        ? "border-navy bg-navy text-white"
                        : "border-line-strong bg-white text-ink"
                    }`}
                  >
                    {type}
                  </button>
                ))}
              </div>
              <div className="relative">
                <input
                  value={quickRow.accountName}
                  onPaste={handleQuickPaste}
                  onChange={(event) =>
                    handleCompanyChange(quickRow, event.target.value)
                  }
                  onKeyDown={(event) => {
                    if (event.key === "Enter" && !event.shiftKey) {
                      event.preventDefault();
                      const exact = quickRow.results.find(
                        (result) =>
                          result.accountName.toLowerCase() ===
                          quickRow.accountName.trim().toLowerCase(),
                      );
                      void addAccountFromRow(
                        quickRow,
                        exact ??
                          (quickRow.results.length === 1
                            ? quickRow.results[0]
                            : undefined),
                      );
                    }
                  }}
                  disabled={quickRow.saving}
                  className="h-12 w-full rounded-sm border border-line-strong bg-white px-3 text-base focus:border-ink focus:outline-none focus:ring-2 focus:ring-surface-4"
                  placeholder="Search Salesforce company"
                />
                {quickRow.searching || quickRow.saving ? (
                  <span className="absolute right-3 top-4 text-xs text-ink-muted">
                    {quickRow.saving ? "Saving…" : "Searching…"}
                  </span>
                ) : null}
                {quickRow.results.length > 0 ? (
                  <div className="absolute left-0 right-0 top-12 z-40 max-h-64 overflow-y-auto rounded-b-md border border-line bg-white shadow-xl">
                    {quickRow.results.map((account) => (
                      <button
                        key={account.accountId}
                        type="button"
                        onClick={() => void addAccountFromRow(quickRow, account)}
                        className="block w-full border-b border-line px-3 py-3 text-left last:border-0 hover:bg-surface-3"
                      >
                        <span className="block text-sm font-medium text-ink">{account.accountName}</span>
                        {account.website ? (
                          <span className="text-xs text-ink-secondary">{account.website}</span>
                        ) : null}
                      </button>
                    ))}
                  </div>
                ) : null}
              </div>
              {quickRow.error ? (
                <p className="mt-2 text-xs text-danger">{quickRow.error}</p>
              ) : null}
            </div>
          ) : null}

          {orderedItems.map((item, index) => (
            <div key={item.id} className={`rounded-md border border-line p-4 ${sentRowTone(item)}`}>
              <div className="flex items-start justify-between gap-3">
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-2">
                    <Badge>{item.outreach_type}</Badge>
                    <span className="text-xs tabular-nums text-ink-secondary">#{index + 1}</span>
                    {item.status === "sent" ? (
                      <span className="text-xs text-ink-secondary">
                        {item.outreach_type === "RCE" && item.rce_second_sent ? "Complete" : "Sent"}
                      </span>
                    ) : null}
                  </div>
                  <h3 className="mt-2 break-words text-base font-medium text-ink">
                    {item.account_name}
                  </h3>
                  <p className="mt-1 text-xs text-ink-secondary">
                    {[item.industry, item.country, item.city].filter(Boolean).join(" · ") ||
                      "Salesforce details unavailable"}
                  </p>
                </div>
                <select
                  value={item.status}
                  onChange={(event) => {
                    const status = event.target.value as WeeklyOutreachStatus;
                    updateRow(item, {
                      status,
                      rceSecondSent:
                        item.outreach_type === "RCE" && status !== "sent"
                          ? false
                          : undefined,
                    });
                  }}
                  className="h-9 rounded-sm border border-line-strong bg-white px-2 text-xs text-ink"
                >
                  {STATUSES.map((status) => (
                    <option key={status.value} value={status.value}>
                      {status.label}
                    </option>
                  ))}
                </select>
              </div>

              <div className="mt-3 grid grid-cols-2 gap-3 text-xs">
                <div>
                  <span className="block text-ink-secondary">Tier</span>
                  <span className="text-sm text-ink">{item.tier || "—"}</span>
                </div>
                <div>
                  <span className="block text-ink-secondary">Subgroup / Sequence</span>
                  <span className="break-words text-sm text-ink">{item.group_name || "—"}</span>
                </div>
              </div>

              {item.outreach_type === "RCE" && !item.draft ? (
                <label className="mt-3 flex min-h-12 items-center justify-between gap-3 rounded-sm border border-line px-3 py-2">
                  <span>
                    <span className="block text-sm text-ink">Draft this RCE</span>
                    <span className="block text-xs text-ink-secondary">
                      {item.rce_draft_enabled === false
                        ? "Skipped when you prepare the batch"
                        : "Included in the next draft batch"}
                    </span>
                  </span>
                  <input
                    type="checkbox"
                    checked={item.rce_draft_enabled !== false}
                    disabled={preparingRces.has(item.id)}
                    onChange={(event) =>
                      void updateRow(item, { rceDraftEnabled: event.target.checked })
                    }
                    className="h-6 w-6 rounded-sm border-line-strong accent-ink"
                    aria-label={`Draft reconnect for ${item.account_name}`}
                  />
                </label>
              ) : null}

              <details className="mt-3 border-t border-line pt-3">
                <summary className="cursor-pointer text-sm text-info underline underline-offset-2">
                  Edit Salesforce fields
                </summary>
                <div className="mt-3 grid grid-cols-2 gap-2">
                  {([
                    ["Industry", "industry", item.industry],
                    ["Country", "country", item.country],
                    ["City", "city", item.city],
                    ["Tier", "tier", item.tier],
                    ["Subgroup / Sequence", "groupName", item.group_name],
                  ] as const).map(([label, field, value]) => (
                    <label key={field} className={field === "industry" || field === "groupName" ? "col-span-2" : ""}>
                      <span className="mb-1 block text-xs text-ink-secondary">{label}</span>
                      <input
                        key={cellKey(item.id, `m-${field}`, value)}
                        defaultValue={value ?? ""}
                        onFocus={() => freezeCell(item.id, `m-${field}`, value)}
                        onBlur={(event) => {
                          releaseCell(item.id, `m-${field}`);
                          void updateRow(item, { [field]: event.target.value || null });
                        }}
                        className="h-10 w-full rounded-sm border border-line-strong px-2 text-sm text-ink"
                      />
                    </label>
                  ))}
                </div>
              </details>

              <textarea
                defaultValue={item.notes ?? ""}
                onBlur={(event) => updateRow(item, { notes: event.target.value || null })}
                className="mt-3 min-h-20 w-full rounded-sm border border-line-strong p-3 text-sm text-ink"
                placeholder="Trip, angle, reminder…"
              />

              <div className="mt-3 grid grid-cols-2 gap-2">
                {item.outreach_type === "RCE" ? (
                  item.status === "sent" ? (
                    item.rce_second_sent ? (
                      <div className="col-span-2 px-3 py-2 text-center text-sm text-ink-secondary">
                        Reconnect complete
                      </div>
                    ) : (
                      <Button
                        variant="secondary"
                        className="col-span-2 w-full"
                        onClick={() =>
                          (item.rce_follow_up_trackable || item.rce_manual_link_pending)
                            ? void openFollowUp(item)
                            : armOrRun(`second:${item.id}`, () => void confirmSecondRceSent(item))
                        }
                        title={
                          (item.rce_follow_up_trackable || item.rce_manual_link_pending)
                            ? "Preview and send the short follow-up into the same Outlook thread"
                            : "Mark the second email as sent"
                        }
                      >
                        {(item.rce_follow_up_trackable || item.rce_manual_link_pending)
                          ? `Send follow-up${item.rce_first_sent_at ? ` · ${Math.max(0, Math.floor((Date.now() - new Date(item.rce_first_sent_at).getTime()) / 86_400_000))}d` : ""}`
                          : armedKey === `second:${item.id}`
                            ? "Tap again to confirm"
                            : "Confirm second email sent"}
                      </Button>
                    )
                  ) : item.draft ? (
                    <Button variant="secondary" className="col-span-2 w-full" onClick={() => openRceReview(item)}>
                      Review reconnect
                    </Button>
                  ) : item.rce_draft_enabled === false ? (
                    <div className="col-span-2 px-3 py-2 text-center text-sm text-ink-secondary">
                      RCE draft skipped
                    </div>
                  ) : (
                    <Button
                      variant="secondary"
                      className="col-span-2 w-full"
                      loading={preparingRces.has(item.id)}
                      onClick={() => void prepareRce(item)}
                    >
                      Prepare reconnect
                    </Button>
                  )
                ) : item.sourcing_job_id ? (
                  <Link
                    className="col-span-2 flex h-10 items-center justify-center rounded-sm border border-line-strong bg-white text-sm font-medium text-ink hover:bg-surface-3"
                    href={`/sourcing?jobId=${item.sourcing_job_id}`}
                  >
                    Open in Sourcing
                  </Link>
                ) : null}
                <button
                  type="button"
                  onClick={() => void moveRowToNextWeek(item)}
                  disabled={movingRows.has(item.id)}
                  className="py-2 text-sm text-info underline underline-offset-2 disabled:opacity-50"
                >
                  {movingRows.has(item.id) ? "Moving…" : "Move to next week"}
                </button>
                <button
                  type="button"
                  onClick={() => removeRow(item)}
                  className="py-2 text-sm text-danger"
                >
                  Remove from week
                </button>
              </div>
            </div>
          ))}
        </div>

        <div className="hidden rounded-md border border-line bg-white md:block">
          <div className="flex items-center justify-between border-b border-line px-4 py-3">
            <div className="flex min-w-0 items-center gap-4">
              <span className="whitespace-nowrap text-sm text-ink">Week of {weekLabel(weekStart)}</span>
              <div className="flex items-center gap-2">
                <div className="flex overflow-hidden rounded-sm border border-line-strong text-xs" role="group" aria-label="Type for the company you add">
                  {(["E1", "RCE"] as WeeklyOutreachType[]).map((type) => (
                    <button
                      key={type}
                      type="button"
                      onClick={() => setQuickType(type)}
                      aria-pressed={quickRow.outreachType === type}
                      className={`h-8 w-11 ${quickRow.outreachType === type ? "bg-navy text-white" : "bg-white text-ink-secondary hover:bg-surface-3"}`}
                    >
                      {type}
                    </button>
                  ))}
                </div>
                <div className="relative">
                  <input
                    ref={(element) => {
                      if (element) companyInputs.current.set(QUICK_ROW_KEY, element);
                      else companyInputs.current.delete(QUICK_ROW_KEY);
                    }}
                    value={quickRow.accountName}
                    onChange={(event) => handleCompanyChange(quickRow, event.target.value)}
                    onKeyDown={handleQuickKeyDown}
                    onPaste={handleQuickPaste}
                    disabled={quickRow.saving}
                    title="Type a Salesforce company or website, or paste rows from Excel. Press / anywhere on the page to jump here."
                    placeholder="Add a company or website…"
                    className={`h-8 w-80 rounded-sm border bg-white pl-2.5 pr-14 text-sm placeholder:text-ink-muted focus:outline-none focus:ring-2 ${
                      quickRow.error ? "border-danger/50 focus:ring-danger/20" : "border-line-strong focus:border-ink focus:ring-surface-4"
                    }`}
                  />
                  <span className="pointer-events-none absolute right-2 top-1.5 text-xs text-ink-muted">
                    {quickRow.saving ? "Saving…" : quickRow.searching ? "Searching…" : (
                      <kbd className="rounded border border-line px-1.5 font-sans">/</kbd>
                    )}
                  </span>
                  {quickRow.results.length > 0 ? (
                    <div className="absolute left-0 top-9 z-40 max-h-64 w-[26rem] overflow-y-auto rounded-md border border-line bg-white shadow-xl">
                      {quickRow.results.map((account) => (
                        <button
                          key={account.accountId}
                          type="button"
                          onMouseDown={(event) => event.preventDefault()}
                          onClick={() => void addAccountFromRow(quickRow, account)}
                          className="block w-full border-b border-line px-3 py-2 text-left last:border-0 hover:bg-surface-3"
                        >
                          <span className="font-medium text-ink">{account.accountName}</span>
                          {account.website ? <span className="ml-2 text-xs text-ink-secondary">{account.website}</span> : null}
                        </button>
                      ))}
                    </div>
                  ) : quickRow.error ? (
                    <div className="absolute left-0 top-9 z-30 whitespace-nowrap rounded-sm border border-danger/30 bg-danger-soft px-2 py-1 text-xs text-danger">
                      {quickRow.error}
                    </div>
                  ) : null}
                </div>
              </div>
            </div>
            <div className="flex items-center gap-2 text-xs text-ink-secondary">
              <span className={`h-2 w-2 rounded-full ${refreshing ? "bg-warn" : "bg-ok"}`} />
              {loading
                ? "Loading…"
                : pasting
                  ? "Matching pasted companies…"
                  : refreshing
                    ? "Updating…"
                    : "Live · auto-saved"}
            </div>
          </div>

          <div className="overflow-x-auto">
            {/* Column minimums add up to the table minimum, so no column gets squeezed;
                the table scrolls instead, and the pinned row actions never need to. */}
            <table className="w-full min-w-[1728px] border-separate border-spacing-0 text-sm">
              <thead className="sticky top-0 z-10 bg-white text-left text-xs font-normal text-ink-secondary">
                <tr className="group/head">
                  <th className="w-10 min-w-10 border-b border-line px-2 py-2 text-center font-normal">
                    <label className="flex cursor-pointer items-center justify-center">
                      <input
                        type="checkbox"
                        checked={allChecked}
                        onChange={() => setCheckedRows(allChecked ? new Set() : new Set(items.map((item) => item.id)))}
                        className={`h-4 w-4 rounded-sm border-line-strong accent-ink ${anyChecked ? "" : "hidden group-hover/head:block"}`}
                        aria-label={allChecked ? "Clear selection" : "Select every row"}
                      />
                      <span className={anyChecked ? "hidden" : "group-hover/head:hidden"}>#</span>
                    </label>
                  </th>
                  <th className="min-w-[4.5rem] border-b border-line px-2 py-2 font-normal">Type</th>
                  <th className="min-w-60 border-b border-line px-2 py-2 font-normal">Company</th>
                  {/* What needs doing sits next to the company; reference columns follow. */}
                  <th className="min-w-32 border-b border-line px-2 py-2 font-normal">Status</th>
                  <th className="min-w-36 border-b border-line px-2 py-2 font-normal">Draft RCE?</th>
                  <th className="min-w-40 border-b border-line px-2 py-2 font-normal">Industry</th>
                  <th className="min-w-32 border-b border-line px-2 py-2 font-normal">Country</th>
                  <th className="min-w-28 border-b border-line px-2 py-2 font-normal">City</th>
                  <th className="min-w-20 border-b border-line px-2 py-2 font-normal">Tier</th>
                  <th className="min-w-44 border-b border-line px-2 py-2 font-normal">Subgroup / Sequence</th>
                  <th className="min-w-24 border-b border-line px-2 py-2 font-normal">Source</th>
                  <th className="min-w-48 border-b border-line px-2 py-2 font-normal">Trip / Notes</th>
                  {/* Row actions, pinned to the right edge so they never need a scroll. */}
                  <th className="sticky right-0 w-40 min-w-40 border-b border-line bg-white p-0" aria-label="Row actions" />
                </tr>
              </thead>
              <tbody>
                {orderedItems.map((item, index) => (
                  <tr
                    key={item.id}
                    aria-selected={selectedRowId === item.id || checkedRows.has(item.id)}
                    className={`group h-11 ${
                      selectedRowId === item.id || checkedRows.has(item.id) ? "bg-surface-4" : sentRowTone(item)
                    }`}
                  >
                    <td className="border-b border-line p-0 text-center text-xs tabular-nums text-ink-muted">
                      {/* The row number turns into a tick box on hover, like Ramp; once one row is ticked, all boxes stay. */}
                      <label className="flex h-11 w-full cursor-pointer items-center justify-center">
                        <input
                          type="checkbox"
                          checked={checkedRows.has(item.id)}
                          onChange={() => toggleChecked(item.id)}
                          className={`h-4 w-4 rounded-sm border-line-strong accent-ink ${
                            anyChecked ? "" : "hidden group-hover:block [@media(hover:none)]:block"
                          }`}
                          aria-label={`Select ${item.account_name}`}
                        />
                        <span className={anyChecked ? "hidden" : "group-hover:hidden [@media(hover:none)]:hidden"}>{index + 1}</span>
                      </label>
                    </td>
                    <td className="border-b border-line p-0">
                      <select
                        ref={registerGridCell(index, 0)}
                        value={item.outreach_type}
                        onKeyDown={(event) => handleGridNavigation(event, index, 0)}
                        onChange={(event) =>
                          updateRow(item, { outreachType: event.target.value as WeeklyOutreachType })
                        }
                        className="h-11 w-full border-0 bg-transparent px-2 text-ink focus:outline-none focus:ring-1 focus:ring-inset focus:ring-ink"
                      >
                        <option value="E1">E1</option>
                        <option value="RCE">RCE</option>
                      </select>
                    </td>
                    <td className="border-b border-line p-0">
                      <div className="flex h-11 items-center">
                        <input
                          ref={registerGridCell(index, 1)}
                          defaultValue={item.account_name}
                          onKeyDown={(event) => handleGridNavigation(event, index, 1)}
                          onBlur={(event) => {
                            if (event.target.value.trim() !== item.account_name) {
                              void updateRow(item, { accountName: event.target.value });
                            }
                          }}
                          className="h-11 min-w-0 flex-1 border-0 bg-transparent px-2 font-medium text-ink focus:outline-none focus:ring-1 focus:ring-inset focus:ring-ink"
                        />
                      </div>
                    </td>
                    <td className="border-b border-line px-1">
                      <select
                        ref={registerGridCell(index, 2)}
                        value={item.status}
                        onKeyDown={(event) => handleGridNavigation(event, index, 2)}
                        onChange={(event) => {
                          const status = event.target.value as WeeklyOutreachStatus;
                          updateRow(item, {
                            status,
                            rceSecondSent:
                              item.outreach_type === "RCE" && status !== "sent"
                                ? false
                                : undefined,
                          });
                        }}
                        className="h-8 w-full border-0 bg-transparent px-1 text-sm focus:outline-none focus:ring-1 focus:ring-ink"
                      >
                        {STATUSES.map((status) => (
                          <option key={status.value} value={status.value}>
                            {status.label}
                          </option>
                        ))}
                      </select>
                      {item.sourcing_job_id ? (
                        <Link className="px-1 text-xs text-info underline underline-offset-2" href={`/sourcing?jobId=${item.sourcing_job_id}`}>
                          Open sourcing
                        </Link>
                      ) : null}
                    </td>
                    <td className="border-b border-line p-0">
                      {item.outreach_type === "RCE" && item.status === "sent" ? (
                        item.rce_second_sent ? (
                          <span className="flex h-11 items-center px-2 text-ink-secondary">
                            Complete
                          </span>
                        ) : (
                          <button
                            ref={registerGridCell(index, 3)}
                            type="button"
                            onKeyDown={(event) => handleGridNavigation(event, index, 3)}
                            onClick={() =>
                              (item.rce_follow_up_trackable || item.rce_manual_link_pending)
                                ? void openFollowUp(item)
                                : armOrRun(`second:${item.id}`, () => void confirmSecondRceSent(item))
                            }
                            className={`h-11 w-full px-2 text-left underline underline-offset-2 hover:bg-surface-3 ${
                              armedKey === `second:${item.id}` ? "font-medium text-ok" : "text-info"
                            }`}
                            title={
                              (item.rce_follow_up_trackable || item.rce_manual_link_pending)
                                ? "Preview and send the short follow-up into the same Outlook thread"
                                : "Mark the second email as sent"
                            }
                          >
                            {(item.rce_follow_up_trackable || item.rce_manual_link_pending)
                              ? `Follow-up${item.rce_first_sent_at ? ` · ${Math.max(0, Math.floor((Date.now() - new Date(item.rce_first_sent_at).getTime()) / 86_400_000))}d` : ""}`
                              : armedKey === `second:${item.id}`
                                ? "Tap to confirm"
                                : "Confirm 2nd sent"}
                          </button>
                        )
                      ) : item.outreach_type === "RCE" && !item.draft ? (
                        <div className="flex h-11 items-center gap-2 px-2">
                          <input
                            ref={registerGridCell(index, 3)}
                            type="checkbox"
                            checked={item.rce_draft_enabled !== false}
                            disabled={preparingRces.has(item.id)}
                            onKeyDown={(event) => handleGridNavigation(event, index, 3)}
                            onChange={(event) =>
                              void updateRow(item, {
                                rceDraftEnabled: event.target.checked,
                              })
                            }
                            className="h-4 w-4 shrink-0 rounded-sm border-line-strong accent-ink"
                            aria-label={`Draft reconnect for ${item.account_name}`}
                          />
                          {item.rce_draft_enabled === false ? (
                            <span className="text-xs text-ink-secondary">Skipped</span>
                          ) : (
                            <button
                              type="button"
                              onClick={() => void prepareRce(item)}
                              disabled={preparingRces.has(item.id)}
                              className="min-w-0 flex-1 text-left text-info underline underline-offset-2 hover:text-ink-secondary disabled:opacity-50"
                            >
                              {preparingRces.has(item.id) ? "Preparing…" : "Prepare"}
                            </button>
                          )}
                        </div>
                      ) : item.outreach_type === "RCE" && item.draft ? (
                        <button
                          ref={registerGridCell(index, 3)}
                          type="button"
                          onKeyDown={(event) => handleGridNavigation(event, index, 3)}
                          onClick={() => openRceReview(item)}
                          className="h-11 w-full px-2 text-left text-info underline underline-offset-2 hover:bg-surface-3"
                        >
                          Review
                        </button>
                      ) : (
                        <button ref={registerGridCell(index, 3)} type="button" onKeyDown={(event) => handleGridNavigation(event, index, 3)} className="h-11 w-full px-2 text-left text-ink-muted">
                          {item.outreach_type === "E1" ? (item.sourcing_job_id ? "In Sourcing" : "—") : "—"}
                        </button>
                      )}
                    </td>
                    <td className="border-b border-line p-0">
                      <input key={cellKey(item.id, "industry", item.industry)} ref={registerGridCell(index, 4)} defaultValue={item.industry ?? ""} onKeyDown={(event) => handleGridNavigation(event, index, 4)} onFocus={() => freezeCell(item.id, "industry", item.industry)} onBlur={(event) => { releaseCell(item.id, "industry"); void updateRow(item, { industry: event.target.value || null }); }} className="h-11 w-full border-0 bg-transparent px-2 focus:outline-none focus:ring-1 focus:ring-inset focus:ring-ink" />
                    </td>
                    <td className="border-b border-line p-0">
                      <input key={cellKey(item.id, "country", item.country)} ref={registerGridCell(index, 5)} defaultValue={item.country ?? ""} onKeyDown={(event) => handleGridNavigation(event, index, 5)} onFocus={() => freezeCell(item.id, "country", item.country)} onBlur={(event) => { releaseCell(item.id, "country"); void updateRow(item, { country: event.target.value || null }); }} className="h-11 w-full border-0 bg-transparent px-2 focus:outline-none focus:ring-1 focus:ring-inset focus:ring-ink" />
                    </td>
                    <td className="border-b border-line p-0">
                      <input key={cellKey(item.id, "city", item.city)} ref={registerGridCell(index, 6)} defaultValue={item.city ?? ""} onKeyDown={(event) => handleGridNavigation(event, index, 6)} onFocus={() => freezeCell(item.id, "city", item.city)} onBlur={(event) => { releaseCell(item.id, "city"); void updateRow(item, { city: event.target.value || null }); }} className="h-11 w-full border-0 bg-transparent px-2 focus:outline-none focus:ring-1 focus:ring-inset focus:ring-ink" />
                    </td>
                    <td className="border-b border-line p-0">
                      <input key={cellKey(item.id, "tier", item.tier)} ref={registerGridCell(index, 7)} defaultValue={item.tier ?? ""} onKeyDown={(event) => handleGridNavigation(event, index, 7)} onFocus={() => freezeCell(item.id, "tier", item.tier)} onBlur={(event) => { releaseCell(item.id, "tier"); void updateRow(item, { tier: event.target.value || null }); }} className="h-11 w-full border-0 bg-transparent px-2 focus:outline-none focus:ring-1 focus:ring-inset focus:ring-ink" />
                    </td>
                    <td className="border-b border-line p-0">
                      <input key={cellKey(item.id, "group_name", item.group_name)} ref={registerGridCell(index, 8)} defaultValue={item.group_name ?? ""} onKeyDown={(event) => handleGridNavigation(event, index, 8)} onFocus={() => freezeCell(item.id, "group_name", item.group_name)} onBlur={(event) => { releaseCell(item.id, "group_name"); void updateRow(item, { groupName: event.target.value || null }); }} className="h-11 w-full border-0 bg-transparent px-2 focus:outline-none focus:ring-1 focus:ring-inset focus:ring-ink" />
                    </td>
                    <td className="border-b border-line p-0">
                      <input ref={registerGridCell(index, 9)} readOnly value={item.source} onKeyDown={(event) => handleGridNavigation(event, index, 9)} className="h-11 w-full border-0 bg-transparent px-2 capitalize text-ink-secondary focus:outline-none focus:ring-1 focus:ring-inset focus:ring-ink" />
                    </td>
                    <td className="border-b border-line p-0">
                      <input
                        ref={registerGridCell(index, 10)}
                        defaultValue={item.notes ?? ""}
                        onKeyDown={(event) => handleGridNavigation(event, index, 10)}
                        onBlur={(event) =>
                          updateRow(item, { notes: event.target.value || null })
                        }
                        className="h-11 w-full border-0 bg-transparent px-2 focus:bg-white focus:outline-none focus:ring-1 focus:ring-inset focus:ring-ink"
                        placeholder="Trip, angle, reminder…"
                      />
                    </td>
                    <td className="sticky right-0 border-b border-line bg-inherit px-2">
                      {/* Shown on hover (always on touch screens and while the row is moving). */}
                      <div
                        className={`flex items-center justify-end gap-1 ${
                          movingRows.has(item.id)
                            ? ""
                            : "pointer-events-none opacity-0 group-hover:pointer-events-auto group-hover:opacity-100 group-focus-within:pointer-events-auto group-focus-within:opacity-100 [@media(hover:none)]:pointer-events-auto [@media(hover:none)]:opacity-100"
                        }`}
                      >
                        <button
                          type="button"
                          onClick={() => void moveRowToNextWeek(item)}
                          disabled={movingRows.has(item.id)}
                          className="h-8 whitespace-nowrap rounded-sm border border-line-strong bg-white px-2 text-xs text-ink hover:bg-surface-3 disabled:opacity-50"
                          aria-label={`Move ${item.account_name} to next week`}
                        >
                          {movingRows.has(item.id) ? "Moving…" : "Next week →"}
                        </button>
                        <button
                          type="button"
                          onClick={() => void removeRow(item)}
                          disabled={movingRows.has(item.id)}
                          className="h-8 whitespace-nowrap rounded-sm px-2 text-xs text-ink-secondary hover:bg-danger-soft hover:text-danger disabled:opacity-50"
                          aria-label={`Remove ${item.account_name} from this week`}
                        >
                          Remove
                        </button>
                      </div>
                    </td>
                  </tr>
                ))}

                {visibleDraftRows.map((row, draftIndex) => (
                  <tr key={row.key} className="h-11 bg-white hover:bg-surface-3">
                    <td className="border-b border-line px-2 text-center text-xs tabular-nums text-ink-muted">
                      {items.length + draftIndex + 1}
                    </td>
                    <td className="border-b border-line p-0">
                      <select
                        ref={registerGridCell(items.length + draftIndex, 0)}
                        value={row.outreachType}
                        onPaste={(event) =>
                          void handleSheetPaste(
                            event,
                            items.length + draftIndex,
                            0,
                          )
                        }
                        onKeyDown={(event) =>
                          handleGridNavigation(event, items.length + draftIndex, 0)
                        }
                        onChange={(event) => {
                          patchDraftRow(row.key, {
                            outreachType: event.target.value as "" | WeeklyOutreachType,
                            error: null,
                          });
                          window.setTimeout(
                            () => companyInputs.current.get(row.key)?.focus(),
                            0,
                          );
                        }}
                        disabled={row.saving}
                        className="h-11 w-full border-0 bg-transparent px-2 text-ink focus:outline-none focus:ring-1 focus:ring-inset focus:ring-ink"
                      >
                        <option value="">—</option>
                        <option value="E1">E1</option>
                        <option value="RCE">RCE</option>
                      </select>
                    </td>
                    <td className="relative border-b border-line p-0">
                      <input
                        ref={(element) => {
                          const gridKey = `${items.length + draftIndex}:1`;
                          if (element) {
                            companyInputs.current.set(row.key, element);
                            gridCells.current.set(gridKey, element);
                          } else {
                            companyInputs.current.delete(row.key);
                            gridCells.current.delete(gridKey);
                          }
                        }}
                        value={row.accountName}
                        onPaste={(event) =>
                          void handleSheetPaste(
                            event,
                            items.length + draftIndex,
                            1,
                          )
                        }
                        onChange={(event) => handleCompanyChange(row, event.target.value)}
                        onKeyDown={(event) =>
                          handleCompanyKeyDown(event, row, items.length + draftIndex)
                        }
                        disabled={row.saving}
                        className={`h-11 w-full border-0 bg-transparent px-2 focus:bg-white focus:outline-none focus:ring-1 focus:ring-inset ${
                          row.error ? "focus:ring-danger" : "focus:ring-ink"
                        }`}
                        placeholder={draftIndex === 0 ? "Company name or website URL…" : ""}
                      />
                      {row.searching || row.saving ? (
                        <span className="absolute right-2 top-3.5 text-xs text-ink-muted">
                          {row.saving ? "Saving…" : "Searching…"}
                        </span>
                      ) : null}
                      {row.results.length > 0 ? (
                        <div className="absolute left-0 right-0 top-11 z-40 max-h-52 overflow-y-auto rounded-md border border-line bg-white shadow-xl">
                          {row.results.map((account) => (
                            <button
                              key={account.accountId}
                              type="button"
                              onMouseDown={(event) => event.preventDefault()}
                              onClick={() => void addAccountFromRow(row, account)}
                              className="block w-full border-b border-line px-3 py-2 text-left last:border-0 hover:bg-surface-3"
                            >
                              <span className="font-medium text-ink">{account.accountName}</span>
                              {account.website ? (
                                <span className="ml-2 text-xs text-ink-secondary">{account.website}</span>
                              ) : null}
                            </button>
                          ))}
                        </div>
                      ) : null}
                      {row.error ? (
                        <div className="absolute left-0 top-11 z-30 min-w-full whitespace-nowrap rounded-sm border border-danger/30 bg-danger-soft px-2 py-1 text-xs text-danger">
                          {row.error}
                        </div>
                      ) : null}
                    </td>
                    <td className="border-b border-line p-0">
                      <input ref={registerGridCell(items.length + draftIndex, 2)} readOnly value="Queued" onKeyDown={(event) => handleGridNavigation(event, items.length + draftIndex, 2)} className="h-11 w-full border-0 bg-transparent px-2 text-ink-secondary focus:outline-none focus:ring-1 focus:ring-inset focus:ring-ink" />
                    </td>
                    <td className="border-b border-line p-0">
                      <button ref={registerGridCell(items.length + draftIndex, 3)} type="button" onKeyDown={(event) => handleGridNavigation(event, items.length + draftIndex, 3)} className="h-11 w-full focus:outline-none focus:ring-1 focus:ring-inset focus:ring-ink" aria-label="Empty draft cell" />
                    </td>
                    {Array.from({ length: 5 }, (_, emptyIndex) => (
                      <td key={emptyIndex} className="border-b border-line p-0">
                        <input
                          ref={registerGridCell(items.length + draftIndex, emptyIndex + 4)}
                          readOnly
                          onKeyDown={(event) =>
                            handleGridNavigation(
                              event,
                              items.length + draftIndex,
                              emptyIndex + 4,
                            )
                          }
                          className="h-11 w-full border-0 bg-transparent focus:outline-none focus:ring-1 focus:ring-inset focus:ring-ink"
                        />
                      </td>
                    ))}
                    <td className="border-b border-line p-0">
                      <input ref={registerGridCell(items.length + draftIndex, 9)} readOnly value="Manual" onKeyDown={(event) => handleGridNavigation(event, items.length + draftIndex, 9)} className="h-11 w-full border-0 bg-transparent px-2 text-ink-secondary focus:outline-none focus:ring-1 focus:ring-inset focus:ring-ink" />
                    </td>
                    <td className="border-b border-line p-0">
                      <input ref={registerGridCell(items.length + draftIndex, 10)} readOnly onKeyDown={(event) => handleGridNavigation(event, items.length + draftIndex, 10)} className="h-11 w-full border-0 bg-transparent focus:outline-none focus:ring-1 focus:ring-inset focus:ring-ink" />
                    </td>
                    <td className="sticky right-0 border-b border-line bg-inherit" />
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>

        {anyChecked ? (
          // Bulk bar: appears only while rows are ticked, like Ramp's.
          <div
            role="toolbar"
            aria-label="Selected rows"
            className="fixed bottom-6 left-1/2 z-40 hidden -translate-x-1/2 items-center gap-1 rounded-md bg-ink py-1.5 pl-4 pr-1.5 text-sm text-white md:flex"
          >
            <span className="mr-2 whitespace-nowrap tabular-nums">{bulkBusy ?? `${checkedItems.length} selected`}</span>
            <button
              type="button"
              onClick={() => void moveCheckedToNextWeek()}
              disabled={bulkBusy !== null}
              className="h-8 whitespace-nowrap rounded-sm bg-white px-3 text-ink hover:bg-surface-3 disabled:opacity-50"
            >
              Move to next week
            </button>
            <button
              type="button"
              onClick={() => void removeChecked()}
              disabled={bulkBusy !== null}
              className="h-8 whitespace-nowrap rounded-sm px-3 text-white/80 hover:bg-white/10 hover:text-white disabled:opacity-50"
            >
              Remove
            </button>
            <button
              type="button"
              onClick={() => setCheckedRows(new Set())}
              disabled={bulkBusy !== null}
              className="h-8 w-8 rounded-sm text-white/70 hover:bg-white/10 hover:text-white disabled:opacity-50"
              aria-label="Clear selection"
            >
              ×
            </button>
          </div>
        ) : null}

        <p className="text-xs text-ink-secondary">
          Add companies from the box at the top (press / to jump there), or paste Excel Type + Company columns into the empty rows. Entries from Open Tasks and Re-Contact are added to the bottom automatically. The sheet keeps five empty rows after the weekly target and continues expanding beyond 30. On desktop, Shift + Space selects a saved row and Ctrl + - removes it.
        </p>

        {followUpItem ? (
          <div
            className="fixed inset-0 z-50 flex items-end bg-black/40 sm:items-center sm:justify-center sm:p-6"
            role="presentation"
            onMouseDown={(event) => {
              if (event.target === event.currentTarget) closeFollowUp();
            }}
          >
            <div
              className="flex h-[100dvh] w-full flex-col border border-line bg-white sm:h-auto sm:max-h-[95vh] sm:max-w-2xl sm:rounded-lg"
              style={sheetStyle}
              role="dialog"
              aria-modal="true"
              aria-labelledby="rce-followup-title"
            >
              <div className="flex items-start justify-between border-b border-line px-4 py-3 sm:px-6 sm:py-4">
                <div className="min-w-0">
                  <h2 id="rce-followup-title" className="truncate text-lg font-normal text-ink">
                    Follow-up · {followUpItem.account_name}
                    {followUpsLeft > 0 ? <span className="ml-2 text-sm text-ink-muted">{followUpsLeft} more after this</span> : null}
                  </h2>
                  <p className="mt-1 text-sm text-ink-secondary">
                    {followUpNotTracked
                      ? "The first email was not sent from this tool, so its Outlook thread is unknown."
                      : followUpPreview
                        ? `First email sent ${followUpPreview.daysSinceFirst} day${followUpPreview.daysSinceFirst === 1 ? "" : "s"} ago${
                            followUpPreview.recipients.length > 0
                              ? ` to ${followUpPreview.recipients.map((r) => r.name ?? r.email).join(", ")}`
                              : ""
                          }.`
                        : "Checking the Outlook thread…"}
                  </p>
                </div>
                <button
                  type="button"
                  onClick={closeFollowUp}
                  className="ml-4 rounded-sm px-2 py-1 text-sm text-ink-secondary hover:bg-surface-3"
                >
                  Close
                </button>
              </div>

              <div className="flex min-h-0 flex-1 flex-col overflow-y-auto px-4 py-4 sm:px-6">
                {followUpError ? <Alert variant="danger">{followUpError}</Alert> : null}

                {followUpNotTracked ? (
                  <p className="text-sm text-ink">
                    Send the follow-up from Outlook yourself, then mark the row complete below.
                  </p>
                ) : followUpLoading ? (
                  <p className="text-sm text-ink-secondary">Reading the thread…</p>
                ) : followUpPreview ? (
                  <>
                    {followUpPreview.linkNote ? <p className="mb-3 text-xs text-ink-secondary">{followUpPreview.linkNote}</p> : null}
                    {followUpPreview.replyDetected ? (
                      <div className="mb-4 rounded-md border border-danger p-4 text-sm text-ink">
                        <p className="text-danger">
                          {followUpPreview.replyDetected.from} already replied on{" "}
                          {format(new Date(followUpPreview.replyDetected.at), "MMM d")}.
                        </p>
                        {followUpPreview.replyDetected.preview ? (
                          <p className="mt-1 text-ink-secondary">“{followUpPreview.replyDetected.preview}”</p>
                        ) : null}
                        <label className="mt-3 flex items-center gap-2 text-xs text-ink-secondary">
                          <input
                            type="checkbox"
                            checked={followUpIgnoreReply}
                            onChange={(event) => setFollowUpIgnoreReply(event.target.checked)}
                          />
                          I have read it and still want to send this follow-up
                        </label>
                      </div>
                    ) : followUpPreview.threadChecked ? (
                      <p className="mb-3 text-xs text-ok">
                        No reply in the thread since your first email.
                      </p>
                    ) : (
                      <p className="mb-3 text-xs text-warn">
                        Could not read the thread to check for a reply
                        {followUpPreview.threadError ? ` (${followUpPreview.threadError})` : ""}. Check your inbox before sending.
                      </p>
                    )}
                    {!followUpPreview.threadFound ? (
                      <Alert variant="danger">
                        The original thread could not be found in Outlook, so nothing can be sent from here.
                      </Alert>
                    ) : null}
                    {followUpPreview.firstNamePlaceholder ? (
                      <p className="mb-2 text-xs text-warn">
                        The first name could not be determined. Replace [First name] before sending.
                      </p>
                    ) : null}
                    <textarea
                      value={followUpBody}
                      onChange={(event) => setFollowUpBody(event.target.value)}
                      className="min-h-40 w-full flex-1 resize-none rounded-sm border border-line-strong p-4 text-base leading-6 text-ink focus:border-ink focus:outline-none focus:ring-2 focus:ring-surface-4 sm:min-h-44 sm:flex-none sm:resize-y sm:text-[15px]"
                    />
                    <p className="mt-2 hidden text-xs text-ink-secondary sm:block">
                      Sends this exact text as a reply in the same Outlook thread, to the same people. Outlook adds your signature.
                    </p>
                  </>
                ) : null}
              </div>

              <div className="relative flex items-center justify-between gap-2 border-t border-line p-3 sm:p-4 sm:px-6">
                {/* Phone: "..." menu + one primary button. Laptop: everything inline. */}
                <div className="flex items-center gap-2 sm:hidden">
                  <button
                    type="button"
                    aria-label="More actions"
                    onClick={() => setFollowUpMenuOpen((open) => !open)}
                    className="flex h-11 w-11 items-center justify-center rounded-sm border border-line-strong bg-white text-xl text-ink"
                  >
                    ⋯
                  </button>
                  {keyboardOpen ? (
                    <Button variant="secondary" onClick={blurActive}>
                      Done
                    </Button>
                  ) : null}
                </div>
                {followUpMenuOpen ? (
                  <div className="absolute bottom-full left-3 z-10 mb-2 w-56 overflow-hidden rounded-md border border-line bg-white shadow-xl sm:hidden">
                    <button
                      type="button"
                      className="block w-full px-4 py-3 text-left text-sm text-ink hover:bg-surface-2"
                      onClick={() => {
                        const item = followUpItem;
                        closeFollowUp();
                        void confirmSecondRceSent(item);
                      }}
                    >
                      Mark sent manually
                    </button>
                    <button
                      type="button"
                      className="block w-full px-4 py-3 text-left text-sm text-ink hover:bg-surface-2"
                      onClick={closeFollowUp}
                    >
                      Cancel
                    </button>
                  </div>
                ) : null}
                <div className="hidden sm:block">
                  <Button variant="ghost" disabled={followUpSending} onClick={closeFollowUp}>
                    Cancel
                  </Button>
                </div>
                <div className="flex flex-1 justify-end gap-2 sm:flex-none">
                  <Button
                    variant="secondary"
                    className="hidden sm:inline-flex"
                    disabled={followUpSending}
                    onClick={() => {
                      const item = followUpItem;
                      const next = nextFollowUpAfter(item.id);
                      closeFollowUp();
                      void confirmSecondRceSent(item);
                      if (next) void openFollowUp(next);
                    }}
                  >
                    Mark sent manually
                  </Button>
                  {!followUpNotTracked ? (
                    <Button
                      className="flex-1 sm:flex-none"
                      loading={followUpSending}
                      disabled={
                        followUpLoading ||
                        !followUpPreview ||
                        !followUpPreview.threadFound ||
                        !followUpBody.trim() ||
                        /\[First name\]/i.test(followUpBody) ||
                        (Boolean(followUpPreview.replyDetected) && !followUpIgnoreReply)
                      }
                      onClick={() => armOrRun(`fu-send:${followUpItem.id}`, () => void sendFollowUp())}
                    >
                      {armedKey === `fu-send:${followUpItem.id}` ? "Tap again to send" : followUpsLeft > 0 ? "Send and next" : "Send follow-up"}
                    </Button>
                  ) : (
                    <Button
                      className="flex-1 sm:hidden"
                      onClick={() => {
                        const item = followUpItem;
                        closeFollowUp();
                        void confirmSecondRceSent(item);
                      }}
                    >
                      Mark sent manually
                    </Button>
                  )}
                </div>
              </div>
            </div>
          </div>
        ) : null}

        {reviewingRce ? (
          <div
            className="fixed inset-0 z-50 flex items-end bg-black/40 sm:items-center sm:justify-center sm:p-6"
            role="presentation"
            onMouseDown={(event) => {
              // Only a press that lands on the dim area itself closes the box, so
              // selecting text in the draft and releasing outside does not dismiss it.
              if (event.target === event.currentTarget) void closeRceReview();
            }}
          >
            <div
              className="flex h-[100dvh] w-full flex-col border border-line bg-white sm:h-auto sm:max-h-[95vh] sm:max-w-3xl sm:rounded-lg"
              style={sheetStyle}
              role="dialog"
              aria-modal="true"
              aria-labelledby="rce-review-title"
            >
              {/* Header: one line on phones (company · position · next), full detail on laptops. */}
              <div className="flex items-start justify-between gap-2 border-b border-line px-4 py-3 sm:px-6 sm:py-4">
                <div className="min-w-0 flex-1">
                  <span className="hidden text-[11px] font-medium uppercase tracking-[0.04em] text-ink-secondary sm:block">RCE review</span>
                  <div className="flex items-center gap-2">
                    <h2 id="rce-review-title" className="truncate text-lg font-normal text-ink sm:mt-1 sm:text-xl">
                      {reviewingRce.account_name}
                    </h2>
                    {reviewPosition ? (
                      <span className="shrink-0 rounded-sm bg-surface-4 px-2 py-0.5 text-[11px] font-medium tabular-nums text-ink-secondary">
                        {reviewPosition.current} of {reviewPosition.total}
                      </span>
                    ) : null}
                  </div>
                  <p className="mt-1 hidden truncate text-sm text-ink-secondary sm:block">
                    {reviewingRce.takeover
                      ? `New email: ${reviewingRce.outlook_reply_subject || "(subject pending)"}`
                      : reviewingRce.outlook_reply_subject || "No Outlook chain attached"}
                  </p>
                  {reviewingRce.takeover ? (
                    <TakeoverRecipient
                      item={reviewingRce}
                      contacts={takeoverContacts}
                      saving={recipientSaving}
                      newOpen={newContactOpen}
                      setNewOpen={setNewContactOpen}
                      draft={newContact}
                      setDraft={setNewContact}
                      onPick={(contactId) => void changeTakeoverRecipient({ contactId })}
                      onCreate={() => void changeTakeoverRecipient({ newContact })}
                    />
                  ) : reviewingRce.outlook_draft_ready && reviewingRce.outlook_reply_to && reviewingRce.outlook_reply_to.length > 0 ? (
                    <p className="mt-0.5 truncate text-xs text-ink">
                      <span className="text-ink-secondary">To:</span>{" "}
                      {reviewingRce.outlook_reply_to.map((r) => (r.name ? `${r.name} <${r.email}>` : r.email)).join(", ")}
                    </p>
                  ) : reviewingRce.outlook_draft_ready && !reviewingRce.takeover ? (
                    <p className="mt-0.5 text-xs text-warn">
                      Recipient unknown (prepared before the To check existed). Check the To line in Outlook before sending, or dismiss and prepare again.
                    </p>
                  ) : null}
                  <p
                    className={`mt-1 hidden text-xs leading-5 sm:block ${
                      reviewingRce.outlook_reply_confidence === "domain" || reviewingRce.takeover
                        ? "text-ok"
                        : "text-warn"
                    }`}
                  >
                    {replyMatchNote(reviewingRce)}
                  </p>
                  {/* Phone: status chip + a toggle for the long explanation. */}
                  <div className="mt-1 flex items-center gap-2 sm:hidden">
                    <span
                      className={`truncate rounded-sm px-2 py-0.5 text-[11px] font-medium ${
                        reviewingRce.outlook_draft_ready
                          ? "bg-ok-soft text-ok"
                          : "bg-warn-soft text-warn"
                      }`}
                    >
                      {reviewingRce.takeover
                        ? `Takeover · new email to ${reviewingRce.takeover.contactName ?? "contact"}`
                        : reviewingRce.outlook_draft_ready
                          ? "Reply in Outlook chain"
                          : "Copy and paste"}
                    </span>
                    <button
                      type="button"
                      onClick={() => setReviewContextOpen((open) => !open)}
                      className="shrink-0 text-[11px] text-info underline underline-offset-2"
                    >
                      {reviewContextOpen ? "Hide context" : "Why this draft"}
                    </button>
                  </div>
                </div>
                <div className="flex shrink-0 items-center gap-1">
                  {nextPendingRceReview ? (
                    <button
                      type="button"
                      onClick={() => void goToNextRceReview(nextPendingRceReview)}
                      className="flex h-10 w-10 items-center justify-center rounded-sm bg-surface-4 text-lg text-ink-secondary hover:text-ink sm:hidden"
                      aria-label="Skip to next draft"
                      title="Skip to the next draft without marking this one"
                    >
                      ›
                    </button>
                  ) : null}
                  <button
                    type="button"
                    onClick={() => void closeRceReview()}
                    className="flex h-10 w-10 shrink-0 items-center justify-center rounded-sm bg-surface-4 text-xl text-ink-secondary hover:text-ink"
                    aria-label="Close reconnect review"
                  >
                    ×
                  </button>
                </div>
              </div>

              <div className="flex min-h-0 flex-1 flex-col overflow-y-auto px-4 py-3 sm:px-6 sm:py-4">
                {/* Context: always on laptops, behind the toggle on phones. */}
                <div className={reviewContextOpen ? "block" : "hidden sm:block"}>
                  <p
                    className={`mb-2 text-xs leading-5 sm:hidden ${
                      reviewingRce.outlook_reply_confidence === "domain" || reviewingRce.takeover
                        ? "text-ok"
                        : "text-warn"
                    }`}
                  >
                    {replyMatchNote(reviewingRce)}
                  </p>
                  <section className="rounded-md border border-line bg-white p-4">
                    <div className="flex items-center justify-between gap-3">
                      <h3 className="text-sm font-medium text-ink">Where the conversation left off</h3>
                      <span className="shrink-0 text-[11px] text-ink-secondary">Under 30 seconds</span>
                    </div>
                    <p className="mt-2 text-sm leading-6 text-ink">
                      {reviewingRce.context_summary || "No relationship summary was available."}
                    </p>
                  </section>
                </div>

                <section className="flex min-h-0 flex-1 flex-col sm:mt-4 sm:block">
                  <div className="mb-2 hidden items-center justify-between gap-3 sm:flex">
                    <label htmlFor="rce-review-draft" className="text-sm text-ink">
                      Reconnect email
                    </label>
                    <span className={`text-xs ${reviewingRce.outlook_draft_ready ? "text-ok" : "text-warn"}`}>
                      {reviewingRce.outlook_draft_ready
                        ? reviewingRce.takeover
                          ? "Connected to a new Outlook draft"
                          : "Connected to an Outlook reply draft"
                        : "Ready to copy and paste"}
                    </span>
                  </div>
                  <textarea
                    id="rce-review-draft"
                    aria-label="Reconnect email"
                    value={reviewDraft}
                    onChange={(event) => handleReviewDraftChange(event.target.value)}
                    className="min-h-48 w-full flex-1 resize-none rounded-sm border border-line-strong p-4 text-base leading-7 text-ink focus:border-ink focus:outline-none focus:ring-2 focus:ring-surface-4 sm:min-h-64 sm:flex-none sm:resize-y sm:text-[15px] sm:leading-6"
                  />
                  <p className="mt-2 flex min-h-5 items-center gap-2 text-xs" aria-live="polite">
                    {autoSave.state === "saving" ? (
                      <span className="text-ink-secondary">Saving…</span>
                    ) : autoSave.state === "saved" ? (
                      <span className="text-ok">
                        {reviewingRce.outlook_draft_ready ? "Saved to Outlook" : "Saved"}
                      </span>
                    ) : autoSave.state === "error" ? (
                      <>
                        <span className="min-w-0 truncate text-danger" title={autoSave.message}>
                          Not saved: {autoSave.message}
                        </span>
                        <button
                          type="button"
                          className="shrink-0 text-info underline underline-offset-2"
                          onClick={() => void saveDraftNow()}
                        >
                          Retry
                        </button>
                      </>
                    ) : null}
                  </p>
                  <p className="mt-1 hidden text-xs text-ink-secondary sm:block">
                    {reviewingRce.outlook_draft_ready
                      ? reviewingRce.takeover
                        ? `Edits save to Outlook automatically. Approve and Send sends this exact text as a new email to ${reviewingRce.takeover.contactEmail ?? "the contact"}.`
                        : "Edits save to Outlook automatically. Approve and Send sends this exact text as a reply in the existing chain."
                      : reviewingRce.takeover
                        ? "Edit if needed, copy and paste it into a new email to the contact, then use Mark sent & next to mark this row sent and open the next draft."
                        : "Edit if needed, copy and paste it into the correct Outlook chain, then use Mark sent & next to mark this row sent and open the next draft. Nothing can send from this tool until Outlook approval is available."}
                  </p>
                </section>
              </div>

              {/* Phone action bar: "..." menu, Done (keyboard), one primary button. */}
              {sheetError ? (
                <p
                  role="alert"
                  title={sheetError}
                  className="truncate border-t border-line bg-danger-soft px-3 py-2 text-xs text-danger sm:hidden"
                >
                  {sheetError}
                </p>
              ) : null}
              <div className="relative flex items-center gap-2 border-t border-line p-3 sm:hidden">
                <button
                  type="button"
                  aria-label="More actions"
                  onClick={() => setReviewMenuOpen((open) => !open)}
                  className="flex h-11 w-11 shrink-0 items-center justify-center rounded-sm border border-line-strong bg-white text-xl text-ink"
                >
                  ⋯
                </button>
                {keyboardOpen ? (
                  <Button variant="secondary" onClick={blurActive}>
                    Done
                  </Button>
                ) : null}
                {reviewMenuOpen ? (
                  <div className="absolute bottom-full left-3 z-10 mb-2 w-60 overflow-hidden rounded-md border border-line bg-white shadow-xl">
                    <button
                      type="button"
                      className="block w-full px-4 py-3 text-left text-sm text-ink hover:bg-surface-2 disabled:opacity-50"
                      disabled={!reviewDraft.trim()}
                      onClick={() => {
                        setReviewMenuOpen(false);
                        void copyReviewDraft();
                      }}
                    >
                      Copy draft
                    </button>
                    {reviewingRce.outlook_draft_ready ? (
                      <button
                        type="button"
                        className="block w-full px-4 py-3 text-left text-sm text-ink hover:bg-surface-2 disabled:opacity-50"
                        disabled={!reviewDraft.trim() || reviewSaving}
                        onClick={() => {
                          setReviewMenuOpen(false);
                          void markRceSentAndOpenNext();
                        }}
                      >
                        {nextPendingRceReview ? "Mark sent & next" : "Mark sent"}
                      </button>
                    ) : null}
                    <button
                      type="button"
                      className="block w-full px-4 py-3 text-left text-sm text-danger hover:bg-surface-2"
                      disabled={reviewSaving}
                      onClick={() => {
                        setReviewMenuOpen(false);
                        void reviewRce("dismiss");
                      }}
                    >
                      Dismiss draft
                    </button>
                  </div>
                ) : null}
                {reviewingRce.outlook_draft_ready ? (
                  confirmingSend ? (
                    <>
                      <Button variant="secondary" disabled={reviewSaving} onClick={clearConfirmSend}>
                        Cancel
                      </Button>
                      <Button
                        className="flex-1"
                        loading={reviewSaving}
                        disabled={!reviewDraft.trim()}
                        onClick={() => void reviewRce("send")}
                      >
                        Confirm send
                      </Button>
                    </>
                  ) : (
                    <Button
                      className="flex-1"
                      loading={reviewSaving}
                      disabled={!reviewDraft.trim()}
                      onClick={startConfirmSend}
                    >
                      Approve &amp; send
                    </Button>
                  )
                ) : (
                  <Button
                    className="flex-1"
                    loading={reviewSaving}
                    disabled={!reviewDraft.trim()}
                    onClick={() => void markRceSentAndOpenNext()}
                  >
                    {nextPendingRceReview ? "Mark sent & next" : "Mark sent"}
                  </Button>
                )}
              </div>

              {/* Laptop action bar: one row. Approve & Send is the primary action;
                  without an Outlook draft there is nothing to send, so Mark sent is. */}
              <div className="hidden border-t border-line p-4 sm:block sm:px-6">
                {sheetError ? (
                  <p
                    role="alert"
                    title={sheetError}
                    className="mb-2 truncate text-right text-xs text-danger"
                  >
                    {sheetError}
                  </p>
                ) : null}
                <div className="flex items-center justify-between gap-2">
                  <Button
                    variant="ghost"
                    className="shrink-0 text-danger"
                    disabled={reviewSaving}
                    onClick={() => void reviewRce("dismiss")}
                  >
                    Dismiss draft
                  </Button>
                  <div className="flex shrink-0 gap-2">
                    <Button
                      variant="secondary"
                      disabled={!reviewDraft.trim()}
                      onClick={() => void copyReviewDraft()}
                    >
                      Copy draft
                    </Button>
                    <Button
                      variant={reviewingRce.outlook_draft_ready ? "secondary" : "primary"}
                      loading={reviewSaving && !confirmingSend}
                      disabled={!reviewDraft.trim() || reviewSaving}
                      title={
                        nextPendingRceReview
                          ? `For an email you sent yourself: mark it sent, then open ${nextPendingRceReview.account_name}`
                          : "For an email you sent yourself: mark it sent. This is the last reconnect draft to review."
                      }
                      onClick={() => void markRceSentAndOpenNext()}
                    >
                      {nextPendingRceReview ? "Mark sent & next" : "Mark sent"}
                    </Button>
                    {reviewingRce.outlook_draft_ready && confirmingSend ? (
                      <>
                        <Button variant="ghost" disabled={reviewSaving} onClick={clearConfirmSend}>
                          Cancel
                        </Button>
                        <Button
                          loading={reviewSaving}
                          disabled={!reviewDraft.trim()}
                          onClick={() => void reviewRce("send")}
                        >
                          Confirm send
                        </Button>
                      </>
                    ) : (
                      <Button
                        variant={reviewingRce.outlook_draft_ready ? "primary" : "secondary"}
                        disabled={!reviewingRce.outlook_draft_ready || !reviewDraft.trim() || reviewSaving}
                        title={
                          reviewingRce.outlook_draft_ready
                            ? undefined
                            : "No Outlook draft is attached to this row, so it can't send from here."
                        }
                        onClick={startConfirmSend}
                      >
                        Approve &amp; send
                      </Button>
                    )}
                  </div>
                </div>
              </div>
            </div>
          </div>
        ) : null}
      </PageContent>
    </>
  );
}

/** Does the email look like it belongs to this person? Flags Branko <dejan@...>. */
function emailMatchesName(name: string | null, email: string | null): boolean {
  if (!name || !email) return true;
  const local = email.split("@")[0].toLowerCase().replace(/[^a-z]/g, "");
  const parts = name.toLowerCase().normalize("NFD").replace(/[^a-z ]/g, "").split(/\s+/).filter((p) => p.length >= 2);
  if (parts.length === 0 || /^(info|sales|contact|hello|admin|office)/.test(local)) return true;
  return parts.some((p) => local.includes(p) || local.startsWith(p[0] + (parts[parts.length - 1] ?? "")));
}

function TakeoverRecipient(props: {
  item: WeeklyOutreachItem;
  contacts: Array<{ id: string; name: string; firstName: string | null; email: string | null; title: string | null }> | null;
  saving: boolean;
  newOpen: boolean;
  setNewOpen: (open: boolean) => void;
  draft: { firstName: string; lastName: string; email: string; title: string };
  setDraft: (draft: { firstName: string; lastName: string; email: string; title: string }) => void;
  onPick: (contactId: string) => void;
  onCreate: () => void;
}) {
  const current = props.item.outlook_reply_to?.[0] ?? null;
  const currentEmail = current?.email?.toLowerCase() ?? props.item.takeover?.contactEmail ?? null;
  const currentName = current?.name ?? props.item.takeover?.contactName ?? null;
  const selected = props.item.takeover?.contactId
    ? props.item.takeover.contactId
    : props.item.takeover?.newContact
      ? "__new_saved"
      : props.contacts?.find((c) => c.email && c.email === currentEmail)?.id ?? "";
  const mismatch = !emailMatchesName(currentName, currentEmail);
  const field = "h-8 rounded-sm border border-line-strong px-2 text-xs text-ink focus:border-ink focus:outline-none";
  return (
    <div className="mt-1 text-xs">
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-ink-secondary">To:</span>
        <select
          className={`${field} max-w-full`}
          disabled={props.saving || props.contacts === null}
          value={selected}
          onChange={(event) => {
            const value = event.target.value;
            if (value === "__new") props.setNewOpen(true);
            else if (value && value !== "__new_saved") props.onPick(value);
          }}
        >
          {props.contacts === null ? <option value="">{currentName ? `${currentName} <${currentEmail}>` : "Loading contacts…"}</option> : null}
          {selected === "" && props.contacts !== null ? (
            <option value="">{currentName ? `${currentName} <${currentEmail ?? "no email"}>` : "Pick a contact"}</option>
          ) : null}
          {props.item.takeover?.newContact ? (
            <option value="__new_saved">
              {currentName} &lt;{currentEmail}&gt; (new, created on send)
            </option>
          ) : null}
          {(props.contacts ?? []).map((c) => (
            <option key={c.id} value={c.id} disabled={!c.email}>
              {c.name}
              {c.title ? `, ${c.title}` : ""} {c.email ? `<${c.email}>` : "(no email)"}
            </option>
          ))}
          <option value="__new">+ New contact…</option>
        </select>
        {props.saving ? <span className="text-ink-secondary">Updating…</span> : null}
      </div>
      {mismatch ? (
        <p className="mt-1 text-warn">The email doesn&apos;t look like {currentName}&apos;s. Check it, or pick another contact.</p>
      ) : null}
      {props.newOpen ? (
        <div className="mt-2 flex flex-wrap items-center gap-2">
          <input className={`${field} w-28`} placeholder="First name" value={props.draft.firstName} onChange={(e) => props.setDraft({ ...props.draft, firstName: e.target.value })} />
          <input className={`${field} w-28`} placeholder="Last name" value={props.draft.lastName} onChange={(e) => props.setDraft({ ...props.draft, lastName: e.target.value })} />
          <input className={`${field} w-48`} placeholder="Email" value={props.draft.email} onChange={(e) => props.setDraft({ ...props.draft, email: e.target.value })} />
          <input className={`${field} w-32`} placeholder="Title (optional)" value={props.draft.title} onChange={(e) => props.setDraft({ ...props.draft, title: e.target.value })} />
          <button
            type="button"
            className="h-8 rounded-sm bg-ink px-3 text-xs text-white disabled:opacity-50"
            disabled={props.saving || !props.draft.firstName.trim() || !props.draft.lastName.trim() || !/^\S+@\S+\.\S+$/.test(props.draft.email)}
            onClick={props.onCreate}
          >
            Use this contact
          </button>
          <button type="button" className="h-8 px-2 text-xs text-ink-secondary" onClick={() => props.setNewOpen(false)}>
            Cancel
          </button>
          <span className="w-full text-ink-secondary">Added to Salesforce when the email is sent.</span>
        </div>
      ) : null}
    </div>
  );
}
