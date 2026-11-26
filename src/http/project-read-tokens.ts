import type { Project } from "../domain/types";
import type { SiteInsightsEnv } from "../env";
import { bearerToken, requireAdminAuth, requireReadAuth } from "./auth";
import { jsonResponse } from "./response";

const TOKEN_PREFIX = "si_pr_";
const DEFAULT_EXPIRY_DAYS = 90;
const MAX_EXPIRY_DAYS = 365;
const METADATA_COLUMNS = `id, project_id AS projectId, gsc_property AS gscProperty,
  label, created_at AS createdAt, expires_at AS expiresAt, revoked_at AS revokedAt`;

interface TokenMetadata {
  id: string;
  projectId: string;
  gscProperty: string;
  label: string;
  createdAt: string;
  expiresAt: string;
  revokedAt: string | null;
}

function hex(bytes: Uint8Array): string {
  return Array.from(bytes, byte => byte.toString(16).padStart(2, "0")).join("");
}

async function hashToken(token: string): Promise<string> {
  return hex(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token))));
}

/** Legacy global read access remains limited to the existing status route. */
export async function requireProjectReadAuth(
  request: Request, env: SiteInsightsEnv, projectId: string, allowLegacyRead: boolean,
  now = new Date(),
): Promise<Response | null> {
  if (allowLegacyRead ? !requireReadAuth(request, env) : !requireAdminAuth(request, env)) return null;
  const token = bearerToken(request);
  if (!token || !/^si_pr_[0-9a-f]{64}$/.test(token)) return jsonResponse({ error: "unauthorized" }, 401);
  try {
    // Bind to the current GSC property as well as project ID. A project configuration
    // change must not silently grant an existing credential access to another property.
    const match = await env.DB.prepare(`SELECT t.id FROM project_read_tokens t
      JOIN projects p ON p.id = t.project_id AND p.gsc_property = t.gsc_property
      WHERE t.project_id = ? AND t.token_hash = ? AND t.revoked_at IS NULL AND t.expires_at > ?`)
      .bind(projectId, await hashToken(token), now.toISOString()).first<{ id: string }>();
    return match ? null : jsonResponse({ error: "unauthorized" }, 401);
  } catch {
    return jsonResponse({ error: "read_token_lookup_failed" }, 503);
  }
}

export async function handleProjectReadTokens(
  request: Request, project: Project, db: D1Database, tokenId?: string, now = new Date(),
): Promise<Response> {
  const createdAt = now.toISOString();
  if (tokenId) {
    if (request.method !== "DELETE") return jsonResponse({ error: "method_not_allowed" }, 405);
    const row = await db.prepare("SELECT id FROM project_read_tokens WHERE project_id = ? AND id = ?")
      .bind(project.id, tokenId).first<{ id: string }>();
    if (!row) return jsonResponse({ error: "read_token_not_found" }, 404);
    await db.prepare("UPDATE project_read_tokens SET revoked_at = COALESCE(revoked_at, ?) WHERE project_id = ? AND id = ?")
      .bind(createdAt, project.id, tokenId).run();
    return jsonResponse({ id: tokenId, projectId: project.id, revoked: true });
  }
  if (request.method === "GET") {
    const result = await db.prepare(`SELECT ${METADATA_COLUMNS} FROM project_read_tokens WHERE project_id = ? ORDER BY created_at DESC, id`)
      .bind(project.id).all<TokenMetadata>();
    return jsonResponse({ projectId: project.id, tokens: result.results });
  }
  if (request.method !== "POST") return jsonResponse({ error: "method_not_allowed" }, 405);
  let body: unknown;
  try { body = await request.json(); } catch { return jsonResponse({ error: "invalid_json" }, 400); }
  if (!body || typeof body !== "object" || Array.isArray(body)) return jsonResponse({ error: "invalid_read_token" }, 400);
  const input = body as Record<string, unknown>;
  const label = typeof input.label === "string" ? input.label.trim() : "";
  const days = input.expiresInDays === undefined ? DEFAULT_EXPIRY_DAYS : input.expiresInDays;
  if (Object.keys(input).some(key => key !== "label" && key !== "expiresInDays") || !label || label.length > 80 ||
    typeof days !== "number" || !Number.isInteger(days) || days < 1 || days > MAX_EXPIRY_DAYS) {
    return jsonResponse({ error: "invalid_read_token" }, 400);
  }
  const token = TOKEN_PREFIX + hex(crypto.getRandomValues(new Uint8Array(32)));
  const metadata: TokenMetadata = {
    id: crypto.randomUUID(), projectId: project.id, gscProperty: project.gscProperty, label,
    createdAt, expiresAt: new Date(now.getTime() + days * 86_400_000).toISOString(), revokedAt: null,
  };
  await db.prepare(`INSERT INTO project_read_tokens
    (id, project_id, gsc_property, label, token_hash, created_at, expires_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)`)
    .bind(metadata.id, metadata.projectId, metadata.gscProperty, metadata.label, await hashToken(token), metadata.createdAt, metadata.expiresAt).run();
  // The plaintext is returned exactly once, never included in token listings or logs.
  return jsonResponse({ ...metadata, token }, 201);
}
