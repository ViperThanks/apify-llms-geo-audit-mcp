# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- Repository foundation: hardened `.gitignore`, expanded zero-dependency privacy audit (credentials, personal paths, internal IPs, personal hostnames/tailnet suffixes), `AGENTS.md`, `docs/RELEASING.md`, `.github/release.yml`, issue templates, pull-request template and this changelog.
- CI workflow (`.github/workflows/ci.yml`): Node 22 install with npm cache, typecheck, build and tests, privacy audit, plus a Docker build and live JSON-RPC smoke test (`scripts/docker-smoke.mjs`) with SSRF checks.
- Docker smoke script covering readiness, `/health`, `POST /mcp` initialize, `tools/list`, dry-run billed `tools/call`, and adversarial JSON-RPC / Accept / URL / XML inputs.

### Fixed

- Align `.actor/actor.json` with `actorSpecification: 1` for Apify builds.
- Billing telemetry no longer hangs on Linux procfs when reading process/session information.

## [0.1.0] - 2026-12-20

### Added

- Initial release (tag `v0.1.0`).
- MCP server exposing `audit_geo_ai_readiness`, `quickcheck_wcag22_html` and `generate_llms_txt_and_teaser`.
- GEO audit: `llms.txt` spec grader, `robots.txt` parser for 12 AI crawlers with accidental search-crawler block detection, structured-data extraction and 0–100 scoring.
- WCAG 2.2 AA quick-check with 15 deterministic static HTML rules, issue selectors, line numbers and copy-paste patch snippets.
- `/llms.txt` draft generator and one-page B2B teaser audit card.
- Streamable HTTP Standby server (readiness probe, `/health`, `/mcp`, SSE, session sweep, graceful shutdown) and local stdio entrypoint.
- Pay-Per-Event metering with Apify `Actor.charge` and dry-run modes, request-context propagation, and an SSRF guard with redirect/DNS/size/timeout bounds.
