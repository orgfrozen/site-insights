import type { Project } from "../domain/types";
import type { SiteInsightsEnv } from "../env";
import { getGoogleConnection } from "../google/google-connection";
import { GoogleOAuthError, refreshGoogleAccessToken } from "../google/oauth";
import { formatSearchConsoleDate, periodEndingOn, subtractDays } from "../gsc/dates";
import { CollectionCoverageRepository, datesInPeriod } from "../gsc/collection-coverage";
import { SearchAnalyticsClient } from "../gsc/search-analytics-client";
import { StatusRepository } from "./status-repository";

const HEALTH_WINDOW_DAYS = 28;
const INSPECTION_FRESH_DAYS = 14;
const DATASETS = [
  "gsc_daily_metrics", "gsc_query_metrics", "gsc_page_metrics",
  "gsc_query_page_metrics", "gsc_country_metrics", "gsc_device_metrics",
] as const;

type GoogleProbe =
  | { status: "ok"; observedDates: string[] }
  | { status: "failed"; stage: "oauth" | "search_analytics"; errorCode: string; httpStatus?: number };

async function probeGoogle(project: Project, env: SiteInsightsEnv, today: string, fetcher: typeof fetch): Promise<GoogleProbe> {
  let token: string;
  try {
    token = (await refreshGoogleAccessToken(getGoogleConnection(project, env), fetcher)).accessToken;
  } catch (error) {
    return {
      status: "failed", stage: "oauth",
      errorCode: error instanceof GoogleOAuthError ? error.code :
        error instanceof Error && error.message === "google_connection_not_configured"
          ? "google_connection_not_configured" : "google_oauth_failed",
      ...(error instanceof GoogleOAuthError && error.status > 0 ? { httpStatus: error.status } : {}),
    };
  }
  try {
    // Look back an extra 14 days to allow for Search Console finalization lag.
    const startDate = subtractDays(today, HEALTH_WINDOW_DAYS + 13);
    const response = await new SearchAnalyticsClient(token, fetcher).query(project.gscProperty, {
      startDate, endDate: today, dimensions: ["date"], type: "web",
    });
    const dates = (response.rows ?? []).map(row => {
      const date = row.keys[0];
      if (row.keys.length !== 1 || !date || subtractDays(date, 0) !== date || date < startDate || date > today) {
        throw new Error("invalid_gsc_health_date");
      }
      return date;
    });
    return { status: "ok", observedDates: [...new Set(dates)].sort() };
  } catch (error) {
    // Do not expose Google response bodies, arbitrary error messages or credentials.
    const status = error instanceof Error ? /^gsc_search_analytics_http_error:(\d{3})(?::|$)/.exec(error.message) : null;
    return {
      status: "failed", stage: "search_analytics",
      errorCode: status ? "gsc_search_analytics_http_error" : "gsc_search_analytics_probe_failed",
      ...(status ? { httpStatus: Number(status[1]) } : {}),
    };
  }
}

interface DatasetRow { data_date: string; row_count: number }
interface InspectionCounts { configured: number; inspected: number; fresh: number }

export async function buildProjectHealth(
  project: Project, env: SiteInsightsEnv, fetcher: typeof fetch = fetch, now = new Date(),
) {
  const today = formatSearchConsoleDate(now);
  const [google, stored, collectionHealth, inspection] = await Promise.all([
    probeGoogle(project, env, today, fetcher),
    env.DB.prepare(`SELECT MAX(data_date) AS latest FROM gsc_daily_metrics
      WHERE project_id = ? AND search_type = 'web'`).bind(project.id).first<{ latest: string | null }>(),
    new StatusRepository(env.DB).getCollectionHealth(project.id, now),
    env.DB.prepare(`SELECT COUNT(*) AS configured,
      COUNT(latest.inspected_at) AS inspected,
      COALESCE(SUM(CASE WHEN latest.inspected_at >= ? AND latest.inspected_at <= ? THEN 1 ELSE 0 END), 0) AS fresh
      FROM project_core_urls core
      LEFT JOIN (SELECT url, MAX(inspected_at) AS inspected_at FROM url_inspections
        WHERE project_id = ? GROUP BY url) latest ON latest.url = core.url
      WHERE core.project_id = ? AND core.enabled = 1 AND core.inspection_enabled = 1`)
      .bind(new Date(now.getTime() - INSPECTION_FRESH_DAYS * 86400000).toISOString(), now.toISOString(), project.id, project.id)
      .first<InspectionCounts>(),
  ]);
  const remoteLatest = google.status === "ok" ? google.observedDates.at(-1) ?? null : null;
  const storedLatest = stored?.latest ?? null;
  // If Google returns no date rows, a stored date is only a fallback, not proof of freshness.
  const endDate = remoteLatest ?? storedLatest ?? today;
  const window = periodEndingOn(endDate, HEALTH_WINDOW_DAYS);
  const datasets = await Promise.all(DATASETS.map(async table => {
    const result = await env.DB.prepare(`SELECT data_date, COUNT(*) AS row_count FROM ${table}
      WHERE project_id = ? AND search_type = 'web' AND data_date BETWEEN ? AND ?
      GROUP BY data_date ORDER BY data_date`)
      .bind(project.id, window.startDate, window.endDate).all<DatasetRow>();
    return {
      dataset: table,
      rows: result.results.reduce((sum, row) => sum + row.row_count, 0),
      datesWithRows: result.results.map(row => row.data_date),
    };
  }));
  const collectedDates = await new CollectionCoverageRepository(env.DB).listDates(project.id, project.gscProperty, window);
  const collectedDateSet = new Set(collectedDates);
  const datesWithoutRecordedCollection = datesInPeriod(window).filter(date => !collectedDateSet.has(date));
  const remoteDates = google.status === "ok"
    ? google.observedDates.filter(date => date >= window.startDate && date <= window.endDate) : [];
  const localDates = new Set(datasets[0].datesWithRows);
  const missingObservedDates = remoteDates.filter(date => !localDates.has(date));
  const unobservedDates = Array.from({ length: HEALTH_WINDOW_DAYS }, (_, offset) => subtractDays(endDate, offset))
    .reverse().filter(date => !localDates.has(date) && !remoteDates.includes(date));
  const core = inspection ?? { configured: 0, inspected: 0, fresh: 0 };
  const issues: string[] = [];
  if (project.status === "disabled") issues.push("project_disabled");
  if (google.status === "failed") issues.push(google.stage === "oauth" ? "oauth_probe_failed" : "gsc_property_probe_failed");
  else if (!remoteLatest) issues.push("no_recent_final_date_rows");
  else if (remoteLatest < subtractDays(today, 7)) issues.push("remote_date_signal_stale");
  if (!storedLatest) issues.push("no_local_daily_rows");
  if (missingObservedDates.length) issues.push("missing_observed_daily_dates");
  if (unobservedDates.length) issues.push("unverified_daily_dates");
  if (collectionHealth.status !== "healthy") issues.push("collection_not_healthy");
  if (core.configured === 0) issues.push("no_inspection_urls_configured");
  else if (core.fresh < core.configured) issues.push("inspection_coverage_incomplete");
  return {
    project: { id: project.id, status: project.status, gscProperty: project.gscProperty },
    generatedAt: now.toISOString(),
    google: google.status === "ok" ? { status: "ok", latestObservedFinalDate: remoteLatest } : google,
    collectionHealth,
    search: {
      window, anchor: remoteLatest ? "google_observed" : storedLatest ? "stored" : "calendar",
      storedLatestDate: storedLatest, remoteObservedDates: remoteDates, missingObservedDates, unobservedDates,
      datasets,
      collectionCoverage: { recordedDates: collectedDates, datesWithoutRecordedCollection, meaning: "successful_fetch_write_not_proof_of_complete_data" },
      // Date rows and counts are observations, not a guarantee of complete dimensional data.
      completeness: "not_proven",
    },
    inspection: { ...core, freshnessDays: INSPECTION_FRESH_DAYS },
    issues,
    status: issues.length === 0 ? "no_observed_issues" : "needs_attention",
  };
}
