import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import type { SiteInsightsEnv } from "../src/env";
import { CollectionCoverageRepository, datesInPeriod, planRecoveryWindow } from "../src/gsc/collection-coverage";
import { collectSearchAnalytics } from "../src/gsc/search-analytics-collector";
import { ProjectRepository } from "../src/projects/project-repository";
import { buildProjectHealth } from "../src/reporting/project-health";

const now = new Date("2026-11-26T12:00:00Z");
const history = { startDate: "2026-09-30", endDate: "2026-11-24" };
const refresh = { startDate: "2026-11-22", endDate: "2026-11-24" };
const runtime = { ...env, DB: env.DB, GSC_INITIAL_BACKFILL_DAYS: "56", GSC_REFRESH_DAYS: "3" } as SiteInsightsEnv;
async function createProject(id: string) {
  const domain = `${id}.example.com`;
  return new ProjectRepository(env.DB).createProject({
    id, name: id, domain, baseUrl: `https://${domain}`, timezone: "Asia/Shanghai",
    gscProperty: `sc-domain:${domain}`, gaProperty: null, cloudflareZoneId: null,
    robotsUrl: `https://${domain}/robots.txt`, sitemapUrls: [`https://${domain}/sitemap.xml`],
    primaryLanguage: "en", languages: ["en"], canonicalHost: domain, includeWww: false,
  });
}

type Call = { startDate: string; endDate: string; dimensions: string[] };
function fetcher(calls: Call[], failRecovery = false, invalidRecovery = false): typeof fetch {
  return async (_input, init) => {
    const request = JSON.parse(String(init?.body)) as Call;
    calls.push(request);
    const metric = { clicks: 1, impressions: 5, ctr: 0.2, position: 4 };
    if (request.startDate === "2026-11-13" && request.endDate === "2026-11-26") {
      return Response.json({ rows: [{ keys: ["2026-11-24"], ...metric }] });
    }
    if (request.endDate < refresh.startDate) {
      if (failRecovery && request.dimensions.join(",") === "date,query,page") {
        return Response.json({ error: { status: "PERMISSION_DENIED" } }, { status: 403 });
      }
      if (invalidRecovery && request.dimensions.join(",") === "date") {
        return Response.json({ rows: [{ keys: ["2026-11-24"], ...metric }] });
      }
      // A successful empty response must not be retried forever or invent zero metrics.
      return Response.json({ rows: [] });
    }
    return Response.json({ rows: request.dimensions.join(",") === "date" ? [{ keys: ["2026-11-24"], ...metric }] : [] });
  };
}

async function seedLegacyDaily(id: string) {
  await env.DB.prepare(`INSERT INTO gsc_daily_metrics
    (project_id, data_date, search_type, clicks, impressions, ctr, position, collected_at)
    VALUES (?, '2026-11-10', 'web', 1, 5, 0.2, 4, ?)`).bind(id, now.toISOString()).run();
}

describe("GSC collection coverage and bounded history recovery", () => {
  it("plans the oldest contiguous gap, without crossing the refresh window or exceeding seven days", () => {
    expect(datesInPeriod(history).length).toBe(56);
    expect(planRecoveryWindow(history, refresh, new Set())).toEqual({ startDate: "2026-09-30", endDate: "2026-10-06" });
    expect(planRecoveryWindow(history, refresh, new Set(["2026-09-30", "2026-10-02"]))).toEqual({ startDate: "2026-10-01", endDate: "2026-10-01" });
    expect(planRecoveryWindow(history, refresh, new Set(datesInPeriod(history)))).toBe(null);
    expect(planRecoveryWindow(refresh, refresh, new Set())).toBe(null);
  });

  it("recovers legacy data in bounded chunks and does not repeat successfully queried empty dates", async () => {
    const project = await createProject("coverage-legacy");
    await seedLegacyDaily(project.id);
    const coverage = new CollectionCoverageRepository(env.DB);
    const calls: Call[] = [];
    const options = { project, env: runtime, accessToken: "test-token", now, fetcher: fetcher(calls) };
    expect(await collectSearchAnalytics(options)).toEqual({ latestFinalDate: "2026-11-24", recordsWritten: 1 });
    expect(calls.length).toBe(13);
    expect(calls.slice(1, 7).every(call => call.startDate === refresh.startDate && call.endDate === refresh.endDate)).toBe(true);
    expect(calls.slice(7).every(call => call.startDate === "2026-09-30" && call.endDate === "2026-10-06")).toBe(true);
    expect((await coverage.listDates(project.id, project.gscProperty, history)).length).toBe(10);
    const empty = await env.DB.prepare("SELECT COUNT(*) AS n FROM gsc_daily_metrics WHERE project_id = ? AND data_date < '2026-10-07'").bind(project.id).first<{n:number}>();
    expect(empty?.n).toBe(0);
    calls.length = 0;
    await collectSearchAnalytics(options);
    expect(calls.slice(7).every(call => call.startDate === "2026-10-07" && call.endDate === "2026-10-13")).toBe(true);
  });

  it("does not mark a failed recovery window; keeps the successful refresh and retries the same gap", async () => {
    const project = await createProject("coverage-failure");
    await seedLegacyDaily(project.id);
    const coverage = new CollectionCoverageRepository(env.DB);
    const calls: Call[] = [];
    const options = { project, env: runtime, accessToken: "test-token", now };
    let failed = false;
    try { await collectSearchAnalytics({ ...options, fetcher: fetcher(calls, true) }); } catch { failed = true; }
    expect(failed).toBe(true);
    expect(await coverage.listDates(project.id, project.gscProperty, history)).toEqual(datesInPeriod(refresh));
    calls.length = 0;
    await collectSearchAnalytics({ ...options, fetcher: fetcher(calls) });
    expect(calls.slice(7).every(call => call.startDate === "2026-09-30" && call.endDate === "2026-10-06")).toBe(true);
    expect((await coverage.listDates(project.id, project.gscProperty, history)).length).toBe(10);
  });

  it("rejects an out-of-window response and isolates coverage by project and property", async () => {
    const project = await createProject("coverage-invalid");
    const other = await createProject("coverage-other");
    await seedLegacyDaily(project.id);
    const coverage = new CollectionCoverageRepository(env.DB);
    await coverage.recordWindow(other.id, other.gscProperty, history, now.toISOString());
    await coverage.recordWindow(project.id, "sc-domain:old.example.com", history, now.toISOString());
    let failed = false;
    try { await collectSearchAnalytics({ project, env: runtime, accessToken: "test-token", now, fetcher: fetcher([], false, true) }); } catch { failed = true; }
    expect(failed).toBe(true);
    expect(await coverage.listDates(project.id, project.gscProperty, history)).toEqual(datesInPeriod(refresh));
    expect((await coverage.listDates(other.id, other.gscProperty, history)).length).toBe(56);
  });

  it("writes historical metric rows after an outage and does not request the recovered dates again", async () => {
    const project = await createProject("coverage-outage");
    await seedLegacyDaily(project.id);
    const coverage = new CollectionCoverageRepository(env.DB);
    const calls: Call[] = [];
    // Simulate a previously recorded historical window with a seven-day gap.
    await coverage.recordWindow(project.id, project.gscProperty, { startDate: history.startDate, endDate: "2026-11-14" }, now.toISOString());
    const defaultFetch = fetcher(calls);
    const historicalFetch: typeof fetch = async (input, init) => {
      const request = JSON.parse(String(init?.body)) as Call;
      if (request.startDate === "2026-11-15" && request.endDate === "2026-11-21") {
        calls.push(request);
        const keys: Record<string, string> = { date: "2026-11-19", query: "json formatter", page: `${project.baseUrl}/json`, country: "usa", device: "DESKTOP" };
        return Response.json({ rows: [{ keys: request.dimensions.map(dimension => keys[dimension]), clicks: 2, impressions: 8, ctr: 0.25, position: 5 }] });
      }
      return defaultFetch(input, init);
    };
    const options = { project, env: runtime, accessToken: "test-token", now, fetcher: historicalFetch };
    expect(await collectSearchAnalytics(options)).toEqual({ latestFinalDate: "2026-11-24", recordsWritten: 7 });
    const row = await env.DB.prepare("SELECT query, page, clicks FROM gsc_query_page_metrics WHERE project_id = ? AND data_date = ?")
      .bind(project.id, "2026-11-19").first<{query:string;page:string;clicks:number}>();
    expect({ ...row }).toEqual({ query: "json formatter", page: `${project.baseUrl}/json`, clicks: 2 });
    expect((await coverage.listDates(project.id, project.gscProperty, history)).length).toBe(56);
    calls.length = 0;
    await collectSearchAnalytics(options);
    expect(calls.length).toBe(7);
  });

  it("records the initial full window and subsequently only refreshes recent dates", async () => {
    const project = await createProject("coverage-initial");
    const calls: Call[] = [];
    const coverage = new CollectionCoverageRepository(env.DB);
    const options = { project, env: runtime, accessToken: "test-token", now, fetcher: fetcher(calls) };
    await collectSearchAnalytics(options);
    expect((await coverage.listDates(project.id, project.gscProperty, history)).length).toBe(56);
    calls.length = 0;
    await collectSearchAnalytics(options);
    expect(calls.length).toBe(7);
    const report = await buildProjectHealth(project, runtime, async () => Response.json({ error: "invalid_grant" }, { status: 400 }), now);
    expect(report.search.collectionCoverage.recordedDates.length).toBe(28);
    expect(report.search.collectionCoverage.datesWithoutRecordedCollection.length).toBe(0);
    expect(report.search.completeness).toBe("not_proven");
    expect(report.search.unobservedDates.length).toBe(27);
  });
});
