import type { OutlookRelationshipEmail } from "./microsoft";

/**
 * Picking the Outlook chain to reply to.
 *
 * The mailbox search behind this is a plain full-text search, so it also returns
 * threads that merely mention the company somewhere in a body or an attachment.
 * Replying into one of those would drop an M&A reconnect into an unrelated chain,
 * so candidate threads are scored on evidence instead of "most recent wins".
 */

export type RceThreadConfidence = "contact" | "domain" | "subject" | "none";

export type RceThreadMatch = {
  /** The message to reply to, or null when nothing scored high enough. */
  replyTarget: OutlookRelationshipEmail | null;
  confidence: RceThreadConfidence;
  /** Short plain-English explanation shown under the subject in the review box. */
  reason: string;
};

/**
 * Someone from the company is on the thread: by address on its domain, or as
 * one of its Salesforce contacts (the only way to spot an owner writing from a
 * holding company or personal address). Both count the same; being a
 * Salesforce contact only breaks a tie. It used to count for more, and an old
 * chain with a Salesforce contact (Michael at Smartapp) beat the live one with
 * a colleague who is not in Salesforce (Aasawari), Nov 2026.
 */
const COMPANY_PARTICIPANT = 100;
const CONTACT_TIEBREAK = 2;
/** The chain Seb picked by hand last time for this account (lib/rce-manual-send.ts). */
const CHOSEN_BEFORE = 60;
const NAME_IN_SUBJECT = 50;
const USER_REPLIED = 25;
const NAME_IN_BODY_ONLY = 5;
/** Up to this many points for a recent thread; nothing for one two years old. */
const RECENCY_MAX = 40;
const RECENCY_HORIZON_DAYS = 730;
/** Below this a thread is only a stray body mention, so it is not worth replying into. */
const CONFIDENCE_FLOOR = 40;

/**
 * Scheduling assistants and automated senders. Blockit (bot@blockit.com) is
 * CC'd on Seb's threads and posts into them, so it was often the latest
 * "outside" message in a chain: the reconnect for FTM and ESdat was addressed
 * to the bot ("Hi Blockit,"), Nov 2026. They are never the company.
 */
const ASSISTANT_DOMAINS = ["blockit.com", "calendly.com", "x.ai", "clara.com", "claralabs.com", "reclaim.ai", "cal.com", "motion.com", "usemotion.com", "vimcal.com", "scheduler.ai"];
const SYSTEM_LOCAL_PARTS = /^(no-?reply|do-?not-?reply|donotreply|notifications?|mailer-daemon|postmaster|calendar-notification|bounce[s]?)([+.-].*)?$/i;

export function isAssistantAddress(email: string | null | undefined): boolean {
  const address = (email ?? "").trim().toLowerCase();
  const [local = "", host = ""] = address.split("@");
  if (!host) return false;
  if (ASSISTANT_DOMAINS.some((d) => host === d || host.endsWith(`.${d}`))) return true;
  return SYSTEM_LOCAL_PARTS.test(local);
}

/** True when the subject names the company (same rule the thread picker uses). */
export function subjectNamesCompany(subject: string | null | undefined, accountName: string): boolean {
  return mentionsCompany(subject ?? "", distinctiveNameTokens(accountName));
}

/**
 * Out-of-office and other automatic replies are not a conversation. Replying
 * into one lands the reconnect under a two-year-old "I'm away until Tuesday",
 * addressed to whoever's autoresponder fired, so they never count as targets.
 */
export function isAutomaticReply(message: Pick<OutlookRelationshipEmail, "subject" | "bodyText">): boolean {
  const subject = (message.subject ?? "").trim();
  if (/^(automatic reply|automatische antwort|réponse automatique|auto(-| )?reply|out of (the )?office|ooo)\b/i.test(subject)) return true;
  const head = (message.bodyText ?? "").trim().slice(0, 400).toLowerCase();
  return /\b(i am|i'm|i will be|i'll be) (currently )?(out of|away from) (the )?office\b/.test(head) || /\bthis is an automated (reply|response|message)\b/.test(head);
}

const LEGAL_SUFFIXES = new Set([
  "inc", "inc.", "llc", "l.l.c.", "ltd", "ltd.", "limited", "corp", "corp.",
  "corporation", "co", "co.", "company", "gmbh", "sa", "s.a.", "sas", "bv", "nv",
  "plc", "pty", "ag", "srl", "spa", "ab", "as", "oy", "group", "holdings",
  "holding", "international", "industries", "enterprises", "technologies", "tech",
  "solutions", "services", "systems", "the", "and", "&",
]);

/** Free email hosts never identify a company, so they must not count as a domain match. */
const PUBLIC_EMAIL_DOMAINS = new Set([
  "gmail.com", "outlook.com", "hotmail.com", "yahoo.com", "live.com", "aol.com",
  "icloud.com", "me.com", "msn.com", "protonmail.com", "proton.me", "gmx.com",
  "yandex.com", "mail.com", "zoho.com",
]);

function domainOf(email: string): string {
  return email.toLowerCase().split("@")[1] ?? "";
}

/**
 * Valstone's own domains, including Valsoft (the company's name until 2024).
 * A reconnect is never addressed to a colleague. FlashCut CNC (Nov 2026): an
 * old Valsoft colleague's "[Outreach] ... FlashCut CNC & Valsoft" email was
 * taken for a conversation with the company.
 */
const INTERNAL_DOMAINS = ["valstonecorp.com", "valsoftcorp.com", "valsoft.com"];

/** Copies of sequence emails that Outreach files in the mailbox ("[Outreach] [Email] [Out] ..."): never a conversation. */
export function isOutreachCopy(subject: string | null | undefined): boolean {
  return /\[outreach\]/i.test(subject ?? "");
}

/** True for a Valstone address (or any address on the user's own mailbox domain). */
export function isInternalAddress(email: string | null | undefined, mailboxAddress = ""): boolean {
  const d = domainOf(email ?? "");
  if (!d) return false;
  const own = domainOf(mailboxAddress);
  // The Microsoft tenant address (dan@valstonecorporation.onmicrosoft.com) is a colleague too.
  if (/^(valstone|valsoft)[a-z0-9-]*\.onmicrosoft\.com$/.test(d)) return true;
  return INTERNAL_DOMAINS.some((x) => d === x || d.endsWith(`.${x}`)) || (Boolean(own) && !PUBLIC_EMAIL_DOMAINS.has(own) && d === own);
}

/**
 * The distinctive words in a company name, with legal boilerplate removed.
 * "Sentry Water Tech Inc." -> ["sentry", "water"]
 */
function distinctiveNameTokens(accountName: string): string[] {
  return accountName
    .toLowerCase()
    .replace(/[^a-z0-9\s&.-]/g, " ")
    .split(/\s+/)
    .map((token) => token.trim())
    .filter((token) => token.length > 1 && !LEGAL_SUFFIXES.has(token));
}

function containsWholeWord(haystack: string, word: string): boolean {
  const escaped = word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(^|[^a-z0-9])${escaped}([^a-z0-9]|$)`, "i").test(haystack);
}

/**
 * True when enough of the company name shows up as whole words in the text.
 *
 * The leading word is the brand ("Sentry" in "Sentry Water Tech"), and brokers
 * routinely shorten to it, so a hit there is enough. Otherwise two words must
 * match, which stops a lone generic word like "water" carrying a match by itself.
 */
/** Leading words too ordinary to identify a company on their own ("Design Maintenance Systems" is not every "design" subject). */
const GENERIC_LEAD_WORDS = new Set([
  "design", "maintenance", "data", "cloud", "smart", "global", "digital", "first", "prime", "united", "general",
  "national", "american", "canadian", "advanced", "total", "pro", "fleet", "field", "safety", "quality", "project",
  "process", "control", "power", "energy", "water", "plant", "asset", "mobile", "net", "web", "open", "true", "new",
  "north", "south", "east", "west", "blue", "red", "green", "black", "white", "gold", "silver", "one", "core", "main",
  "central", "pacific", "atlantic", "alpha", "beta", "omega", "delta", "apex", "summit", "vertex", "vector", "matrix",
]);

function mentionsCompany(text: string, tokens: string[]): boolean {
  if (tokens.length === 0) return false;
  if (!GENERIC_LEAD_WORDS.has(tokens[0]) && tokens[0].length >= 4 && containsWholeWord(text, tokens[0])) return true;
  return tokens.filter((token) => containsWholeWord(text, token)).length >= 2;
}

/**
 * Chooses which Outlook chain an RCE reconnect should reply to.
 *
 * Direct threads win on the company's email domain. Broker threads have no domain
 * hit, so they win on the company name in the subject plus a reply from the user.
 * Threads that only mention the company deep in a body fall below the floor and
 * are rejected, leaving the chain to be chosen by hand.
 */
export function matchRceReplyThread(
  emails: OutlookRelationshipEmail[],
  accountName: string,
  companyDomain: string | null,
  mailboxAddress: string,
  /** Email addresses of the account's Salesforce contacts, when known. */
  knownContactEmails: Iterable<string> = [],
  /** The chain Seb sent in by hand last time, if any. */
  preferredConversationId: string | null = null,
): RceThreadMatch {
  const mailbox = mailboxAddress.toLowerCase();
  const contactEmails = new Set(Array.from(knownContactEmails).map((e) => e.toLowerCase()).filter(Boolean));
  const domain = companyDomain?.toLowerCase() ?? "";
  const useDomain = Boolean(domain) && !PUBLIC_EMAIL_DOMAINS.has(domain);
  const tokens = distinctiveNameTokens(accountName);

  const threads = new Map<string, OutlookRelationshipEmail[]>();
  for (const email of emails) {
    // Fall back to the message id so a message with no conversation still competes.
    const key = email.conversationId || email.id;
    const existing = threads.get(key);
    if (existing) existing.push(email);
    else threads.set(key, [email]);
  }

  let best: { score: number; confidence: RceThreadConfidence; reason: string; target: OutlookRelationshipEmail } | null = null;

  for (const messages of threads.values()) {
    if (messages.some((m) => isOutreachCopy(m.subject))) continue;
    // Only a real message the user received from outside Valstone can be
    // replied to. A colleague forwarding the chain (Alexis passing on
    // AssessTech's cancellation) is not someone to send a reconnect to.
    const received = messages
      .filter((message) => message.fromEmail && message.fromEmail !== mailbox && !isInternalAddress(message.fromEmail, mailbox) && !isAssistantAddress(message.fromEmail) && !isAutomaticReply(message))
      .sort((a, b) => new Date(a.sentDateTime).getTime() - new Date(b.sentDateTime).getTime());
    const target = received[received.length - 1];
    if (!target) continue;

    const participants = messages
      .flatMap((message) => [message.fromEmail, ...message.toEmails])
      .filter((address) => address && !isInternalAddress(address, mailbox) && !isAssistantAddress(address));
    const contactParticipant = participants.find((address) => address && contactEmails.has(address.toLowerCase()));
    const domainParticipant = useDomain
      ? participants.find((address) => address && domainOf(address).endsWith(domain))
      : undefined;
    const subjectHit = messages.some((message) => mentionsCompany(message.subject, tokens));
    const userReplied = messages.some((message) => message.fromEmail === mailbox);

    // A thread with no contact, no company domain and no name in the subject is
    // a stray body mention from the full-text search. Recency alone used to lift
    // one of those over the floor (a fresh "LOI" chain with another company got
    // picked for WIS), so it is out before scoring.
    if (!contactParticipant && !domainParticipant && !subjectHit) continue;

    let score = 0;
    // The subject bonus is the fallback evidence for broker threads (no company
    // address on them). Once someone from the company is on the thread it adds
    // nothing: otherwise an old "Opportunity - NECS" chain outranked the live
    // conversation with the CEO whose subject did not happen to name the company.
    if (contactParticipant || domainParticipant) score += COMPANY_PARTICIPANT + (contactParticipant ? CONTACT_TIEBREAK : 0);
    else if (subjectHit) score += NAME_IN_SUBJECT;
    else score += NAME_IN_BODY_ONLY;
    if (userReplied) score += USER_REPLIED;
    // Recency matters within a tier: the latest real exchange is the one to
    // continue, and a thread from two years ago earns nothing here.
    // Age of the latest real message either way (Seb's own reply included), so
    // the chain he last wrote in counts as live even before they answer.
    const latest = Math.max(...messages.filter((m) => !isAutomaticReply(m)).map((m) => new Date(m.sentDateTime).getTime()).filter(Number.isFinite), new Date(target.sentDateTime).getTime());
    const ageDays = (Date.now() - latest) / 86_400_000;
    score += RECENCY_MAX * Math.max(0, 1 - ageDays / RECENCY_HORIZON_DAYS);
    const chosenBefore = !!preferredConversationId && (target.conversationId || target.id) === preferredConversationId;
    if (chosenBefore) score += CHOSEN_BEFORE;

    const confidence: RceThreadConfidence = contactParticipant
      ? "contact"
      : domainParticipant
        ? "domain"
        : subjectHit
          ? "subject"
          : "none";
    const reason = chosenBefore
      ? "You sent your last reconnect to this company in this chain"
      : contactParticipant
      ? `${contactParticipant} (a Salesforce contact on this account) is on this thread`
      : domainParticipant
      ? `${domainParticipant} is on this thread`
      : subjectHit
        ? `${accountName} is named in the subject, but nobody from their domain is on the thread. Check the chain before sending.`
        : "";

    if (!best || score > best.score) best = { score, confidence, reason, target };
  }

  if (!best || best.score < CONFIDENCE_FLOOR) {
    return {
      replyTarget: null,
      confidence: "none",
      reason: useDomain
        ? `No Outlook thread involves ${domain} or names ${accountName} in a subject. Choose the chain manually.`
        : `No Outlook thread names ${accountName} in a subject. Choose the chain manually.`,
    };
  }

  return { replyTarget: best.target, confidence: best.confidence, reason: best.reason };
}
