import type { Project } from "../domain/types";
import { formatSearchConsoleDate, subtractDays } from "../gsc/dates";
import { jsonResponse } from "../http/response";
import { matchedCoverageSql } from "./evidence-coverage";

const DATASETS = {
  daily: { table: "gsc_daily_metrics", dimensions: [] },
  query: { table: "gsc_query_metrics", dimensions: ["query"] },
  page: { table: "gsc_page_metrics", dimensions: ["page"] },
  query_page: { table: "gsc_query_page_metrics", dimensions: ["query", "page"] },
  country: { table: "gsc_country_metrics", dimensions: ["country"] },
  device: { table: "gsc_device_metrics", dimensions: ["device"] },
} as const;

type Dataset = keyof typeof DATASETS;
type MetricRow = { dataDate: string; collectedAt: string; clicks: number; impressions: number; ctr: number; position: number } & Record<string, string | number>;
const MAX_WINDOW_DAYS = 90;
const MAX_LIMIT = 500;
const ALLOWED_PARAMS = new Set(["dataset", "startDate", "endDate", "limit", "page", "query", "cursor", "coverage"]);

function validDate(value: string): boolean {
  try { return subtractDays(value, 0) === value; } catch { return false; }
}

function invalid(error: string): Response {
  return jsonResponse({ error }, 400);
}

// The cursor is a continuation key, not a credential or a snapshot identifier.
function encodeCursor(scope: string, keys: string[]): string {
  const bytes = new TextEncoder().encode(JSON.stringify([scope, keys]));
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function decodeCursor(cursor: string, scope: string, keyCount: number, startDate: string, endDate: string): string[] | null {
  if (cursor.length > 32768 || !/^[A-Za-z0-9_-]+$/.test(cursor)) return null;
  try {
    const binary = atob(cursor.replace(/-/g, "+").replace(/_/g, "/"));
    const value: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Uint8Array.from(binary, char => char.charCodeAt(0))));
    if (!Array.isArray(value) || value.length !== 2 || value[0] !== scope || !Array.isArray(value[1])) return null;
    const keys: unknown[] = value[1];
    if (keys.length !== keyCount || !keys.every((key): key is string => typeof key === "string")) return null;
    if (!validDate(keys[0]) || keys[0] < startDate || keys[0] > endDate) return null;
    return keys;
  } catch { return null; }
}

export async function exportGscMetrics(request: Request, project: Project, db: D1Database, now = new Date()): Promise<Response> {
  const params = new URL(request.url).searchParams;
  for (const key of params.keys()) {
    if (!ALLOWED_PARAMS.has(key) || params.getAll(key).length !== 1) return invalid("invalid_export_parameters");
  }
  const dataset = params.get("dataset") ?? "";
  if (!Object.hasOwn(DATASETS, dataset)) return invalid("invalid_export_dataset");
  const definition = DATASETS[dataset as Dataset];
  const dimensions: readonly string[] = definition.dimensions;
  const startDate = params.get("startDate") ?? "";
  const endDate = params.get("endDate") ?? "";
  if (!validDate(startDate) || !validDate(endDate) || startDate > endDate || endDate > formatSearchConsoleDate(now)
    || startDate < subtractDays(endDate, MAX_WINDOW_DAYS - 1)) return invalid("invalid_export_date_range");
  const rawLimit = params.get("limit") ?? "200";
  const limit = Number(rawLimit);
  if (!/^\d+$/.test(rawLimit) || !Number.isInteger(limit) || limit < 1 || limit > MAX_LIMIT) return invalid("invalid_export_limit");
  const filters = { page: params.get("page"), query: params.get("query") };
  for (const [name, value] of Object.entries(filters)) {
    if (value !== null && (!dimensions.includes(name) || value.length === 0 || value.length > 2048)) return invalid("invalid_export_filter");
  }
  const coverageMode = params.get("coverage");
  if (coverageMode !== null && coverageMode !== "matched") return invalid("invalid_export_coverage");
  const scopeKeys = [project.id, project.gscProperty, dataset, startDate, endDate, filters.page, filters.query];
  if (coverageMode) scopeKeys.push(coverageMode);
  const scopeBytes = new TextEncoder().encode(JSON.stringify(scopeKeys));
  const scope = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", scopeBytes)), byte => byte.toString(16).padStart(2, "0")).join("");
  const keyColumns = ["data_date", ...dimensions];
  const rawCursor = params.get("cursor");
  const keys = rawCursor === null ? null : decodeCursor(rawCursor, scope, keyColumns.length, startDate, endDate);
  if (rawCursor !== null && !keys) return invalid("invalid_export_cursor");

  // All SQL identifiers come from the static dataset map; request values are bound.
  const where = ["project_id = ?", "search_type = 'web'", "data_date BETWEEN ? AND ?"];
  const bindings: (string | number)[] = [project.id, startDate, endDate];
  for (const [name, value] of Object.entries(filters)) {
    if (value !== null) { where.push(`${name} = ?`); bindings.push(value); }
  }
  if (coverageMode === "matched") {
    where.push(matchedCoverageSql("m"));
    bindings.push(project.gscProperty);
  }
  if (keys) {
    const left = keyColumns.length === 1 ? keyColumns[0] : `(${keyColumns.join(", ")})`;
    const right = keys.length === 1 ? "?" : `(${keys.map(() => "?").join(", ")})`;
    where.push(`${left} > ${right}`);
    bindings.push(...keys);
  }
  const result = await db.prepare(`SELECT data_date AS dataDate, ${dimensions.length ? `${dimensions.join(", ")}, ` : ""}
      clicks, impressions, ctr, position, collected_at AS collectedAt
    FROM ${definition.table} m WHERE ${where.join(" AND ")}
    ORDER BY ${keyColumns.join(", ")} LIMIT ?`).bind(...bindings, limit + 1).all<MetricRow>();
  const rows = result.results.slice(0, limit);
  const last = rows.at(-1);
  const nextCursor = result.results.length > limit && last
    ? encodeCursor(scope, [last.dataDate, ...dimensions.map(dimension => String(last[dimension]))]) : null;
  return jsonResponse({
    version: 1,
    projectId: project.id,
    gscProperty: project.gscProperty,
    dataset,
    searchType: "web",
    dimensions: ["date", ...dimensions],
    window: { startDate, endDate },
    filters,
    source: "stored_gsc_search_analytics",
    requestedDataState: "final",
    completeness: "not_proven",
    consistency: "live_not_snapshot",
    ...(coverageMode ? { coverage: coverageMode } : {}),
    rows,
    nextCursor,
  });
}
