# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.1.1] - 2026-12-21

### Added

- Repository foundation: hardened `.gitignore`, expanded zero-dependency privacy audit (credentials, personal paths, internal IPs, personal hostnames/tailnet suffixes), `AGENTS.md`, `docs/RELEASING.md`, `.github/release.yml`, issue templates, pull-request template and this changelog.
- CI workflow (`.github/workflows/ci.yml`): Node 22 install with npm cache, typecheck, build and tests, privacy audit, plus a Docker build and live JSON-RPC smoke test (`scripts/docker-smoke.mjs`) with SSRF checks.
- Docker smoke script covering readiness, `/health`, `POST /mcp` initialize, `tools/list`, dry-run billed `tools/call`, and adversarial JSON-RPC / Accept / URL / XML inputs.
- HTTP standby guards: request-target validation (`GET //` returns 400 instead of crashing), concurrent MCP session cap (default 256, excess returns 503), non-initialize requests without a session no longer instantiate a server.
- WCAG quick-check output caps: per-rule 200 / total 500 violations, with `truncated` and `totalCount` while scoring and `summary` keep full counts; rule execution yields to the event loop between rules.
- `billing.wouldChargeUsd` reports the nominal amount in dry-run mode while `billing.chargedUsd` stays `null`.

### Changed

- `quickcheck_wcag22_html` line-number lookup uses a single-pass HTML source index (skips comments and raw-text `script`/`style` regions), so reported lines and `patch.before` stay aligned with the parsed DOM.
- Generator live mode reuses the GEO audit's fetched material (page/robots/llms/llms-full status), preserving `PAGE-FETCH-FAILED`, robots and llms.txt fetch errors instead of collapsing failures into offline semantics.
- Teaser assertions and GEO `crawlerSummary` no longer claim 12/12 crawlers are allowed when robots.txt is missing, not supplied or could not be fetched; unknown policy is reported as unknown.
- Safe fetch pins validated DNS answers into the Node request lookup (closing the DNS TOCTOU/rebinding window) and drains/discards 3xx bodies before following redirects.

### Fixed

- Align `.actor/actor.json` with `actorSpecification: 1` for Apify builds.
- Billing telemetry no longer hangs on Linux procfs when reading process/session information.
- WCAG `form-label` and `duplicate-ids` no longer splice page-controlled ids into CSS selectors, preventing quote-in-id crashes.
- `/llms.txt` drafts sanitize anchor labels/metadata and encode unsafe href characters so malicious anchor text cannot inject third-party markdown links.

## [0.1.0] - 2026-12-20

### Added

- Initial release (tag `v0.1.0`).
- MCP server exposing `audit_geo_ai_readiness`, `quickcheck_wcag22_html` and `generate_llms_txt_and_teaser`.
- GEO audit: `llms.txt` spec grader, `robots.txt` parser for 12 AI crawlers with accidental search-crawler block detection, structured-data extraction and 0–100 scoring.
- WCAG 2.2 AA quick-check with 15 deterministic static HTML rules, issue selectors, line numbers and copy-paste patch snippets.
- `/llms.txt` draft generator and one-page B2B teaser audit card.
- Streamable HTTP Standby server (readiness probe, `/health`, `/mcp`, SSE, session sweep, graceful shutdown) and local stdio entrypoint.
- Pay-Per-Event metering with Apify `Actor.charge` and dry-run modes, request-context propagation, and an SSRF guard with redirect/DNS/size/timeout bounds.
