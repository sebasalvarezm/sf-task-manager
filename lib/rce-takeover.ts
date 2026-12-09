/**
 * Salesforce bookkeeping when a reconnect (RCE) goes out from Weekly Outreach.
 * An RCE that started from an open task on the Tasks page needs none: that
 * page already completed the task and opened the next one. Every other RCE
 * (typed in by hand, a takeover of a colleague's account) has no such task,
 * so on send this does it here:
 *   1. takeovers only: account (and the emailed contact) owned by Seb,
 *   2. a completed RCE1 task dated today,
 *   3. an open RCE1 task seven days out, so it shows in his open tasks.
 * Steps 2 and 3 are skipped when the row came from an open task, and step 3
 * when Seb already has an open task on the account.
 * Never throws: the email has already gone, so problems come back as notes.
 */
import { addDays, format } from "date-fns";
import { getValidCredentials } from "./token-manager";
import { assertSalesforceId, sfErrorText, sfFetch, sfQuery } from "./sf-query";

export type AccountContact = { id: string; name: string; firstName: string | null; email: string | null; title: string | null };
export type NewContactInput = { firstName: string; lastName: string; email: string; title?: string | null };

const esc = (v: string) => v.replace(/\\/g, "\\\\").replace(/'/g, "\\'");

export async function listAccountContacts(accountId: string): Promise<AccountContact[]> {
  assertSalesforceId(accountId, "account id");
  const rows = await sfQuery<{ Id: string; Name: string; FirstName: string | null; Email: string | null; Title: string | null }>(
    `SELECT Id, Name, FirstName, Email, Title FROM Contact WHERE AccountId = '${accountId}' ORDER BY LastModifiedDate DESC LIMIT 50`,
  );
  return rows.map((r) => ({ id: r.Id, name: r.Name, firstName: r.FirstName, email: r.Email?.toLowerCase() ?? null, title: r.Title }));
}

/** The contact with this email on the account, or null. */
async function findContactByEmail(accountId: string, email: string): Promise<string | null> {
  const rows = await sfQuery<{ Id: string }>(
    `SELECT Id FROM Contact WHERE AccountId = '${accountId}' AND Email = '${esc(email)}' LIMIT 1`,
  );
  return rows[0]?.Id ?? null;
}

/**
 * What Salesforce work a sent RCE row still needs.
 *   "takeover": move ownership, and log the tasks unless it came from Open Tasks.
 *   "log": log the completed RCE and the 7-day follow-up only.
 *   "none": the Tasks page already did it, or this row was logged before.
 * Before Dec 2026 only takeovers were logged, so an RCE typed in by hand
 * (Raptor Integration) went out with nothing in Salesforce.
 */
export function rceSalesforcePlan(
  source: string,
  metadata: { takeover: { salesforceDoneAt?: string | null } | null; salesforceLoggedAt?: string | null },
): "takeover" | "log" | "none" {
  if (metadata.takeover) return metadata.takeover.salesforceDoneAt ? "none" : "takeover";
  if (source === "tasks" || metadata.salesforceLoggedAt) return "none";
  return "log";
}

/** One line for the page after sending, e.g. "Salesforce: RCE logged, follow-up task Wed Dec 16." */
export function rceSalesforceSummary(result: { tasksLogged: boolean; completedLogged: boolean; followUpDate: string | null; hadOpenTask: boolean }): string | null {
  if (!result.tasksLogged || !result.completedLogged) return null;
  if (result.followUpDate) {
    const day = format(new Date(`${result.followUpDate}T12:00:00`), "EEE MMM d");
    return `Salesforce: RCE logged as completed, follow-up task opened for ${day}.`;
  }
  if (result.hadOpenTask) return "Salesforce: RCE logged as completed. You already had an open task on this account, so no new one was opened.";
  return "Salesforce: RCE logged as completed.";
}

export async function runRceSalesforce(params: {
  accountId: string;
  contactId: string | null;
  newContact: NewContactInput | null;
  email: string | null;
  subject: string;
  body: string;
  /**
   * The row came from an open task on the Tasks page, which already
   * completed that task and opened the next one. Logging here too doubled
   * both (FunnelCloud, Oct 2026), so only the ownership moves run.
   */
  fromOpenTask?: boolean;
  /** Takeovers move the account and contact to Seb. A plain RCE leaves owners alone. Default true. */
  takeOwnership?: boolean;
  /** yyyy-MM-dd the email went out (default today). Used when catching up an older send. */
  completedOn?: string;
  /** yyyy-MM-dd for the open follow-up (default seven days from today). */
  followUpOn?: string;
  /** A completed RCE for this send is already in Salesforce, so only the follow-up is checked. */
  skipCompleted?: boolean;
}): Promise<{
  notes: string[];
  contactId: string | null;
  tasksLogged: boolean;
  completedLogged: boolean;
  /** yyyy-MM-dd of the follow-up task opened, or null when none was. */
  followUpDate: string | null;
  hadOpenTask: boolean;
}> {
  const notes: string[] = [];
  let contactId = params.contactId;
  let completedLogged = false;
  let followUpDate: string | null = null;
  let hadOpenTask = false;
  const takeOwnership = params.takeOwnership !== false;
  try {
    const credentials = await getValidCredentials();
    if (!credentials) {
      return {
        notes: [takeOwnership ? "Salesforce not connected: owner and tasks not updated." : "Salesforce not connected: the RCE and its follow-up task were not logged."],
        contactId,
        tasksLogged: false,
        completedLogged,
        followUpDate,
        hadOpenTask,
      };
    }
    const me = credentials.salesforce_user_id;
    const accountId = assertSalesforceId(params.accountId, "account id");
    const write = async (path: string, method: string, payload: object, what: string) => {
      const res = await sfFetch(`/services/data/v62.0/${path}`, { method, body: JSON.stringify(payload) }, credentials);
      if (!res.ok) {
        notes.push(`${what} failed: ${await sfErrorText(res)}`);
        return null;
      }
      return res.status === 204 ? {} : ((await res.json().catch(() => ({}))) as { id?: string });
    };

    if (!contactId && params.email) contactId = await findContactByEmail(accountId, params.email).catch(() => null);
    if (!contactId && params.newContact) {
      const nc = params.newContact;
      const created = await write("sobjects/Contact", "POST", {
        AccountId: accountId,
        FirstName: nc.firstName,
        LastName: nc.lastName,
        Email: nc.email,
        Title: nc.title || undefined,
        OwnerId: me,
      }, "Creating the contact");
      contactId = created?.id ?? null;
    }

    if (takeOwnership) {
      await write(`sobjects/Account/${accountId}`, "PATCH", { OwnerId: me }, "Moving the account to you");
      if (contactId) await write(`sobjects/Contact/${contactId}`, "PATCH", { OwnerId: me }, "Moving the contact to you");
    }

    if (params.fromOpenTask) return { notes, contactId, tasksLogged: false, completedLogged, followUpDate, hadOpenTask };
    // Belt and braces for any other path: an open task of Seb's already on
    // the account is his follow-up, so a second one is not opened. AccountId
    // (not WhatId) also catches tasks filed on the account's contacts.
    const openTasks = await sfQuery<{ Id: string }>(
      `SELECT Id FROM Task WHERE AccountId = '${accountId}' AND OwnerId = '${me}' AND IsClosed = false LIMIT 1`,
    ).catch(() => [] as Array<{ Id: string }>);
    hadOpenTask = openTasks.length > 0;

    const today = params.completedOn ?? format(new Date(), "yyyy-MM-dd");
    const completed = params.skipCompleted ? null : await write("sobjects/Task", "POST", {
      Subject: params.subject,
      Type: "Email",
      Subject_Type__c: "RCE1",
      Status: "Completed",
      ActivityDate: today,
      WhatId: accountId,
      WhoId: contactId ?? undefined,
      OwnerId: me,
      Description: params.body.slice(0, 30000),
    }, "Logging the completed RCE");
    completedLogged = params.skipCompleted ? true : completed !== null;
    if (!hadOpenTask) {
      const due = params.followUpOn ?? format(addDays(new Date(), 7), "yyyy-MM-dd");
      const opened = await write("sobjects/Task", "POST", {
        Subject: params.subject,
        Subject_Type__c: "RCE1",
        Status: "Open",
        Priority: "Normal",
        ActivityDate: due,
        WhatId: accountId,
        WhoId: contactId ?? undefined,
        OwnerId: me,
      }, "Opening the 7-day follow-up task");
      if (opened !== null) followUpDate = due;
    }
  } catch (error) {
    notes.push(`Salesforce update failed: ${error instanceof Error ? error.message : String(error)}`);
  }
  return { notes, contactId, tasksLogged: true, completedLogged, followUpDate, hadOpenTask };
}
