import { recordDraft, recordFinal } from "@/lib/draft-learning";
import { NextResponse } from "next/server";
import { sfQuery } from "@/lib/sf-query";
import { isAdmin } from "@/lib/auth";
import { getSupabaseAdmin } from "@/lib/supabase";
import {
  createOutlookFollowUpDraft,
  fetchEmailThread,
  getMailboxIdentities,
  isSelfAddress,
  sendOutlookDraft,
} from "@/lib/microsoft";
import {
  buildRceFollowUp,
  daysBetween,
  firstNameFrom,
  firstNameFromGreeting,
} from "@/lib/rce-followup";
import {
  readWeeklyOutreachSourceMetadata,
  withWeeklyOutreachClientMetadata,
  writeWeeklyOutreachSourceMetadata,
  type WeeklyOutreachItem,
} from "@/lib/weekly-outreach";
import { findManualSend, linkToManualSend, MANUAL_SEND_WINDOW_DAYS, recheckManualLink, saveThreadOverride } from "@/lib/rce-manual-send";

/**
 * The short second email after a reconnect.
 *
 *  preview: look at the Outlook thread the first email went into, report
 *           whether anyone on the other side has replied since, and return
 *           the follow-up text (one of Seb's own templates, first name filled).
 *  send:    create a reply draft in that thread addressed to the original
 *           recipients, with the (possibly edited) text, and send it.
 *
 * Nothing is sent without an explicit "send" action from the review box.
 */

type FollowUpAction = "preview" | "send";

/** First name of the Salesforce contact with this email, read-only. */
async function salesforceFirstName(email: string | null | undefined): Promise<string | null> {
  const clean = (email ?? "").trim().toLowerCase();
  if (!/^[^\s@'\\]+@[^\s@'\\]+\.[a-z]{2,}$/.test(clean)) return null;
  const rows = await sfQuery<{ FirstName: string | null }>(`SELECT FirstName FROM Contact WHERE Email = '${clean}' AND FirstName != null LIMIT 1`);
  return firstNameFrom(rows[0]?.FirstName ?? null);
}

export async function POST(request: Request) {
  if (!(await isAdmin())) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  const body = (await request.json()) as {
    id?: string;
    action?: FollowUpAction;
    body?: string;
    /** send only: go ahead even though a reply was detected in preview. */
    ignoreReply?: boolean;
  };
  if (!body.id || !body.action) {
    return NextResponse.json({ error: "Missing row or action" }, { status: 400 });
  }

  const supabase = getSupabaseAdmin();
  const { data, error } = await supabase
    .from("weekly_outreach")
    .select("*")
    .eq("id", body.id)
    .single();
  if (error || !data) {
    return NextResponse.json({ error: "Weekly Outreach row not found" }, { status: 404 });
  }
  const item = data as WeeklyOutreachItem;
  if (item.outreach_type !== "RCE") {
    return NextResponse.json({ error: "Only RCE rows have a follow-up" }, { status: 400 });
  }
  const metadata = readWeeklyOutreachSourceMetadata(item.source_reference);
  if (metadata.rceSecondSent) {
    return NextResponse.json({ error: "The follow-up was already sent" }, { status: 409 });
  }
  // Sent by hand and not linked yet: look in Sent Items again (read only).
  let linkNote: string | null = null;
  if (metadata.manualSentAt && !metadata.conversationId) {
    const lookup = await findManualSend(item, metadata).catch(() => null);
    if (lookup?.found) {
      const linked = linkToManualSend(metadata, lookup.found, lookup.identities);
      Object.assign(metadata, linked.metadata);
      linkNote = linked.note;
      await saveThreadOverride(item.sf_account_id, lookup.found);
      await supabase.from("weekly_outreach").update({ source_reference: writeWeeklyOutreachSourceMetadata(metadata) }).eq("id", item.id);
    }
  }
  // Linked before scheduling bots were excluded: make sure the chain is really
  // this company's. FTM was linked to UAB-Online's and ESdat to PhaseZero's,
  // because Blockit was CC'd on both (Dec 2026).
  if (metadata.manualSentAt && metadata.conversationId && !metadata.manualLinkVerified) {
    const check = await recheckManualLink(item, metadata).catch(() => ({ status: "ok" as const }));
    if (check.status === "relinked") {
      const linked = linkToManualSend(metadata, check.found, check.identities);
      Object.assign(metadata, linked.metadata);
      linkNote = `Fixed a wrong link (it pointed at ${check.wrongWho}). ${linked.note}`;
      await saveThreadOverride(item.sf_account_id, check.found);
      await supabase.from("weekly_outreach").update({ source_reference: writeWeeklyOutreachSourceMetadata(metadata) }).eq("id", item.id);
    } else if (check.status === "wrong") {
      return NextResponse.json(
        {
          error: `This row was linked to the wrong email (to ${check.wrongWho}), and your email to ${item.account_name} couldn't be found in Sent Items. Send the follow-up from Outlook and mark it manually.`,
          code: "NOT_TRACKED",
          wrongThread: true,
        },
        { status: 409 },
      );
    } else {
      metadata.manualLinkVerified = true;
      await supabase.from("weekly_outreach").update({ source_reference: writeWeeklyOutreachSourceMetadata(metadata) }).eq("id", item.id);
    }
  }
  if (!metadata.rceFirstSentAt || !metadata.conversationId) {
    if (metadata.manualSentAt) {
      return NextResponse.json(
        {
          error: `No email from you to ${item.account_name} in Sent Items in the ${MANUAL_SEND_WINDOW_DAYS} days before you marked it sent, so the chain is unknown. Send the follow-up from Outlook and mark it manually.`,
          code: "NOT_TRACKED",
        },
        { status: 409 },
      );
    }
    return NextResponse.json(
      {
        error:
          "The first email was not sent from the tool, so its Outlook thread is unknown. Send the follow-up from Outlook and mark it manually.",
        code: "NOT_TRACKED",
      },
      { status: 409 },
    );
  }

  try {
    let threadError: string | null = null;
    const [thread, mailbox] = await Promise.all([
      fetchEmailThread(metadata.conversationId).catch((lookupError: unknown) => {
        const message = lookupError instanceof Error ? lookupError.message : String(lookupError);
        if (message === "OUTLOOK_RECONNECT_REQUIRED" || message === "MS_NOT_CONNECTED") throw lookupError;
        threadError = message;
        return [] as Awaited<ReturnType<typeof fetchEmailThread>>;
      }),
      getMailboxIdentities().catch(() => new Set<string>()),
    ]);
    const me = mailbox;
    const sentAt = new Date(metadata.rceFirstSentAt).getTime();
    const recipientEmails = new Set(metadata.recipients.map((r) => r.email));

    // Anything from someone other than us after the first email counts as a reply.
    const replies = thread.filter(
      (m) =>
        m.from.email &&
        !isSelfAddress(m.from.email, me) &&
        new Date(m.receivedDateTime).getTime() > sentAt - 60_000,
    );
    const replyFromRecipient = replies.find((m) => recipientEmails.has(m.from.email)) ?? replies[0] ?? null;

    // Reply into the most recent message in the chain so Outlook threads it.
    // If the conversation lookup came back empty, fall back to the message the
    // first email itself replied to; it lives in the same thread.
    const latestFromThread = thread[thread.length - 1] ?? null;
    const replyTargetId = latestFromThread?.id ?? metadata.replyToMessageId ?? null;
    const threadKnown = thread.length > 0;

    const recipient = metadata.recipients[0] ?? null;
    // Outlook often has no display name for the address (mark@dataforma.com),
    // so the Salesforce contact with that email is asked next.
    const firstName =
      firstNameFrom(recipient?.name) ??
      firstNameFromGreeting(item.draft) ??
      (await salesforceFirstName(recipient?.email).catch(() => null)) ??
      null;

    if (body.action === "preview") {
      // A Weekly Outreach follow-up is the second email of a fresh reconnect.
      const built = buildRceFollowUp({ seed: item.id, firstName, now: new Date(), kind: "second" });
      await recordDraft("followup", item.id, built.body, item.account_name);
      return NextResponse.json({
        body: built.body,
        firstNamePlaceholder: built.usedPlaceholder,
        daysSinceFirst: daysBetween(metadata.rceFirstSentAt, new Date()),
        firstSentAt: metadata.rceFirstSentAt,
        recipients: metadata.recipients,
        threadFound: Boolean(replyTargetId),
        // Only claim "no reply" when the thread was actually read.
        threadChecked: threadKnown,
        threadError,
        linkNote,
        replyDetected: replyFromRecipient
          ? {
              from: replyFromRecipient.from.name || replyFromRecipient.from.email,
              at: replyFromRecipient.receivedDateTime,
              preview: replyFromRecipient.bodyPreview.slice(0, 160),
            }
          : null,
      });
    }

    // send
    const text = body.body?.trim();
    if (!text) return NextResponse.json({ error: "The follow-up is empty" }, { status: 400 });
    if (/\[First name\]/i.test(text)) {
      return NextResponse.json({ error: "Fill in the first name before sending" }, { status: 400 });
    }
    if (replyFromRecipient && !body.ignoreReply) {
      return NextResponse.json(
        { error: `${replyFromRecipient.from.name || replyFromRecipient.from.email} already replied. Read it first.`, code: "REPLY_DETECTED" },
        { status: 409 },
      );
    }
    if (!replyTargetId) {
      return NextResponse.json(
        { error: `The original thread could not be found in Outlook.${threadError ? ` (${threadError})` : ""}`, code: "THREAD_MISSING" },
        { status: 409 },
      );
    }
    if (metadata.recipients.length === 0) {
      return NextResponse.json(
        { error: "The original recipients are unknown, so the follow-up cannot be addressed.", code: "NO_RECIPIENTS" },
        { status: 409 },
      );
    }

    const draft = await createOutlookFollowUpDraft({
      replyToMessageId: replyTargetId,
      to: metadata.recipients,
      body: text,
    });
    await sendOutlookDraft(draft.id);
    await recordFinal("followup", item.id, text);

    metadata.rceSecondSent = true;
    const { data: updated, error: updateError } = await supabase
      .from("weekly_outreach")
      .update({
        status: "sent",
        source_reference: writeWeeklyOutreachSourceMetadata(metadata),
      })
      .eq("id", item.id)
      .select("*")
      .single();
    if (updateError) throw new Error(updateError.message);
    return NextResponse.json({ item: withWeeklyOutreachClientMetadata(updated), sent: true });
  } catch (followUpError) {
    const message = followUpError instanceof Error ? followUpError.message : "Could not prepare follow-up";
    if (message === "MS_NOT_CONNECTED" || message === "OUTLOOK_RECONNECT_REQUIRED") {
      return NextResponse.json(
        { error: "Reconnect Outlook to send follow-ups.", code: "OUTLOOK_RECONNECT_REQUIRED", reconnectUrl: "/api/microsoft/connect" },
        { status: 409 },
      );
    }
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
