import type { Project } from "../domain/types";
import type { SiteInsightsEnv } from "../env";
import { getGoogleConnection } from "../google/google-connection";
import { GoogleOAuthError, refreshGoogleAccessToken } from "../google/oauth";
import { jsonResponse } from "../http/response";
import { GscUrlInspectionError, inspectUrl, type UrlInspectionResult } from "./url-inspection-client";
import { UrlInspectionRepository } from "./url-inspection-repository";

const MAX_URLS = 20;
const MAX_URL_LENGTH = 2048;
const REQUEST_TIMEOUT_MS = 10_000;

function parseUrls(raw: unknown, project: Project): string[] | null {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > MAX_URLS) return null;
  const urls = new Set<string>();
  for (const item of raw) {
    if (typeof item !== "string" || item.length > MAX_URL_LENGTH || item !== item.trim()) return null;
    try {
      const url = new URL(item);
      if (url.protocol !== "https:" || url.hostname !== project.canonicalHost.toLowerCase() ||
        url.username || url.password || url.port || item.includes("#")) return null;
      const property = project.gscProperty;
      if (property.startsWith("sc-domain:")) {
        const domain = property.slice("sc-domain:".length).toLowerCase();
        if (!domain || (url.hostname !== domain && !url.hostname.endsWith(`.${domain}`))) return null;
      } else {
        const prefix = new URL(property);
        // URL-prefix properties include only URLs with the configured literal prefix.
        if (url.origin !== prefix.origin || !url.href.startsWith(prefix.href)) return null;
      }
      if (urls.has(url.href)) return null;
      urls.add(url.href);
    } catch { return null; }
  }
  return [...urls];
}

function textOrNull(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function evidence(result: UrlInspectionResult) {
  const index = result.indexStatusResult ?? {};
  return {
    verdict: textOrNull(index.verdict), coverageState: textOrNull(index.coverageState),
    indexingState: textOrNull(index.indexingState), robotsTxtState: textOrNull(index.robotsTxtState),
    pageFetchState: textOrNull(index.pageFetchState), googleCanonical: textOrNull(index.googleCanonical),
    userCanonical: textOrNull(index.userCanonical), lastCrawlTime: textOrNull(index.lastCrawlTime),
    crawledAs: textOrNull(index.crawledAs),
  };
}
type Evidence = ReturnType<typeof evidence>;
type StoredEvidence = Evidence & { inspectedAt: string };
type BatchItem =
  | ({ url: string; status: "succeeded" } & StoredEvidence)
  | { url: string; status: "failed"; errorCode: string; httpStatus?: number }
  | { url: string; status: "skipped"; errorCode: "batch_stopped" };

export async function handleBatchInspection(request: Request, project: Project, env: SiteInsightsEnv, fetcher: typeof fetch): Promise<Response> {
  let raw: unknown;
  if (request.method === "GET") {
    const params = new URL(request.url).searchParams;
    if ([...params.keys()].some(key => key !== "url")) return jsonResponse({ error: "invalid_inspection_urls" }, 400);
    raw = params.getAll("url");
  } else {
    try {
      const body = await request.json() as { urls?: unknown } | null;
      raw = body?.urls;
    } catch { return jsonResponse({ error: "invalid_request_body" }, 400); }
  }
  const urls = parseUrls(raw, project);
  if (!urls) return jsonResponse({ error: "invalid_inspection_urls", maxUrls: MAX_URLS }, 400);
  const scope = { projectId: project.id, gscProperty: project.gscProperty };
  if (request.method === "GET") {
    const results = [];
    for (const url of urls) {
      const snapshot = await env.DB.prepare(`SELECT inspected_at AS inspectedAt, verdict,
        coverage_state AS coverageState, indexing_state AS indexingState, robots_txt_state AS robotsTxtState,
        page_fetch_state AS pageFetchState, google_canonical AS googleCanonical, user_canonical AS userCanonical,
        last_crawl_time AS lastCrawlTime, crawled_as AS crawledAs
        FROM url_inspections WHERE project_id = ? AND gsc_property = ? AND url = ?
        ORDER BY inspected_at DESC LIMIT 1`).bind(project.id, project.gscProperty, url).first<StoredEvidence>();
      results.push(snapshot ? { url, status: "stored", ...snapshot } : { url, status: "missing" });
    }
    return jsonResponse({ ...scope, source: "stored", results });
  }
  if (project.status !== "enabled") return jsonResponse({ error: "project_disabled" }, 409);
  const timedFetch: typeof fetch = (input, init) => fetcher(input, { ...init, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
  let accessToken: string;
  try {
    accessToken = (await refreshGoogleAccessToken(getGoogleConnection(project, env), timedFetch)).accessToken;
  } catch (error) {
    return jsonResponse({ ...scope, error: error instanceof GoogleOAuthError ? error.code : "google_connection_not_configured" }, 503);
  }
  const repository = new UrlInspectionRepository(env.DB);
  const results: BatchItem[] = [];
  let stopped = false;
  for (const url of urls) {
    if (stopped) {
      results.push({ url, status: "skipped", errorCode: "batch_stopped" });
      continue;
    }
    try {
      const result = await inspectUrl(project.gscProperty, url, accessToken, timedFetch);
      if (!result.indexStatusResult) throw new GscUrlInspectionError("gsc_url_inspection_invalid_response", 502);
      const inspectedAt = new Date().toISOString();
      await repository.saveSnapshot(project.id, url, inspectedAt, result, project.gscProperty);
      results.push({ url, status: "succeeded", inspectedAt, ...evidence(result) });
    } catch (error) {
      const apiError = error instanceof GscUrlInspectionError;
      const httpStatus = apiError ? error.status : undefined;
      // Stop on quota or authorization failures; do not automatically spend more quota.
      stopped = httpStatus === 429 || httpStatus === 403 || httpStatus === 401;
      results.push({ url, status: "failed", errorCode: apiError ? error.code : "gsc_url_inspection_unexpected_error",
        ...(httpStatus !== undefined ? { httpStatus } : {}) });
    }
  }
  const succeeded = results.filter(item => item.status === "succeeded").length;
  const failed = results.filter(item => item.status === "failed").length;
  const skipped = results.length - succeeded - failed;
  return jsonResponse({ ...scope, source: "google", status: succeeded === results.length ? "succeeded" : succeeded ? "partial" : "failed",
    succeeded, failed, skipped, results });
}
