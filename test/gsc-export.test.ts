import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { ProjectRepository } from "../src/projects/project-repository";
import { exportGscMetrics } from "../src/reporting/gsc-export";
import { routeRequest } from "../src/http/router";
import type { SiteInsightsEnv } from "../src/env";
import type { Project } from "../src/domain/types";

const now = new Date("2026-11-26T12:00:00Z");
const runtime = { ...env, DB: env.DB, ADMIN_API_TOKEN: "test-admin-token", READ_API_TOKEN: "test-read-token" } as SiteInsightsEnv;
const base = "https://site-insights.test/v1/admin/projects/";
const window = { startDate: "2026-10-27", endDate: "2026-11-23" };
async function createProject(id: string) {
  const domain = `${id}.example.com`;
  return new ProjectRepository(env.DB).createProject({
    id, name: id, domain, baseUrl: `https://${domain}`, timezone: "Asia/Shanghai",
    gscProperty: `sc-domain:${domain}`, gaProperty: null, cloudflareZoneId: null,
    robotsUrl: `https://${domain}/robots.txt`, sitemapUrls: [`https://${domain}/sitemap.xml`],
    primaryLanguage: "en", languages: ["en"], canonicalHost: domain, includeWww: false,
  });
}
function request(project: Project, params: Record<string, string> = {}, token = "test-admin-token", method = "GET") {
  return new Request(`${base}${project.id}/gsc-export?${new URLSearchParams({ dataset: "query_page", ...window, ...params })}`, {
    method, headers: { authorization: `Bearer ${token}` },
  });
}
async function exportRows(project: Project, params: Record<string, string> = {}) {
  return exportGscMetrics(request(project, params), project, env.DB, now);
}
async function seedPair(project: Project, date: string, query: string, page: string, type = "web") {
  await env.DB.prepare(`INSERT INTO gsc_query_page_metrics
    (project_id, data_date, search_type, query, page, clicks, impressions, ctr, position, collected_at)
    VALUES (?, ?, ?, ?, ?, 2, 10, 0.2, 4.5, ?)`)
    .bind(project.id, date, type, query, page, now.toISOString()).run();
}
interface ExportResult {
  rows: Array<{dataDate: string; query?: string; page?: string; clicks: number; impressions: number; ctr: number; position: number; collectedAt: string}>;
  nextCursor: string | null;
  completeness: string;
  consistency: string;
  dimensions: string[];
  requestedDataState: string;
}
async function body(response: Response): Promise<ExportResult> {
  expect(response.status).toBe(200);
  return response.json() as Promise<ExportResult>;
}

describe("stored GSC metric export", () => {
  it("paginates all matching primary keys including ties and Unicode, without popularity truncation", async () => {
    const project = await createProject("export-paging");
    const other = await createProject("export-other");
    for (const date of ["2026-10-27", "2026-11-23"]) {
      for (let i = 0; i < 31; i++) {
        await seedPair(project, date, i < 29 ? "同一关键词" : "搜索", `${project.baseUrl}/${String(i).padStart(2, "0")}`);
      }
    }
    await seedPair(other, "2026-10-27", "other", `${other.baseUrl}/a`);
    await seedPair(project, "2026-10-26", "outside", `${project.baseUrl}/outside`);
    await seedPair(project, "2026-11-24", "outside", `${project.baseUrl}/outside`);
    await seedPair(project, "2026-11-23", "image", `${project.baseUrl}/image`, "image");
    let cursor: string | null = null;
    const rows: ExportResult["rows"] = [];
    for (let i = 0; i < 20; i++) {
      const result = await body(await exportRows(project, { limit: "7", ...(cursor ? { cursor } : {}) }));
      rows.push(...result.rows);
      cursor = result.nextCursor;
      if (!cursor) break;
    }
    expect(cursor).toBe(null);
    expect(rows.length).toBe(62);
    expect(new Set(rows.map(row => JSON.stringify([row.dataDate, row.query, row.page]))).size).toBe(62);
    expect(rows[0].dataDate).toBe("2026-10-27");
    expect(rows.at(-1)?.dataDate).toBe("2026-11-23");
    expect(rows.every(row => row.page?.startsWith(project.baseUrl) && row.ctr === 0.2 && row.collectedAt === now.toISOString())).toBe(true);
  });

  it("exports six datasets without aggregation and exposes the evidence limitations", async () => {
    const project = await createProject("export-datasets");
    for (const [dataset, keys] of [["daily", []], ["query", ["query"]], ["page", ["page"]], ["query_page", ["query", "page"]], ["country", ["country"]], ["device", ["device"]]] as const) {
      await env.DB.prepare(`INSERT INTO gsc_${dataset}_metrics (project_id,data_date,search_type,${keys.length ? keys.join(",") + "," : ""}clicks,impressions,ctr,position,collected_at)
        VALUES (?,?,'web',${keys.map(() => "?,").join("")}2,10,0.2,4.5,?)`)
        .bind(project.id, window.endDate, ...keys.map(key => key === "page" ? `${project.baseUrl}/a` : `test-${key}`), now.toISOString()).run();
      const response = await exportRows(project, { dataset });
      expect(response.headers.get("cache-control")).toBe("no-store");
      const result = await body(response);
      expect(result.dimensions).toEqual(["date", ...keys]);
      expect(result.rows.length).toBe(1);
      expect(result.rows[0].clicks).toBe(2);
      expect(result.rows[0].position).toBe(4.5);
      expect(result.nextCursor).toBe(null);
      expect(result.completeness).toBe("not_proven");
      expect(result.consistency).toBe("live_not_snapshot");
      expect(result.requestedDataState).toBe("final");
    }
  });

  it("filters exact pages and queries and rejects cursors from another scope", async () => {
    const project = await createProject("export-filter");
    const other = await createProject("export-filter-other");
    const page = `${project.baseUrl}/a?x=1&y=2`;
    const query = "a' OR 1=1 -- 中文";
    await seedPair(project, window.startDate, query, page);
    await seedPair(project, window.endDate, query, page);
    await seedPair(project, window.startDate, "another", page);
    await seedPair(project, window.startDate, query, `${page}3`);
    const result = await body(await exportRows(project, { page, query, limit: "1" }));
    expect(result.rows.length).toBe(1);
    expect(result.rows[0].query).toBe(query);
    expect(result.rows[0].page).toBe(page);
    const cursor = result.nextCursor!;
    expect(typeof cursor).toBe("string");
    const second = await body(await exportRows(project, { page, query, limit: "2", cursor }));
    expect(second.rows.length).toBe(1);
    expect(second.rows[0].dataDate).toBe(window.endDate);
    expect(second.nextCursor).toBe(null);
    const incompatible: Record<string, string>[] = [{ cursor }, { page, query, cursor, startDate: "2026-10-26" }, { page, query, cursor, dataset: "page" }];
    for (const params of incompatible) {
      expect((await exportRows(project, params)).status).toBe(400);
    }
    expect((await exportRows(other, { page, query, cursor })).status).toBe(400);
  });

  it("rejects invalid dates, dimensions, limits, duplicate/unknown parameters and cursors", async () => {
    const project = await createProject("export-invalid");
    const invalidCases: Record<string, string>[] = [{ dataset: "__proto__" }, { dataset: "daily", page: "x" }, { startDate: "2026-02-30" }, { startDate: "2026-11-24" }, { startDate: "2026-01-01" }, { endDate: "2026-11-27" }, { limit: "0" }, { limit: "501" }, { limit: "1.5" }, { cursor: "garbage" }, { query: "" }, { unknown: "x" }];
    for (const params of invalidCases) {
      expect((await exportRows(project, params)).status).toBe(400);
    }
    const duplicate = new Request(`${request(project).url}&dataset=daily`);
    expect((await exportGscMetrics(duplicate, project, env.DB, now)).status).toBe(400);
    const empty = await body(await exportRows(project));
    expect(empty.rows).toEqual([]);
    expect(empty.nextCursor).toBe(null);
    expect(empty.completeness).toBe("not_proven");
  });

  it("requires admin auth and does not contact Google or dispatch Tasks", async () => {
    const project = await createProject("export-auth");
    const call = (req: Request) => routeRequest(req, runtime, {} as ExecutionContext, async () => { throw new Error("unexpected_fetch"); });
    // Route uses the real clock; use historical dates for a portable test.
    const params = { startDate: "2025-01-01", endDate: "2025-01-28" };
    expect((await call(request(project, params, ""))).status).toBe(401);
    expect((await call(request(project, params, "test-read-token"))).status).toBe(403);
    expect((await call(request(project, params, "test-admin-token", "POST"))).status).toBe(405);
    expect((await call(new Request(request(project, params).url.replace(project.id, "missing-export"), { headers: { authorization: "Bearer test-admin-token" } }))).status).toBe(404);
    expect((await call(request(project, params))).status).toBe(200);
    const count = await env.DB.prepare("SELECT COUNT(*) AS count FROM collection_runs WHERE project_id = ?").bind(project.id).first<{count: number}>();
    expect(count?.count).toBe(0);
  });
});
