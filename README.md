# site-insights

Multi-site SEO / growth data foundation for Cloudflare Workers.

This repository is the initialized Phase 1 foundation. It currently includes:

- Cloudflare Worker entry point and public `GET /health`
- Cloudflare D1 schema for projects, core URLs, GSC metrics, URL inspections, sitemap snapshots, collection runs, and frozen daily analysis snapshots
- Multi-site Project Registry repository and admin API
- Separate admin/read-only Bearer-token boundaries
- Validation for project domains, HTTPS URLs, sitemap/robots hosts, languages, and core URLs
- Phase 1 architecture, implementation plan, and Master Map
- Daily Site Insights snapshot generation and PatchSync Status Task dispatch after each scheduled Project collection

Google OAuth, Search Console collection, scheduler orchestration, reporting aggregation, daily PatchSync Task dispatch, and GitHub → Cloudflare deployment automation are implemented in source. The first production GitHub run, real GSC smoke tests, and production runtime credentials/configuration remain environment tasks.

## Requirements

- Node.js 22+
- npm
- Cloudflare account
- GitHub repository with Actions enabled
- Cloudflare API token with Workers Scripts Edit and D1 Edit permissions

## Install

```bash
node --version   # must be v22+
npm install
```

The test/tooling stack is pinned to one verified compatibility line instead of using broad ranges:

- `vitest 4.1.10`
- `@cloudflare/vitest-pool-workers 0.20.1`
- `wrangler 4.118.0`
- `typescript 5.9.3`
- `@types/node 22.20.1`

The original bootstrap used `@cloudflare/vitest-pool-workers ^0.9.0`. Because this package is pre-1.0, npm interprets that range as `>=0.9.0 <0.10.0`, which selects the old Vitest 2/3-compatible line and conflicts with Vitest 4. The pinned versions above avoid that mismatch and prevent unexpected install drift before a lockfile exists.

The first install also creates `package-lock.json`. The generated source package may not include it if dependencies could not be downloaded in the build environment.

## Deploy to Cloudflare from GitHub

Production deploys are automated by `.github/workflows/deploy-cloudflare.yml`. Pushes to `main` and manual `workflow_dispatch` runs execute this order:

```text
npm ci
npm test
ensure/reuse D1 database
apply remote D1 migrations
deploy Worker
```

Configure these GitHub Actions repository secrets before the first run:

```text
CLOUDFLARE_ACCOUNT_ID
CLOUDFLARE_API_TOKEN
```

The Cloudflare API token needs account-scoped **Workers Scripts Edit** and **D1 Edit** permissions. Keep the token in GitHub Secrets; never commit it.

### Automatic D1 bootstrap

`wrangler.jsonc` intentionally keeps the bootstrap placeholder:

```json
"database_id": "00000000-0000-0000-0000-000000000000"
```

Do **not** replace that UUID in Git. During each deploy, `scripts/ensure-cloudflare-d1.mjs` calls the Cloudflare D1 API using the GitHub secrets above:

1. Query the account for a database named `site-insights`.
2. Reuse it when exactly one matching database exists.
3. Create `site-insights` only when no match exists.
4. Render `wrangler.deploy.jsonc` in the repository root with the real UUID. The generated file is gitignored and exists only for that deployment.
5. Run remote migrations with the generated config.
6. Deploy the Worker with the same generated config.

This keeps D1 creation idempotent and avoids maintaining a production UUID in source control. A concurrent first-deploy create race is reconciled by re-querying the named database before failing.

For a local CI-style bootstrap, use Cloudflare API credentials in the environment:

```bash
export CLOUDFLARE_ACCOUNT_ID='...'
export CLOUDFLARE_API_TOKEN='...'
node scripts/ensure-cloudflare-d1.mjs
npx wrangler d1 migrations apply site-insights --remote --config wrangler.deploy.jsonc
npx wrangler deploy --config wrangler.deploy.jsonc
```

For local-only D1 development, Wrangler still supports the local database without a production UUID:

```bash
npx wrangler d1 migrations apply site-insights --local
```

## Configure API tokens

Generate two independent random tokens. The admin token can mutate project configuration. The read token is reserved for reporting consumers such as ChatGPT scheduled reports.

```bash
openssl rand -hex 32
openssl rand -hex 32

npx wrangler secret put ADMIN_API_TOKEN
npx wrangler secret put READ_API_TOKEN
```

Do not commit real token values.

These are Cloudflare Worker runtime secrets, separate from the two GitHub deployment secrets. `wrangler deploy` preserves existing Worker secrets; configure them once with Wrangler or the Cloudflare dashboard.

## Configure PatchSync Status daily analysis dispatch

After each scheduled collection finishes for an enabled Project—and after an authenticated manual GSC collection finishes—site-insights always freezes one Daily Analysis Snapshot for that Project's local calendar date and dispatches one source-aware Task to patchsync-status. There is no "is this worth analyzing?" gate. The deterministic `source_ref` is `site-insights:<project_id>:daily:<YYYY-MM-DD>`, so repeated Cron runs reconcile the same Task instead of creating duplicates. Collection failures/partial runs still produce a Task so the code agent can analyze stale/missing data and source health explicitly. If that same-day snapshot later upgrades to `succeeded` while the original Task is still open, site-insights attaches upgrade Evidence to that Task. If the original Task already completed, site-insights keeps the Evidence on the completed Task and creates one deterministic `:succeeded-refresh` child Task so the final facts are actually re-analyzed without reopening terminal history.

Manual collection responses expose Daily Analysis dispatch and lifecycle state separately. `analysisTask.status` remains a backward-compatible alias for dispatch success/failure; prefer `analysisTask.dispatchStatus` for that meaning. `analysisTask.taskStatus` is the current PatchSync Task lifecycle status when it can be observed (`ready`, `claimed`, `completed`, etc.), or `null` when lifecycle lookup is unavailable. `created` only reports whether this dispatch created a new Task rather than reconciling an existing one.

Configure the control-plane endpoint, its bearer token, and the Agent that should receive the ready Task:

```bash
npx wrangler secret put PATCHSYNC_STATUS_BASE_URL
npx wrangler secret put PATCHSYNC_STATUS_TOKEN
npx wrangler secret put PATCHSYNC_STATUS_AGENT_ID
```

`PATCHSYNC_STATUS_TOKEN` must be the patchsync-status `CONTROL_PLANE_TOKEN`. `PATCHSYNC_STATUS_AGENT_ID` should be a registered Agent ID such as the Browser Runner Agent. Real values must not be committed. When any of these three settings is missing, GSC collection still completes, the frozen snapshot is retained in D1, and dispatch is recorded as `patchsync_configuration_missing` instead of failing the collector.

The generated Task embeds a compact Markdown snapshot containing 7/28-day comparisons, top queries/pages/query→page pairs, country/device breakdowns, core URL indexing, sitemaps, and collection health. The Task instructs the code agent to inspect the latest exported source and choose at most one highest-value action. If the data/source does not justify a code change, it explicitly allows a no-Patch analysis conclusion instead of forcing a modification.

For local development, create `.dev.vars` (already ignored by git):

```dotenv
ADMIN_API_TOKEN=replace-with-local-admin-token
READ_API_TOKEN=replace-with-local-read-token
PATCHSYNC_STATUS_BASE_URL=https://your-patchsync-status.example
PATCHSYNC_STATUS_TOKEN=replace-with-local-control-plane-token
PATCHSYNC_STATUS_AGENT_ID=your-agent-id
```

## Configure Google Search Console OAuth

Phase 1 uses one Google account for all configured Search Console properties and requests only the read-only Search Console scope. Create a Google OAuth **Web application** client, enable the Search Console API, and register this exact redirect URI:

```text
http://127.0.0.1:53682/callback
```

Run the one-time local authorization helper from a trusted terminal:

```bash
export GOOGLE_CLIENT_ID='your-google-oauth-client-id'
export GOOGLE_CLIENT_SECRET='your-google-oauth-client-secret'
node scripts/google-oauth-local.mjs
```

Open the printed Google authorization URL, sign in with the account that owns the required Search Console properties, and complete consent. The helper prints the refresh token once to the local terminal.

If the browser can reach Google but the helper reports `google_oauth_network_error`, Node may not be using the machine's HTTP proxy. Configure proxy environment variables for the terminal, keep the loopback callback out of the proxy, and opt Node into environment-proxy handling:

```bash
export HTTP_PROXY='http://127.0.0.1:<proxy-port>'
export HTTPS_PROXY='http://127.0.0.1:<proxy-port>'
export NO_PROXY='127.0.0.1,localhost'
node --use-env-proxy scripts/google-oauth-local.mjs
```

Store the three Google values as Worker secrets; do not put them in `.dev.vars` on shared machines or commit them:

```bash
npx wrangler secret put GOOGLE_CLIENT_ID
npx wrangler secret put GOOGLE_CLIENT_SECRET
npx wrangler secret put GOOGLE_REFRESH_TOKEN
```

The Worker refreshes short-lived Google access tokens at runtime. Google credentials are never stored in D1.

## Run checks

Once npm dependencies are installed:

```bash
npm run types
npm run typecheck
npm run test:deploy-bootstrap
npm test
```

Run locally:

```bash
npm run dev
```

## Current API

Public:

```text
GET /health
```

Admin, using `Authorization: Bearer <ADMIN_API_TOKEN>`:

`GET /v1/admin/diagnostics` actively probes both D1 and the Google OAuth refresh flow. The response only exposes sanitized health state/error codes and configuration-presence booleans; it never returns credentials or access tokens.

```text
GET   /v1/admin/diagnostics
POST  /v1/admin/projects
GET   /v1/admin/projects
GET   /v1/admin/projects/:id
GET   /v1/admin/projects/:id/health
POST  /v1/admin/projects/:id/read-tokens
GET   /v1/admin/projects/:id/read-tokens
DELETE /v1/admin/projects/:id/read-tokens/:tokenId
GET   /v1/admin/projects/:id/gsc-export
GET   /v1/admin/projects/:id/url-inspection
POST  /v1/admin/projects/:id/url-inspection
PATCH /v1/admin/projects/:id
PUT   /v1/admin/projects/:id/core-urls
POST  /v1/admin/projects/:id/enable
POST  /v1/admin/projects/:id/disable
```

### Project evidence health (admin only)

Use `GET /v1/admin/projects/:id/health` after the global diagnostics probe. It refreshes OAuth and issues a finalized web Search Analytics date query for the configured property, then compares observed Google dates against local daily rows for the latest 28-day window. It also reports counts/date coverage for all six stored metric datasets, existing collection health, and configured/inspected/fresh core URL counts (14-day inspection freshness). No collection, database mutation or PatchSync Task dispatch is triggered.

```bash
curl --fail --silent --show-error \
  -H "Authorization: Bearer ${SITE_INSIGHTS_ADMIN_TOKEN}" \
  "${SITE_INSIGHTS_BASE_URL}/v1/admin/projects/vetatool/health"
```

- `google.status=failed` distinguishes OAuth from property/query failures; only sanitized codes and HTTP status are exposed.
- `missingObservedDates` identifies dates returned by Google but absent locally. `unobservedDates` identifies dates with no local daily row and no observed remote row; these are **unknown**, not proven zero traffic or failed collection.
- `anchor=stored` or `calendar` is a fallback when Google has no observed finalized rows or cannot be queried. `completeness=not_proven` is intentional: date coverage and row counts do not establish complete query/page datasets or authorize URL migrations.
- HTTP 200 means the diagnostic report was generated, not that collection is healthy. Check `status` and `issues`. The existing global diagnostics, project status and scheduled collection contracts are unchanged.

### Automatic bounded Search Analytics recovery

Migration `0006_gsc_collection_coverage.sql` adds project/property/date coverage records. After all six finalized web datasets have been fetched and written successfully, the collector records every requested date, including successful empty results. Existing metric rows are not assumed to prove coverage and no synthetic zero metrics are inserted.

- Initial collection still requests `GSC_INITIAL_BACKFILL_DAYS` (default 56) through the latest observed finalized date. Later Cron/manual collections refresh `GSC_REFRESH_DAYS` (default 3), then recover at most one oldest contiguous uncovered window of up to 7 dates within that same historical horizon, excluding the refresh window.
- Existing projects without coverage records gradually re-query their recent history. A failed recovery remains eligible on the next run; the successful recent refresh is retained. Out-of-window rows are rejected before writing. The source run still reports failure if recovery fails, rather than claiming full success.
- `search.collectionCoverage` in project health separates successfully attempted dates from dates without a recorded successful collection. This is not a proof of Google's dimensional completeness or zero traffic; `missingObservedDates`, `unobservedDates` and `completeness=not_proven` remain unchanged.
- Recovery does not extend beyond the configured rolling history, and no recovery is attempted when Google has no recent observed finalized date. Data is upserted using existing primary keys, not destructively replaced. Concurrent collection/export is not a consistent snapshot.

### Stored GSC metric export

`GET /v1/admin/projects/:id/gsc-export` exports stored, unaggregated daily web Search Analytics rows. It does not call Google, write to D1 or dispatch analysis Tasks. Use the admin token for manual exports only; consumers use the scoped read endpoint described below.

```bash
curl --fail --silent --show-error --get \
  -H "Authorization: Bearer ${SITE_INSIGHTS_ADMIN_TOKEN}" \
  --data-urlencode 'dataset=query_page' \
  --data-urlencode 'startDate=2026-10-27' \
  --data-urlencode 'endDate=2026-11-23' \
  --data-urlencode 'limit=200' \
  "${SITE_INSIGHTS_BASE_URL}/v1/admin/projects/vetatool/gsc-export"
```

- `dataset`: `daily`, `query`, `page`, `query_page`, `country`, or `device` (required).
- `startDate`, `endDate`: inclusive Search Console dates in `YYYY-MM-DD`, maximum 90 days, no future end date in Pacific time. `limit`: 1–500, default 200.
- Optional `page` and `query` are exact filters, only for datasets with those dimensions. Use full stored URLs for `page`, not relative paths. Pass values with URL encoding.
- Follow `nextCursor` (URL-encoded) with the same project, property, dataset, dates and filters until it is `null`. Rows are ordered by date and dataset primary-key dimensions, not popularity; `limit` may change between requests. Invalid parameters or incompatible cursors return HTTP 400.
- Version 1 JSON includes project/property, dimensions, window, filters and rows with `dataDate`, relevant dimensions, `clicks`, `impressions`, `ctr` (fraction), `position`, `collectedAt`. Query-page rows are not grouped by country or device. Responses are `no-store`.
- `requestedDataState=final` describes the collector request, not a proof of coverage. `completeness=not_proven` and `consistency=live_not_snapshot` are explicit: zero rows do not mean zero traffic, Google may omit queries, and a concurrent collection can change rows between pages. Export a finalized window after collection finishes and repeat if data changes. This export alone is not sufficient evidence for approving a URL migration; use project health and inspection evidence too.

### Targeted URL Inspection batches (live collection is admin only)

`POST /v1/admin/projects/:id/url-inspection` accepts `{"urls":["https://vetatool.com/json"]}`. Each batch accepts 1–20 distinct HTTPS URLs on the project's canonical host and within its configured Search Console property. Requests are sequential, use a 10-second timeout per Google request, and refresh OAuth once. HTTP 401/403/429 stops the remaining batch; the caller can retry failed/skipped URLs later after resolving authorization or quota. Successful inspections persist immutable snapshots with the actual GSC property. A successful inspection is not proof of indexing: inspect the returned verdict, coverage state and canonical fields. HTTP 200 means a batch result was generated; inspect its status and per-URL results.

`GET /v1/admin/projects/:id/url-inspection?url=https%3A%2F%2Fvetatool.com%2Fjson` reads the latest stored snapshot for each repeated `url` parameter (same 20-URL limit) without calling Google. Old snapshots lacking property attribution are not eligible for this endpoint. Missing evidence is explicitly marked `missing`; stored evidence includes `inspectedAt` and may be stale. This endpoint does not alter core URL configuration, collection run health or daily analysis tasks. No global quota counter is maintained; operators must coordinate batch frequency with scheduled collection and Google quotas. Use the admin token for live collection only; consumers use the scoped cached-read endpoint below.

### Project-scoped read credentials

Administrators can issue independent, expiring credentials for each consumer. Example (run in a trusted administrative environment):

```bash
curl --fail --silent --show-error -X POST \
  -H "Authorization: Bearer ${SITE_INSIGHTS_ADMIN_TOKEN}" \
  -H 'Content-Type: application/json' \
  -d '{"label":"vetatool-ci","expiresInDays":90}' \
  "${SITE_INSIGHTS_BASE_URL}/v1/admin/projects/vetatool/read-tokens"
```

The HTTP 201 response contains `id`, `projectId`, `gscProperty`, `label`, `createdAt`, `expiresAt`, `revokedAt`, and `token`. The token is generated from 32 cryptographically random bytes and is shown **only at issuance**. Store it in the consumer's server-side secret store (e.g. GitHub Actions Secret `SITE_INSIGHTS_READ_TOKEN`); never commit it, put it in browser code or print it in CI logs. `label` is required (1–80 characters); expiry defaults to 90 days and accepts 1–365 days.

- `GET /v1/admin/projects/:id/read-tokens` lists metadata only (no plaintext or hashes). `DELETE /v1/admin/projects/:id/read-tokens/:tokenId` revokes that credential, idempotently. Rotation: issue a new credential, update the consumer secret, verify its read access, then revoke the old credential.
- Migration `0008_project_read_tokens.sql` stores SHA-256 hashes, not plaintext. Each token matches its project ID and current GSC property; revoke old credentials when changing properties, including before restoring an earlier property. A disabled project remains readable, consistent with existing status behavior; revoke its tokens to remove access.
- Tokens grant only these GET routes. They cannot create tokens, update projects, collect data, initiate live Google URL Inspection, or dispatch analysis Tasks. The cached inspection endpoint never calls Google.

```text
GET /v1/projects/:id/status
GET /v1/projects/:id/gsc-export
GET /v1/projects/:id/gsc-evidence
GET /v1/projects/:id/url-inspection
```

The export and cached inspection parameters and responses are identical to the admin GET endpoints. For example:

```bash
curl --fail --silent --show-error --get \
  -H "Authorization: Bearer ${SITE_INSIGHTS_READ_TOKEN}" \
  --data-urlencode 'dataset=query_page' \
  --data-urlencode 'startDate=2026-10-27' \
  --data-urlencode 'endDate=2026-11-23' \
  "${SITE_INSIGHTS_BASE_URL}/v1/projects/vetatool/gsc-export"
```

The legacy global `READ_API_TOKEN` still grants project status access across projects, but does not grant the new raw export or cached inspection routes. Admin access remains unchanged. Use project-scoped tokens for individual consumers; keep the global read token restricted to trusted central reporting.

### SEO migration evidence handoff (VetaTool and other consumers)

Use the project-scoped token to read the 28-day evidence manifest before exporting search data:

```bash
curl --fail --silent --show-error \
  -H "Authorization: Bearer ${SITE_INSIGHTS_READ_TOKEN}" \
  "${SITE_INSIGHTS_BASE_URL}/v1/projects/vetatool/gsc-evidence"
```

`GET /v1/projects/:id/gsc-evidence` (also available under the admin project route) defaults to the most recent covered web Search Console date for the current property. An optional `endDate=YYYY-MM-DD` selects a fixed 28-day inclusive window. No Google request is made. `not_collected` means no coverage date exists; `needs_review` identifies missing dates, windows older than 14 Pacific calendar days, unmatched rows or empty metric datasets. `covered_window` means those checks passed, **not** that data is complete, an inspected URL is indexed, or a migration is approved. `days` includes the collection timestamp for every covered date, and `datasets` reports stored/matched/excluded counts for `page` and `query_page`.

For an evidence consumer:

1. Read the manifest and require the intended project/property, `covered_window`, and a recent 28-day window. Preserve missing or empty data as unknown; do not synthesize zeros.
2. Export both `page` and `query_page` from `/v1/projects/:id/gsc-export` with the manifest `startDate` and `endDate` and **`coverage=matched`**, following every `nextCursor`. This mode matches each row's date and `collectedAt` to the current property's successful coverage record; the cursor is scoped to the mode. The original unfiltered export remains available for diagnostics, but is not the migration evidence source. Compare exported counts with the corresponding manifest counts (before optional page filtering).
3. Read cached URL Inspection for every candidate source and destination in batches of at most 20. Keep per-URL `inspectedAt`, verdict, coverage, and canonical; missing or stale snapshots must block the decision rather than being inferred from another URL. Only an administrator can refresh missing snapshots.
4. Re-read the manifest using the same fixed `endDate`. If coverage timestamps, counts or status have changed, discard the export and retry after collection finishes. This detects some concurrent changes, not all: D1 pagination is not a snapshot and the historical metric tables do not store a property on each row. Timestamp matching is a conservative linkage, not immutable row provenance. Do not use it as proof across concurrent property changes; re-collect and verify the intended property first.
5. The VetaTool consumer must map the page and unsegmented query-page rows into its own CSV contracts and validate production URL health and direct observed query overlap before any human-approved migration. It must keep each inspection's actual capture time. These endpoints neither generate approval records nor change any site URL. The consumer repository needs a separate integration change.

Store the project read token and exported evidence in protected server-side storage. Never put the token or query data in a public website build, public artifact or logs. No new Google service account is required for this handoff; the existing Site Insights collector must still have working OAuth and property access.

Project status includes machine-readable collection health so operators and Daily Analysis can distinguish stale-data risk from a real site regression:

```text
GET /v1/projects/:id/status
```

`collectionHealth.status` is `healthy`, `warning`, `critical`, or `unknown`. Shared Google OAuth failures and all-source failures are critical immediately; a source whose two latest runs both failed is also critical until a successful run clears the repeated-failure condition. A source left in `running` for more than one hour is treated as `critical` with reason `collection_stuck` and listed in `collectionHealth.stuckSources`, which catches interrupted Worker executions that never reached run finalization. Because production collection is scheduled daily, a latest successful source run older than 36 hours is also treated as stale: one or two stale sources produce `warning`, while all three stale sources produce `critical`, with the machine-readable sources listed in `collectionHealth.staleSources`. This prevents a stopped Cron from leaving collection health permanently green. Daily Snapshots surface non-healthy collection state before SEO metrics.

## Example: create ZeroParse

```bash
curl -X POST 'http://localhost:8787/v1/admin/projects' \
  -H 'Authorization: Bearer YOUR_ADMIN_TOKEN' \
  -H 'Content-Type: application/json' \
  -d '{
    "id": "zeroparse",
    "name": "ZeroParse",
    "domain": "zeroparse.com",
    "baseUrl": "https://zeroparse.com",
    "timezone": "Asia/Shanghai",
    "gscProperty": "sc-domain:zeroparse.com",
    "robotsUrl": "https://zeroparse.com/robots.txt",
    "sitemapUrls": ["https://zeroparse.com/sitemap.xml"],
    "primaryLanguage": "en",
    "languages": ["en", "zh"]
  }'
```

Add its core URLs:

```bash
curl -X PUT 'http://localhost:8787/v1/admin/projects/zeroparse/core-urls' \
  -H 'Authorization: Bearer YOUR_ADMIN_TOKEN' \
  -H 'Content-Type: application/json' \
  -d '{
    "urls": [
      {"url":"https://zeroparse.com/","pageType":"home","priority":10,"inspectionEnabled":true},
      {"url":"https://zeroparse.com/json-viewer","pageType":"tool","priority":20,"inspectionEnabled":true},
      {"url":"https://zeroparse.com/json-formatter","pageType":"tool","priority":30,"inspectionEnabled":true},
      {"url":"https://zeroparse.com/jsonl-viewer","pageType":"tool","priority":40,"inspectionEnabled":true},
      {"url":"https://zeroparse.com/big-json-viewer","pageType":"tool","priority":50,"inspectionEnabled":true}
    ]
  }'
```

## Security model

- Google credentials will live only in Cloudflare Worker Secrets.
- Admin and read-only consumers use different API tokens.
- D1 stores site configuration and collected facts, never Google client secrets or refresh tokens.
- `.dev.vars`, `.env*`, `node_modules`, and Wrangler local state are ignored.

## Project tracking

See:

- `MASTER_MAP.md`
- `docs/superpowers/specs/2026-08-17-site-insights-design.md`
- `docs/superpowers/plans/2026-08-17-phase-1-gsc-foundation.md`

### Structured collection health

Manual GSC collection responses now include the same `collectionHealth` object exposed by the read-only status API. Scheduled collection also records per-project structured health in the `scheduled_collection_project_finished` log event and returns aggregate `healthy` / `warning` / `critical` / `unknown` counts from the scheduler. Daily snapshot JSON and succeeded-snapshot upgrade evidence carry the structured health object as well, so automation does not need to parse the Markdown alert text to distinguish collector failures from target-site changes.

Collection recovery is also explicit: a real `warning`/`critical` → `healthy` transition produces a structured `collectionRecovery` object in manual collection responses, scheduler logs/summary, daily snapshot JSON, and succeeded-snapshot upgrade evidence. The first `unknown` → `healthy` collection is not treated as a recovery.

### Daily Analysis evidence handoff

For every enabled project, the scheduled/manual Daily Analysis uses the same 28-day evidence coverage reader as the export API, pinned to the status report's `dataThrough` date. The coverage summary precedes traffic metrics in the Task goal and the full manifest is stored as `snapshot_json.evidenceCoverage`. Same-day failed/partial-to-succeeded upgrades also attach `evidence_coverage` to the existing PatchSync evidence payload. No new task type, schedule, token transfer, or Google API call is introduced. If the final date is missing or the evidence read fails, the Task still dispatches with an explicit unavailable status. Existing same-day snapshot idempotency is preserved; coverage changes alone do not create another Task.

The analysis Agent should treat summary metrics as directional, verify the comparison window separately, and use project-scoped authorized `gsc-evidence`, `gsc-export?coverage=matched` and cached `url-inspection` reads when available. Never treat missing evidence as zero demand, or retire URLs, change redirects, noindex or canonical rules on the basis of the daily snapshot alone. Verified URL-level evidence and explicit human approval remain required. Consumer integration and production permissions must be configured separately; the Task does not contain credentials or bypass the project's API authorization.
