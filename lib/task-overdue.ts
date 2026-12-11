/**
 * Open Tasks: an open task dated in a week already gone stays open in
 * Salesforce but drops out of every week Seb looks at now. The Tasks page
 * lists those under the week on screen as "Overdue".
 *
 * Overdue means dated before both today and the week on screen (anything
 * later is already in that week's list). Only for the current week or a
 * future one; null for a past week.
 */
export function overdueBefore(week: { start: string; end: string } | null, today: string): string | null {
  if (!week || week.end < today) return null;
  return week.start < today ? week.start : today;
}
