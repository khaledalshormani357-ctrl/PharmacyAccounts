// Device-local calendar dates for business data (invoice dates,
// expense dates, report ranges).
//
// `new Date().toISOString().split('T')[0]` is the UTC date: in
// Asia/Aden (UTC+3) anything recorded between 00:00 and 02:59 local
// was filed under the previous day, and month ranges started a day
// early/late. Business dates must follow the device-local calendar.
// (Sync timestamps stay ISO/UTC — those are instants, not dates.)

/** Format a Date as its local calendar day, `YYYY-MM-DD`. */
export function formatLocalDate(date: Date): string {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

/** Today's local calendar day, `YYYY-MM-DD`. */
export function getTodayLocal(now: Date = new Date()): string {
  return formatLocalDate(now);
}

/** Inclusive local date range for a report period. */
export function getLocalDateRange(
  period: string,
  now: Date = new Date(),
): { from: string; to: string } {
  const todayStr = formatLocalDate(now);
  if (period === 'yesterday') {
    const d = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1);
    const s = formatLocalDate(d);
    return { from: s, to: s };
  }
  if (period === 'week') {
    const start = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 6);
    return { from: formatLocalDate(start), to: todayStr };
  }
  if (period === 'month') {
    const start = new Date(now.getFullYear(), now.getMonth(), 1);
    return { from: formatLocalDate(start), to: todayStr };
  }
  if (period === 'year') {
    const start = new Date(now.getFullYear(), 0, 1);
    return { from: formatLocalDate(start), to: todayStr };
  }
  return { from: todayStr, to: todayStr };
}
