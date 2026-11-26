import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import type { SiteInsightsEnv } from "../src/env";
import { routeRequest } from "../src/http/router";
import { ProjectRepository } from "../src/projects/project-repository";
import { requireProjectReadAuth } from "../src/http/project-read-tokens";
import { formatSearchConsoleDate } from "../src/gsc/dates";

const admin = "test-admin-token";
const read = "test-read-token";
const runtime = { ...env, DB: env.DB, ADMIN_API_TOKEN: admin, READ_API_TOKEN: read } as SiteInsightsEnv;
let googleCalls = 0;
const noFetch: typeof fetch = async () => { googleCalls++; throw new Error("unexpected_google_request"); };
async function create(id: string) {
  const domain = `${id}.example.com`;
  return new ProjectRepository(env.DB).createProject({ id, name: id, domain, baseUrl: `https://${domain}`,
    timezone: "Asia/Shanghai", gscProperty: `sc-domain:${domain}`, gaProperty: null, cloudflareZoneId: null,
    robotsUrl: `https://${domain}/robots.txt`, sitemapUrls: [`https://${domain}/sitemap.xml`],
    primaryLanguage: "en", languages: ["en"], canonicalHost: domain, includeWww: false });
}
function request(path: string, token?: string, method = "GET", body?: unknown) {
  return routeRequest(new Request(`https://site-insights.test/v1/${path}`, {
    method, headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }), runtime, {} as ExecutionContext, noFetch);
}
function management(id: string) { return `admin/projects/${id}/read-tokens`; }
async function issue(id: string, body: unknown = { label: "SEO consumer" }) {
  const response = await request(management(id), admin, "POST", body);
  expect(response.status).toBe(201);
  expect(response.headers.get("cache-control")).toBe("no-store");
  return response.json() as Promise<{id: string; token: string; createdAt: string; expiresAt: string; projectId: string}>;
}
const date = formatSearchConsoleDate(new Date(Date.now() - 4 * 86_400_000));
const exportQuery = `gsc-export?dataset=page&startDate=${date}&endDate=${date}`;

describe("project read token boundaries", () => {
  it("issues independent random tokens, stores only hashes and lists metadata", async () => {
    const project = await create("token-create");
    const first = await issue(project.id);
    const second = await issue(project.id, { label: "other consumer", expiresInDays: 30 });
    expect(/^si_pr_[0-9a-f]{64}$/.test(first.token)).toBe(true);
    expect(first.token === second.token).toBe(false);
    expect(Date.parse(first.expiresAt) - Date.parse(first.createdAt)).toBe(90 * 86_400_000);
    expect(Date.parse(second.expiresAt) - Date.parse(second.createdAt)).toBe(30 * 86_400_000);
    const stored = await env.DB.prepare("SELECT token_hash FROM project_read_tokens WHERE id = ?").bind(first.id).first<{token_hash: string}>();
    const expected = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(first.token))), b => b.toString(16).padStart(2, "0")).join("");
    expect(stored?.token_hash).toBe(expected);
    const listing = await request(management(project.id), admin);
    const text = await listing.text();
    expect(text.includes(first.token) || text.includes(expected)).toBe(false);
    expect(JSON.parse(text).tokens.length).toBe(2);
  });
  it("allows only own-project reads and never calls Google or modifies data", async () => {
    const a = await create("token-scope-a");
    const b = await create("token-scope-b");
    const { token } = await issue(a.id);
    for (const p of [a, b]) {
      await env.DB.prepare(`INSERT INTO gsc_page_metrics (project_id,data_date,search_type,page,clicks,impressions,ctr,position,collected_at)
        VALUES (?,?,'web',?,1,2,0.5,3,?)`).bind(p.id, date, `${p.baseUrl}/a`, new Date().toISOString()).run();
    }
    const start = googleCalls;
    expect((await request(`projects/${a.id}/status`, token)).status).toBe(200);
    const response = await request(`projects/${a.id}/${exportQuery}`, token);
    expect(response.status).toBe(200);
    const body = await response.json() as { rows: {page: string}[] };
    expect(body.rows.map(row => row.page)).toEqual([`${a.baseUrl}/a`]);
    const cached = await request(`projects/${a.id}/url-inspection?url=${encodeURIComponent(`${a.baseUrl}/a`)}`, token);
    expect(cached.status).toBe(200);
    expect((await cached.json() as any).results[0].status).toBe("missing");
    for (const resource of ["status", exportQuery, `url-inspection?url=${encodeURIComponent(`${b.baseUrl}/a`)}`]) {
      expect((await request(`projects/${b.id}/${resource}`, token)).status).toBe(401);
    }
    expect((await request(`projects/${a.id}/url-inspection`, token, "POST", { urls: [`${a.baseUrl}/a`] })).status).toBe(405);
    expect((await request(`admin/projects/${a.id}/collect/gsc`, token, "POST")).status).toBe(403);
    expect((await request(management(a.id), token)).status).toBe(403);
    expect((await request(management(a.id), token, "POST", { label: "forbidden" })).status).toBe(403);
    expect(googleCalls).toBe(start);
  });
  it("preserves global read status access without exposing raw evidence", async () => {
    const project = await create("token-legacy");
    expect((await request(`projects/${project.id}/status`, read)).status).toBe(200);
    expect((await request(`projects/${project.id}/status`, admin)).status).toBe(200);
    expect((await request(`projects/${project.id}/${exportQuery}`, admin)).status).toBe(200);
    expect((await request(`projects/${project.id}/${exportQuery}`, read)).status).toBe(401);
    expect((await request(`projects/${project.id}/${exportQuery}`)).status).toBe(401);
    expect((await request(`projects/${project.id}/status`, "si_pr_" + "0".repeat(64))).status).toBe(401);
  });
  it("revokes individual credentials without affecting other tokens and rejects wrong project", async () => {
    const a = await create("token-revoke-a");
    const b = await create("token-revoke-b");
    const first = await issue(a.id);
    const second = await issue(a.id);
    expect((await request(`${management(b.id)}/${first.id}`, admin, "DELETE")).status).toBe(404);
    expect((await request(`projects/${a.id}/status`, first.token)).status).toBe(200);
    expect((await request(`${management(a.id)}/${first.id}`, read, "DELETE")).status).toBe(403);
    expect((await request(`${management(a.id)}/${first.id}`, admin, "DELETE")).status).toBe(200);
    expect((await request(`${management(a.id)}/${first.id}`, admin, "DELETE")).status).toBe(200);
    expect((await request(`projects/${a.id}/status`, first.token)).status).toBe(401);
    expect((await request(`projects/${a.id}/status`, second.token)).status).toBe(200);
  });
  it("rejects expired tokens at the exact boundary and after a GSC property change", async () => {
    const project = await create("token-expiry");
    const issued = await issue(project.id, { label: "expiry", expiresInDays: 1 });
    const req = new Request("https://site-insights.test/v1/projects/token-expiry/status", { headers: { authorization: `Bearer ${issued.token}` } });
    expect(await requireProjectReadAuth(req, runtime, project.id, true, new Date(Date.parse(issued.expiresAt) - 1))).toBe(null);
    expect((await requireProjectReadAuth(req, runtime, project.id, true, new Date(issued.expiresAt)))?.status).toBe(401);
    await env.DB.prepare("UPDATE projects SET gsc_property = ? WHERE id = ?").bind(`${project.baseUrl}/`, project.id).run();
    expect((await request(`projects/${project.id}/status`, issued.token)).status).toBe(401);
  });
  it("fails closed when the token store is unavailable", async () => {
    const req = new Request("https://site-insights.test/v1/projects/token-store/status", {
      headers: { authorization: "Bearer si_pr_" + "a".repeat(64) },
    });
    const unavailable = { ...runtime, DB: { prepare() { throw new Error("database unavailable"); } } as unknown as D1Database };
    const response = await requireProjectReadAuth(req, unavailable, "token-store", true);
    expect(response?.status).toBe(503);
    expect(await response?.json()).toEqual({ error: "read_token_lookup_failed" });
  });
  it("validates token requests and rejects client-supplied secrets", async () => {
    const project = await create("token-invalid");
    for (const body of [null, [], {}, { label: " " }, {label: "x".repeat(81)}, { label: "x", expiresInDays: 0 }, { label: "x", expiresInDays: 366 }, { label: "x", expiresInDays: "30" }, { label: "x", token: "chosen" }]) {
      expect((await request(management(project.id), admin, "POST", body)).status).toBe(400);
    }
    expect((await request(management(project.id), read, "POST", {label: "x"})).status).toBe(403);
    expect((await request(management(project.id), undefined, "POST", {label: "x"})).status).toBe(401);
    const count = await env.DB.prepare("SELECT COUNT(*) AS n FROM project_read_tokens WHERE project_id = ?").bind(project.id).first<{n: number}>();
    expect(count?.n).toBe(0);
  });
});
