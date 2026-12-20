# AGENTS.md — apify-llms-geo-audit-mcp

Short, repo-specific guide for coding agents. This repository is an MCP server (Apify Standby HTTP + local stdio) that audits GEO / AI-search readiness and runs a 15-rule WCAG 2.2 AA static HTML quick-check. Keep changes small, deterministic and covered by tests.

## Repository map

| Path | Responsibility |
|---|---|
| `src/geo/` | `robots.txt` parser and AI-crawler matrix, `llms.txt` grader, structured-data extraction, GEO audit and scoring |
| `src/wcag/` | 15 deterministic WCAG 2.2 AA rules and the HTML quick-check runner |
| `src/generator/` | `/llms.txt` draft generator and B2B teaser audit card |
| `src/net/` | SSRF guard (`ssrf.ts`) and safe fetch with redirect/size/timeout bounds (`safe-fetch.ts`) |
| `src/billing/` | Pay-Per-Event metering (Apify and dry-run) and request context propagation |
| `src/server.ts` | MCP server wiring and the three tool handlers |
| `src/http-standby.ts` | Apify Standby Streamable HTTP server (`/mcp`, `/health`, readiness probe, session sweeps) |
| `src/stdio.ts` | Local stdio entrypoint |
| `scripts/` | Dependency-free utility scripts: `privacy-audit.mjs`, `docker-smoke.mjs` |
| `test/` | `node:test` suites and static fixtures; E2E tests use real HTTP/stdio and the MCP SDK |
| `.actor/` | Apify Actor manifest, input schema and pay-per-event event names |
| `.github/` | CI workflow, release-note configuration, issue and PR templates |
| `docs/` | Release process documentation |

## Build and test commands

```bash
npm ci                       # install exactly from package-lock.json
npm run build                # tsc strict build to dist/
npm run typecheck            # tsc --noEmit
SKIP_DOCKER=1 npm test       # build + full test suite without Docker (local/CI default)
npm run test:unit            # unit tests only, no E2E/Docker
npm run privacy-audit        # zero-leak repository scan (exits non-zero on any hit)
npm run smoke:docker         # build the image and run scripts/docker-smoke.mjs (requires Docker)
```

`npm test` builds first; setting `SKIP_DOCKER=1` skips `test/docker.test.ts` so no Docker image is pulled or built. CI (`.github/workflows/ci.yml`) runs typecheck, `npm test` with `SKIP_DOCKER=1`, `npm run privacy-audit`, and a separate Docker smoke job.

## Red lines

- **Do not touch production/configuration directories outside this repository** (`~/var`, `~/opt`, `~/Library/LaunchAgents`, services). This repo only owns its own tree.
- **Never commit credentials or private data**: no Apify tokens, API keys, `.npmrc` auth tokens, personal absolute paths, internal IPs, personal hostnames or tailnet names. Use env vars and `~` / relative paths in docs; `.gitignore` covers `.env*`, `.npmrc`, logs and local agent dirs.
- **Protected areas — change only with an explicit task and matching tests**: `src/`, `.actor/`, `Dockerfile`. Keep `.actor/actor.json` `actorSpecification: 1`, `.actor/pay_per_event.json` event names/prices and `src/billing/ppe.ts` in sync.
- **Do not bump versions or create tags/releases** as part of ordinary foundation/docs changes; follow `docs/RELEASING.md`.
- **Keep output deterministic and bounded**: SSRF checks must cover every redirect hop and DNS result; no new network access without the safe-fetch path; no secrets in logs or tool errors.
- **Run `npm run privacy-audit` and `SKIP_DOCKER=1 npm test` before committing.** Commit messages are concise English (conventional style); PRs target `main` and must wait for green CI.
