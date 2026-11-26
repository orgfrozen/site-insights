import type { Project } from "../domain/types";
import { datesInPeriod } from "../gsc/collection-coverage";
import { formatSearchConsoleDate, periodEndingOn, subtractDays } from "../gsc/dates";
import { jsonResponse } from "../http/response";

// Only call with a static SQL alias. The property itself is always bound.
// A matching timestamp links a stored row to the recorded successful window.
// This is not immutable provenance or a guarantee of Google's full result set.
export function matchedCoverageSql(alias: "m"): string {
  return `EXISTS (SELECT 1 FROM gsc_collection_coverage c
    WHERE c.project_id = ${alias}.project_id AND c.gsc_property = ?
      AND c.search_type = ${alias}.search_type AND c.data_date = ${alias}.data_date
      AND c.collected_at = ${alias}.collected_at)`;
}

const EVIDENCE_DATASETS = { page: "gsc_page_metrics", query_page: "gsc_query_page_metrics" } as const;
const WINDOW_DAYS = 28;
const MAX_AGE_DAYS = 14;

function validDate(value: string): boolean {
  try { return subtractDays(value, 0) === value; } catch { return false; }
}

/** Read-only handoff manifest; does not authorize an SEO migration. */
export async function buildEvidenceCoverage(request: Request, project: Project, db: D1Database, now = new Date()): Promise<Response> {
  const params = new URL(request.url).searchParams;
  if ([...params.keys()].some(key => key !== "endDate") || params.getAll("endDate").length > 1) {
    return jsonResponse({ error: "invalid_evidence_parameters" }, 400);
  }
  const today = formatSearchConsoleDate(now);
  const requestedEnd = params.get("endDate");
  if (requestedEnd !== null && (!validDate(requestedEnd) || requestedEnd > today)) {
    return jsonResponse({ error: "invalid_evidence_end_date" }, 400);
  }
  return jsonResponse(await readEvidenceCoverage(project, db, now, requestedEnd));
}

/** Shared by HTTP exports and the daily analysis snapshot. */
export async function readEvidenceCoverage(project: Project, db: D1Database, now: Date, requestedEnd: string | null = null) {
  const today = formatSearchConsoleDate(now);
  if (requestedEnd !== null && (!validDate(requestedEnd) || requestedEnd > today)) throw new Error("invalid_evidence_end_date");
  const latest = await db.prepare(`SELECT MAX(data_date) AS latestDate FROM gsc_collection_coverage
    WHERE project_id = ? AND gsc_property = ? AND search_type = 'web' AND data_date <= ?`)
    .bind(project.id, project.gscProperty, today).first<{ latestDate: string | null }>();
  const latestCoveredDate = latest?.latestDate ?? null;
  const endDate = requestedEnd ?? latestCoveredDate;
  const scope = {
    version: 1, projectId: project.id, gscProperty: project.gscProperty,
    searchType: "web", latestCoveredDate, generatedAt: now.toISOString(),
    requestedDataState: "final", completeness: "not_proven", consistency: "live_not_snapshot",
  };
  if (!endDate) return { ...scope, window: null, status: "not_collected" as const, days: [], datasets: null };
  const window = periodEndingOn(endDate, WINDOW_DAYS);
  const coverage = await db.prepare(`SELECT data_date AS dataDate, collected_at AS collectedAt
    FROM gsc_collection_coverage WHERE project_id = ? AND gsc_property = ?
    AND search_type = 'web' AND data_date BETWEEN ? AND ? ORDER BY data_date`)
    .bind(project.id, project.gscProperty, window.startDate, endDate).all<{ dataDate: string; collectedAt: string }>();
  const covered = new Map(coverage.results.map(row => [row.dataDate, row.collectedAt]));
  const days = datesInPeriod(window).map(dataDate => ({ dataDate, collectedAt: covered.get(dataDate) ?? null }));
  const missingDates = days.filter(day => day.collectedAt === null).map(day => day.dataDate);
  const datasets = await Promise.all(Object.entries(EVIDENCE_DATASETS).map(async ([dataset, table]) => {
    const row = await db.prepare(`SELECT COUNT(*) AS storedRows,
      COALESCE(SUM(CASE WHEN ${matchedCoverageSql("m")} THEN 1 ELSE 0 END), 0) AS matchedRows
      FROM ${table} m WHERE project_id = ? AND search_type = 'web' AND data_date BETWEEN ? AND ?`)
      .bind(project.gscProperty, project.id, window.startDate, endDate).first<{ storedRows: number; matchedRows: number }>();
    if (!row) throw new Error("evidence_count_failed");
    return { dataset, storedRows: row.storedRows, matchedRows: row.matchedRows, excludedRows: row.storedRows - row.matchedRows };
  }));
  const stale = endDate < subtractDays(today, MAX_AGE_DAYS);
  const issues: string[] = [];
  if (missingDates.length) issues.push("missing_coverage_dates");
  if (stale) issues.push("stale_window");
  if (datasets.some(dataset => dataset.excludedRows > 0)) issues.push("unmatched_stored_rows");
  if (datasets.some(dataset => dataset.matchedRows === 0)) issues.push("missing_metric_rows");
  return { ...scope, window, status: issues.length ? "needs_review" as const : "covered_window" as const, days, missingDates,
    datasets, issues, stale, exportCoverage: "matched" };
}
