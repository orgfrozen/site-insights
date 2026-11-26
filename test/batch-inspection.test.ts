import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import type { SiteInsightsEnv } from "../src/env";
import { routeRequest } from "../src/http/router";
import { ProjectRepository } from "../src/projects/project-repository";
import { UrlInspectionRepository } from "../src/gsc/url-inspection-repository";

const runtime = { ...env, DB: env.DB, ADMIN_API_TOKEN: "test-admin", READ_API_TOKEN: "test-read",
  GOOGLE_CLIENT_ID: "test-client", GOOGLE_CLIENT_SECRET: "test-secret", GOOGLE_REFRESH_TOKEN: "test-refresh" } as SiteInsightsEnv;
async function create(id: string, property?: string) {
  const domain = `${id}.example.com`;
  return new ProjectRepository(env.DB).createProject({ id, name: id, domain, baseUrl: `https://${domain}`,
    timezone: "Asia/Shanghai", gscProperty: property ?? `sc-domain:${domain}`, gaProperty: null,
    cloudflareZoneId: null, robotsUrl: `https://${domain}/robots.txt`, sitemapUrls: [`https://${domain}/sitemap.xml`],
    primaryLanguage: "en", languages: ["en"], canonicalHost: domain, includeWww: false });
}
function request(id: string, urls: unknown, fetcher: typeof fetch, method = "POST", token = "test-admin") {
  const endpoint = new URL(`https://worker.example.com/v1/admin/projects/${id}/url-inspection`);
  if (method === "GET") for (const url of urls as string[]) endpoint.searchParams.append("url", url);
  return routeRequest(new Request(endpoint, { method, headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    ...(method === "POST" ? { body: JSON.stringify({ urls }) } : {}) }), runtime, {} as ExecutionContext, fetcher);
}
const noFetch: typeof fetch = async () => { throw new Error("unexpected_google_call"); };
function google(statuses: number[], calls: string[]): typeof fetch {
  return async (input, init) => {
    if (String(input) === "https://oauth2.googleapis.com/token") {
      calls.push("oauth");
      return Response.json({ access_token: "test-access", expires_in: 3600 });
    }
    const { inspectionUrl } = JSON.parse(String(init?.body));
    calls.push(inspectionUrl);
    const status = statuses.shift() ?? 200;
    if (status !== 200) return Response.json({ error: { message: "test-secret" } }, { status });
    return Response.json({ inspectionResult: { indexStatusResult: { verdict: "PASS", coverageState: "Submitted and indexed", googleCanonical: inspectionUrl, userCanonical: inspectionUrl } } });
  };
}

describe("targeted URL Inspection", () => {
  it("collects non-core URLs, persists property-attributed snapshots, and reads without Google", async () => {
    const project = await create("batch-a");
    const urls = [`${project.baseUrl}/json`, `${project.baseUrl}/yaml`];
    const calls: string[] = [];
    const response = await request(project.id, urls, google([200, 200], calls));
    const body = await response.json() as any;
    expect(response.status).toBe(200);
    expect(body.status).toBe("succeeded");
    expect(calls).toEqual(["oauth", ...urls]);
    expect(body.results.map((item: any) => item.googleCanonical)).toEqual(urls);
    const cached = await (await request(project.id, urls, noFetch, "GET")).json() as any;
    expect(cached.results.map((item: any) => item.status)).toEqual(["stored", "stored"]);
    expect(cached.results[0].inspectedAt).toBe(body.results[0].inspectedAt);
    for (const table of ["project_core_urls", "collection_runs"]) {
      const row = await env.DB.prepare(`SELECT COUNT(*) AS count FROM ${table} WHERE project_id = ?`).bind(project.id).first<{count: number}>();
      expect(row?.count).toBe(0);
    }
  });
  it("stops after quota failure and retains successful evidence", async () => {
    const project = await create("batch-b");
    const urls = [1, 2, 3].map(i => `${project.baseUrl}/${i}`);
    const calls: string[] = [];
    const body = await (await request(project.id, urls, google([200, 429], calls))).json() as any;
    expect(body.status).toBe("partial");
    expect([body.succeeded, body.failed, body.skipped]).toEqual([1, 1, 1]);
    expect(body.results[1].httpStatus).toBe(429);
    expect(body.results[2].status).toBe("skipped");
    expect(calls).toEqual(["oauth", ...urls.slice(0, 2)]);
    expect(JSON.stringify(body).includes("test-secret")).toBe(false);
    const cached = await (await request(project.id, urls, noFetch, "GET")).json() as any;
    expect(cached.results.map((item: any) => item.status)).toEqual(["stored", "missing", "missing"]);
  });
  it("rejects invalid, duplicate, cross-project, and oversized batches before OAuth", async () => {
    const project = await create("batch-c", "https://batch-c.example.com/docs/");
    for (const urls of [[], ["https://other.example.com/docs/a"], [`${project.baseUrl}/other`],
      [`${project.baseUrl}/docs/a#fragment`], [`${project.baseUrl}/docs/a`, `${project.baseUrl}/docs/a`],
      Array.from({length: 21}, (_, i) => `${project.baseUrl}/docs/${i}`)]) {
      expect((await request(project.id, urls, noFetch)).status).toBe(400);
    }
  });
  it("ignores unattributed and different-property snapshots and returns the latest matching result", async () => {
    const project = await create("batch-d");
    const url = `${project.baseUrl}/json`;
    const repo = new UrlInspectionRepository(env.DB);
    const result = { indexStatusResult: { verdict: "PASS" } };
    await repo.saveSnapshot(project.id, url, "2026-11-20T00:00:00Z", result, project.gscProperty);
    await repo.saveSnapshot(project.id, url, "2026-11-21T00:00:00Z", result, project.gscProperty);
    await repo.saveSnapshot(project.id, url, "2026-11-22T00:00:00Z", result, `https://${project.domain}/`);
    await repo.saveSnapshot(project.id, url, "2026-11-23T00:00:00Z", result);
    const body = await (await request(project.id, [url], noFetch, "GET")).json() as any;
    expect(body.results[0].inspectedAt).toBe("2026-11-21T00:00:00Z");
  });
  it("requires admin privileges and reports sanitized OAuth failures", async () => {
    const project = await create("batch-e");
    const urls = [`${project.baseUrl}/json`];
    expect((await request(project.id, urls, noFetch, "POST", "test-read")).status).toBe(403);
    expect((await request(project.id, urls, noFetch, "GET", "test-read")).status).toBe(403);
    expect((await request("missing-batch", urls, noFetch)).status).toBe(404);
    const response = await request(project.id, urls, async () => Response.json({ error: "invalid_grant", error_description: "test-refresh" }, { status: 400 }));
    expect(response.status).toBe(503);
    const body = await response.json() as any;
    expect(body.error).toBe("google_oauth_invalid_grant");
    expect(JSON.stringify(body).includes("test-refresh")).toBe(false);
  });
  it("continues after individual non-quota errors and does not save failed evidence", async () => {
    const project = await create("batch-f");
    const urls = [1, 2, 3].map(i => `${project.baseUrl}/${i}`);
    const calls: string[] = [];
    const body = await (await request(project.id, urls, google([500, 400, 200], calls))).json() as any;
    expect(body.status).toBe("partial");
    expect([body.succeeded, body.failed, body.skipped]).toEqual([1, 2, 0]);
    expect(calls).toEqual(["oauth", ...urls]);
    const cached = await (await request(project.id, urls, noFetch, "GET")).json() as any;
    expect(cached.results.map((item: any) => item.status)).toEqual(["missing", "missing", "stored"]);
  });
  it("rejects successful HTTP responses without an index status", async () => {
    const project = await create("batch-g");
    const url = `${project.baseUrl}/json`;
    const fetcher: typeof fetch = async input => String(input) === "https://oauth2.googleapis.com/token"
      ? Response.json({ access_token: "test-access", expires_in: 3600 })
      : Response.json({ inspectionResult: {} });
    const body = await (await request(project.id, [url], fetcher)).json() as any;
    expect(body.status).toBe("failed");
    expect(body.results[0].errorCode).toBe("gsc_url_inspection_invalid_response");
    const cached = await (await request(project.id, [url], noFetch, "GET")).json() as any;
    expect(cached.results[0].status).toBe("missing");
  });

});
