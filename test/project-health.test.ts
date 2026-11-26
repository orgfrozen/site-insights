import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { ProjectRepository } from "../src/projects/project-repository";
import { buildProjectHealth } from "../src/reporting/project-health";
import { routeRequest } from "../src/http/router";
import type { SiteInsightsEnv } from "../src/env";

const now = new Date("2026-11-26T12:00:00Z");
const runtime = { ...env, DB: env.DB, GOOGLE_CLIENT_ID: "test-client", GOOGLE_CLIENT_SECRET: "test-secret", GOOGLE_REFRESH_TOKEN: "test-refresh", ADMIN_API_TOKEN: "test-admin-token", READ_API_TOKEN: "test-read-token" } as SiteInsightsEnv;
async function createProject(id: string) {
  const domain = `${id}.example.com`;
  return new ProjectRepository(env.DB).createProject({
    id, name: id, domain, baseUrl: `https://${domain}`, timezone: "Asia/Shanghai",
    gscProperty: `sc-domain:${domain}`, gaProperty: null, cloudflareZoneId: null,
    robotsUrl: `https://${domain}/robots.txt`, sitemapUrls: [`https://${domain}/sitemap.xml`],
    primaryLanguage: "en", languages: ["en"], canonicalHost: domain, includeWww: false,
  });
}

function googleFetch(dates: string[], status = 200): typeof fetch {
  return async (input, init) => {
    if (String(input) === "https://oauth2.googleapis.com/token") {
      return Response.json({ access_token: "test-access", expires_in: 3600 });
    }
    expect(String(input)).toMatch(/searchAnalytics\/query$/);
    const body = JSON.parse(String(init?.body));
    expect(body.dataState).toBe("final");
    expect(body.dimensions).toEqual(["date"]);
    return status === 200 ? Response.json({ rows: dates.map(date => ({ keys: [date], clicks: 1, impressions: 3, ctr: 1 / 3, position: 5 })) }) :
      Response.json({ error: { status: "PERMISSION_DENIED", message: "test-secret" } }, { status });
  };
}

async function seedDaily(id: string, date: string) {
  await env.DB.prepare(`INSERT INTO gsc_daily_metrics
    (project_id, data_date, search_type, clicks, impressions, ctr, position, collected_at)
    VALUES (?, ?, 'web', 1, 3, 0.3, 5, ?)`).bind(id, date, now.toISOString()).run();
}

describe("project evidence health", () => {
  it("compares observed remote dates with project-local rows without treating unknown days as zero", async () => {
    const project = await createProject("health-a");
    await createProject("health-other");
    await seedDaily(project.id, "2026-11-23");
    await seedDaily("health-other", "2026-11-24");
    const report = await buildProjectHealth(project, runtime, googleFetch(["2026-11-24", "2026-11-23"]), now);
    expect(report.search.window.endDate).toBe("2026-11-24");
    expect(report.search.missingObservedDates).toEqual(["2026-11-24"]);
    expect(report.search.unobservedDates.length).toBe(26);
    expect(report.search.datasets[0].rows).toBe(1);
    expect(report.search.completeness).toBe("not_proven");
    expect(report.issues.includes("missing_observed_daily_dates")).toBe(true);
    expect(report.inspection.configured).toBe(0);
  });

  it("distinguishes successful empty Google results from property permission failures", async () => {
    const project = await createProject("health-b");
    await seedDaily(project.id, "2026-11-10");
    const empty = await buildProjectHealth(project, runtime, googleFetch([]), now);
    expect(empty.google).toEqual({ status: "ok", latestObservedFinalDate: null });
    expect(empty.search.anchor).toBe("stored");
    expect(empty.issues.includes("no_recent_final_date_rows")).toBe(true);
    const denied = await buildProjectHealth(project, runtime, googleFetch([], 403), now);
    expect(denied.google).toEqual({ status: "failed", stage: "search_analytics", errorCode: "gsc_search_analytics_http_error", httpStatus: 403 });
    expect(denied.search.anchor).toBe("stored");
    expect(JSON.stringify(denied).includes("test-secret")).toBe(false);
  });

  it("reports OAuth failure separately and never calls Search Analytics", async () => {
    const project = await createProject("health-c");
    const report = await buildProjectHealth(project, runtime, async input => {
      expect(String(input)).toBe("https://oauth2.googleapis.com/token");
      return Response.json({ error: "invalid_grant", error_description: "test-refresh" }, { status: 400 });
    }, now);
    expect(report.google).toEqual({ status: "failed", stage: "oauth", errorCode: "google_oauth_invalid_grant", httpStatus: 400 });
    expect(report.search.anchor).toBe("calendar");
    expect(JSON.stringify(report).includes("test-refresh")).toBe(false);
  });

  it("counts only enabled inspection targets and distinguishes stale or missing snapshots", async () => {
    const project = await createProject("health-d");
    for (const [suffix, enabled] of [["fresh", 1], ["stale", 1], ["missing", 1], ["disabled", 0]] as const) {
      const url = `${project.baseUrl}/${suffix}`;
      await env.DB.prepare(`INSERT INTO project_core_urls (project_id,url,enabled,inspection_enabled,created_at,updated_at) VALUES (?,?,?,1,?,?)`)
        .bind(project.id, url, enabled, now.toISOString(), now.toISOString()).run();
      if (suffix !== "missing") {
        await env.DB.prepare(`INSERT INTO url_inspections (project_id,url,inspected_at,raw_json) VALUES (?,?,?,'{}')`)
          .bind(project.id, url, suffix === "stale" ? "2026-11-01T00:00:00Z" : "2026-11-25T00:00:00Z").run();
      }
    }
    const report = await buildProjectHealth(project, runtime, googleFetch([]), now);
    expect(report.inspection).toEqual({ configured: 3, inspected: 2, fresh: 1, freshnessDays: 14 });
    expect(report.issues.includes("inspection_coverage_incomplete")).toBe(true);
  });

  it("requires admin auth, rejects mutation methods and handles unknown projects", async () => {
    const project = await createProject("health-e");
    const base = "https://site-insights.test/v1/admin/projects/";
    const request = (id: string, token: string, method = "GET") => routeRequest(new Request(`${base}${id}/health`, {
      method, headers: { authorization: `Bearer ${token}` },
    }), runtime, {} as ExecutionContext, googleFetch([]));
    expect((await request(project.id, "test-read-token")).status).toBe(403);
    expect((await request(project.id, "test-admin-token", "POST")).status).toBe(405);
    expect((await request("missing", "test-admin-token")).status).toBe(404);
    const response = await request(project.id, "test-admin-token");
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect((await response.json() as { project: { id: string } }).project.id).toBe(project.id);
    const runs = await env.DB.prepare("SELECT COUNT(*) AS count FROM collection_runs WHERE project_id = ?").bind(project.id).first<{ count: number }>();
    expect(runs?.count).toBe(0);
  });
});
