import { subtractDays, type DatePeriod } from "./dates";

const MAX_RECOVERY_DAYS = 7;

export function datesInPeriod(period: DatePeriod): string[] {
  const dates: string[] = [];
  for (let date = period.endDate; date >= period.startDate; date = subtractDays(date, 1)) {
    dates.push(date);
    if (date === period.startDate) break;
  }
  return dates.reverse();
}

// Repair the oldest contiguous uncovered dates, outside the normal refresh window.
// Successful empty responses count as attempted, not as verified zero traffic.
export function planRecoveryWindow(history: DatePeriod, refresh: DatePeriod, covered: ReadonlySet<string>): DatePeriod | null {
  const candidates = datesInPeriod(history).filter(date => date < refresh.startDate);
  const start = candidates.findIndex(date => !covered.has(date));
  if (start < 0) return null;
  let end = start;
  while (end + 1 < candidates.length && end - start + 1 < MAX_RECOVERY_DAYS && !covered.has(candidates[end + 1])) end += 1;
  return { startDate: candidates[start], endDate: candidates[end] };
}

export class CollectionCoverageRepository {
  constructor(private readonly db: D1Database) {}

  async listDates(projectId: string, gscProperty: string, period: DatePeriod): Promise<string[]> {
    const result = await this.db.prepare(`SELECT data_date FROM gsc_collection_coverage
      WHERE project_id = ? AND gsc_property = ? AND search_type = 'web' AND data_date BETWEEN ? AND ?
      ORDER BY data_date`).bind(projectId, gscProperty, period.startDate, period.endDate).all<{ data_date: string }>();
    return result.results.map(row => row.data_date);
  }

  async recordWindow(projectId: string, gscProperty: string, period: DatePeriod, collectedAt: string): Promise<void> {
    await this.db.prepare(`INSERT INTO gsc_collection_coverage (project_id, gsc_property, data_date, search_type, collected_at)
      SELECT ?, ?, value, 'web', ? FROM json_each(?) WHERE 1
      ON CONFLICT(project_id, gsc_property, data_date, search_type) DO UPDATE SET collected_at = excluded.collected_at
      WHERE excluded.collected_at >= gsc_collection_coverage.collected_at`)
      .bind(projectId, gscProperty, collectedAt, JSON.stringify(datesInPeriod(period))).run();
  }
}
