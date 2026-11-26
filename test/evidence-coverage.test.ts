import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { CollectionCoverageRepository } from "../src/gsc/collection-coverage";
import { formatSearchConsoleDate, periodEndingOn, subtractDays } from "../src/gsc/dates";
import type { SiteInsightsEnv } from "../src/env";
import { routeRequest } from "../src/http/router";
import { ProjectRepository } from "../src/projects/project-repository";
import type { Project } from "../src/domain/types";
import { buildEvidenceCoverage } from "../src/reporting/evidence-coverage";
import { exportGscMetrics } from "../src/reporting/gsc-export";

const now = new Date("2026-11-26T20:00:00Z");
const window = periodEndingOn("2026-11-23", 28);
const stamp = "2026-11-26T19:00:00Z";
const prior = "2026-11-25T19:00:00Z";
const runtime = { ...env, DB: env.DB, ADMIN_API_TOKEN: "test-admin-token", READ_API_TOKEN: "test-read-token" } as SiteInsightsEnv;
const noFetch: typeof fetch = async () => { throw new Error("unexpected_google_request"); };

async function create(id: string) {
  const domain = `${id}.example.com`;
  return new ProjectRepository(env.DB).createProject({ id, name: id, domain, baseUrl: `https://${domain}`,
    timezone: "Asia/Shanghai", gscProperty: `sc-domain:${domain}`, gaProperty: null, cloudflareZoneId: null,
    robotsUrl: `https://${domain}/robots.txt`, sitemapUrls: [`https://${domain}/sitemap.xml`],
    primaryLanguage: "en", languages: ["en"], canonicalHost: domain, includeWww: false });
}
function coverage(project: Project, period = window, collectedAt = stamp, property = project.gscProperty) {
  return new CollectionCoverageRepository(env.DB).recordWindow(project.id, property, period, collectedAt);
}
async function seed(project: Project, date: string, collectedAt: string, name: string) {
  const page = `${project.baseUrl}/${name}`;
  await env.DB.prepare(`INSERT INTO gsc_page_metrics (project_id,data_date,search_type,page,clicks,impressions,ctr,position,collected_at)
    VALUES (?,?,'web',?,1,2,0.5,3,?)`).bind(project.id, date, page, collectedAt).run();
  await env.DB.prepare(`INSERT INTO gsc_query_page_metrics (project_id,data_date,search_type,query,page,clicks,impressions,ctr,position,collected_at)
    VALUES (?,?,'web',?,?,1,2,0.5,3,?)`).bind(project.id, date, name, page, collectedAt).run();
}
function manifest(project: Project, params = "") {
  return buildEvidenceCoverage(new Request(`https://site-insights.test/gsc-evidence${params}`), project, env.DB, now);
}
function exportRows(project: Project, params: Record<string, string> = {}) {
  const query = new URLSearchParams({ dataset: "query_page", ...window, coverage: "matched", ...params });
  return exportGscMetrics(new Request(`https://site-insights.test/gsc-export?${query}`), project, env.DB, now);
}
function call(path: string, token: string, method = "GET", body?: unknown) {
  return routeRequest(new Request(`https://site-insights.test/v1/${path}`, { method,
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }), runtime, {} as ExecutionContext, noFetch);
}

describe("migration evidence coverage handoff", () => {
  it("reports a recent 28-day covered window without claiming complete Google data", async () => {
    const project = await create("manifest-full");
    await coverage(project);
    await seed(project, window.endDate, stamp, "matched");
    const response = await manifest(project);
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    const result = await response.json() as any;
    expect(result.window).toEqual(window);
    expect(result.latestCoveredDate).toBe(window.endDate);
    expect(result.days.length).toBe(28);
    expect(result.missingDates).toEqual([]);
    expect(result.status).toBe("covered_window");
    expect(result.completeness).toBe("not_proven");
    expect(result.consistency).toBe("live_not_snapshot");
    expect(result.datasets).toEqual([
      { dataset: "page", storedRows: 1, matchedRows: 1, excludedRows: 0 },
      { dataset: "query_page", storedRows: 1, matchedRows: 1, excludedRows: 0 },
    ]);
  });
  it("detects missing dates, unmatched old or partially refreshed rows, and wrong-property coverage", async () => {
    const project = await create("manifest-gaps");
    const other = await create("manifest-other");
    await coverage(project, { startDate: window.endDate, endDate: window.endDate });
    await coverage(project, window, prior, "sc-domain:old.example.com");
    await coverage(other);
    await seed(project, window.endDate, stamp, "matched");
    await seed(project, window.endDate, prior, "stale");
    await seed(project, window.startDate, prior, "wrong-property");
    await seed(other, window.endDate, stamp, "other-project");
    const result = await (await manifest(project)).json() as any;
    expect(result.status).toBe("needs_review");
    expect(result.missingDates.length).toBe(27);
    expect(result.issues).toEqual(["missing_coverage_dates", "unmatched_stored_rows"]);
    expect(result.datasets.map((d: any) => [d.storedRows, d.matchedRows, d.excludedRows])).toEqual([[3,1,2],[3,1,2]]);
    const strict = await (await exportRows(project)).json() as any;
    expect(strict.rows.map((r: any) => r.query)).toEqual(["matched"]);
    const pages = await (await exportRows(project, { dataset: "page" })).json() as any;
    expect(pages.rows.map((r: any) => r.page)).toEqual([`${project.baseUrl}/matched`]);
    const raw = await (await exportGscMetrics(new Request(`https://site-insights.test/gsc-export?${new URLSearchParams({ dataset: "query_page", ...window })}`), project, env.DB, now)).json() as any;
    expect(raw.rows.length).toBe(3);
  });
  it("keeps matched pagination scoped and rejects mismatched mode or invalid coverage parameters", async () => {
    const project = await create("manifest-pages");
    await coverage(project);
    for (const name of ["a", "b", "c"]) await seed(project, window.endDate, stamp, name);
    await seed(project, window.endDate, prior, "aa-excluded");
    const first = await (await exportRows(project, { limit: "1" })).json() as any;
    expect(first.rows.map((r: any) => r.query)).toEqual(["a"]);
    expect(first.coverage).toBe("matched");
    const second = await (await exportRows(project, { cursor: first.nextCursor })).json() as any;
    expect(second.rows.map((r: any) => r.query)).toEqual(["b", "c"]);
    expect(second.nextCursor).toBe(null);
    const rawCursor = new Request(`https://site-insights.test/gsc-export?${new URLSearchParams({ dataset: "query_page", ...window, cursor: first.nextCursor })}`);
    expect((await exportGscMetrics(rawCursor, project, env.DB, now)).status).toBe(400);
    expect((await exportRows(project, { coverage: "all" })).status).toBe(400);
  });
  it("reports unknown, empty and stale windows without manufacturing zero traffic", async () => {
    const project = await create("manifest-empty");
    const empty = await (await manifest(project)).json() as any;
    expect(empty.status).toBe("not_collected");
    expect(empty.window).toBe(null);
    expect(empty.datasets).toBe(null);
    await coverage(project, periodEndingOn("2026-10-25", 28));
    const result = await (await manifest(project)).json() as any;
    expect(result.status).toBe("needs_review");
    expect(result.issues).toEqual(["stale_window", "missing_metric_rows"]);
    const requested = await (await manifest(project, "?endDate=2026-11-23")).json() as any;
    expect(requested.missingDates.length).toBe(28);
    expect(requested.window).toEqual(window);
    for (const query of ["?endDate=2026-02-30", "?endDate=2026-11-27", "?endDate=2026-10-25&endDate=2026-11-23", "?unknown=x"]) {
      expect((await manifest(project, query)).status).toBe(400);
    }
  });
  it("exposes only authorized read routes without contacting Google", async () => {
    const project = await create("manifest-auth");
    const other = await create("manifest-auth-other");
    const date = subtractDays(formatSearchConsoleDate(new Date()), 3);
    await coverage(project, periodEndingOn(date, 28), new Date().toISOString());
    const issued = await call(`admin/projects/${project.id}/read-tokens`, "test-admin-token", "POST", { label: "evidence" });
    expect(issued.status).toBe(201);
    const { token } = await issued.json() as { token: string };
    const path = `projects/${project.id}/gsc-evidence`;
    expect((await call(path, token)).status).toBe(200);
    expect((await call(path, token, "POST")).status).toBe(405);
    expect((await call(`projects/${other.id}/gsc-evidence`, token)).status).toBe(401);
    expect((await call(path, "test-read-token")).status).toBe(401);
    expect((await call(`admin/${path}`, token)).status).toBe(403);
    expect((await call(`admin/${path}`, "test-admin-token")).status).toBe(200);
  });
});
