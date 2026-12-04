/** "20251120143000" (a Wayback timestamp) -> "Nov 2025". Safe to use in the browser. */
export function archiveMonthLabel(timestamp: string): string {
  const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  const month = months.at(Number(timestamp.slice(4, 6)) - 1);
  return month ? `${month} ${timestamp.slice(0, 4)}` : timestamp.slice(0, 4);
}
