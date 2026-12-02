import { getSupabaseAdmin } from "./supabase";

/**
 * Accounts Seb picked by hand in the Inbox, keyed by the sender's email, so
 * the next reply from that person links itself (Phil Jones writes from
 * redthorn.com, which no Salesforce rule can tie to Agile Group). Kept in
 * app_settings, so no database change is needed. Newest 500 are kept.
 */
export type AccountLink = { accountId: string; accountName: string; at: string };

const KEY = "inbox_account_links";
const KEEP = 500;

async function read(): Promise<{ map: Record<string, AccountLink>; exists: boolean }> {
  const { data, error } = await getSupabaseAdmin().from("app_settings").select("value").eq("key", KEY).maybeSingle();
  if (error) throw new Error(`Could not read linked accounts: ${error.message}`);
  const items = (data?.value as { items?: Record<string, AccountLink> } | undefined)?.items;
  return { map: items && typeof items === "object" ? items : {}, exists: Boolean(data) };
}

export async function readAccountLinks(): Promise<Record<string, AccountLink>> {
  return (await read()).map;
}

/** Remember (or with null, forget) the account for one sender. */
export async function saveAccountLink(email: string, link: { accountId: string; accountName: string } | null): Promise<void> {
  const key = email.trim().toLowerCase();
  if (!key) return;
  const { map, exists } = await read();
  const next = { ...map };
  if (link) next[key] = { ...link, at: new Date().toISOString() };
  else delete next[key];
  const kept = Object.fromEntries(Object.entries(next).sort((a, b) => (a[1].at < b[1].at ? 1 : -1)).slice(0, KEEP));
  const supabase = getSupabaseAdmin();
  const { error } = exists
    ? await supabase.from("app_settings").update({ value: { items: kept }, updated_at: new Date().toISOString() }).eq("key", KEY)
    : await supabase.from("app_settings").insert({ key: KEY, value: { items: kept } });
  if (error) throw new Error(`Could not save the linked account: ${error.message}`);
}
