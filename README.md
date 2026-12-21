# GEO + WCAG 2.2 AA Audit MCP Server — llms.txt, AI-crawler robots.txt matrix, accessibility quick-check

**Audit any web page for AI-search visibility (GEO) and accessibility in three MCP tool calls: an AI-crawler robots.txt matrix for 12 crawlers, an `llms.txt` spec check, structured-data extractability, a 15-rule WCAG 2.2 AA static quick-check with copy-paste HTML patches, plus a ready-to-deploy `/llms.txt` draft and a one-page B2B teaser audit card.** Runs as an **Apify Standby-mode MCP server with Pay-Per-Event pricing ($0.02–$0.03 per tool call)** or locally over **stdio** for Claude Desktop, Cursor, Claude Code, Antigravity and CI agents. Pure HTTP + HTML parsing — no browser, no JavaScript rendering — so every call is fast, deterministic and cheap.

- **Apify Standby MCP endpoint:** `https://mcp.apify.com/YOUR_ACTOR_ID/llms-geo-audit-mcp` (Streamable HTTP, JSON-RPC 2.0; also plain `POST /mcp`)
- **Local stdio:** `node dist/stdio.js` from a checkout (`npx apify-llms-geo-audit-mcp` once published to npm)
- **3 tools**, structured JSON output (`structuredContent` + a human-readable text summary), deterministic results, crawler list and WCAG mappings reviewed 2026-12

| Tool | Event | Price |
|---|---|---|
| `audit_geo_ai_readiness` | `tool-call-geo-audit` | **$0.02 / call** |
| `quickcheck_wcag22_html` | `tool-call-wcag-quickcheck` | **$0.02 / call** |
| `generate_llms_txt_and_teaser` | `tool-call-llmsteaser-generate` | **$0.03 / call** |

No charge is made when the input fails schema validation (the handler never runs). Every successful charge is returned in the `billing` block of the result: `chargedUsd` is the real charge (`null` in dry-run mode) and `wouldChargeUsd` is the nominal amount at the event price.

---

## Quick start

Requires Node.js >= 22.18 (CI runs Node 22).

```bash
npm ci                                   # install from package-lock.json
npm run build && node dist/stdio.js      # build and start the local stdio MCP server
SKIP_DOCKER=1 npm test                   # build + test suite without building Docker images
```

`npm test` without `SKIP_DOCKER=1` also runs the Docker build/smoke test when Docker is available. Run the privacy audit separately with `npm run privacy-audit`.

---

## Why (the problem)

Two budgets are colliding on the same web pages in 2026:

| Budget | What buyers check | What breaks |
|---|---|---|
| **GEO — Generative Engine Optimization** | B2B buyers ask ChatGPT, Claude and Perplexity to shortlist vendors; the assistants look for `/llms.txt` first and only cite pages their crawlers may read | `robots.txt` written for Google only: a blanket `Disallow: /` silently blocks `OAI-SearchBot`, `PerplexityBot` and `Claude-SearchBot`; no `llms.txt`; thin client-rendered HTML with no JSON-LD |
| **EAA — European Accessibility Act (WCAG 2.2 AA / EN 301 549)** | EU-facing e-commerce and digital services must be accessible; overlays are explicitly not accepted, the code must change | unlabeled inputs, images without `alt`, clickable `div`s that cannot be operated by keyboard, `user-scalable=no`, missing `lang`/`title` |

Agency audits cost €1,500–$5,000 and take weeks. This MCP server gives an agent the same first-pass checks in milliseconds and hands back **the exact patch to paste**, so a developer can fix the top issues before a human keyboard / screen-reader pass.

## MCP Tools

### 1. `audit_geo_ai_readiness`

**Input** — live (`url`) or fully offline (`baseUrl` + `html` + optional `robotsTxt`, `llmsTxt`, `llmsFullTxt`):

```json
{ "url": "https://example.com" }
```

```json
{ "baseUrl": "https://example.com", "html": "<!doctype html>…", "robotsTxt": "User-agent: *\nDisallow: /", "llmsTxt": "# Example\n\n> …" }
```

**What it evaluates**

- `robots.txt` for **12 AI crawlers** — `GPTBot`, `OAI-SearchBot`, `ChatGPT-User`, `ClaudeBot`, `Claude-SearchBot`, `anthropic-ai`, `PerplexityBot`, `Google-Extended`, `Applebot-Extended`, `CCBot`, `Bytespider`, `Meta-ExternalAgent` — parsed per RFC 9309 (comment stripping, case-insensitive, longest-match, `Allow` wins ties, empty-group idiom). Every crawler gets `allowed`, a `basis` (`explicit-allow`, `explicit-disallow`, `wildcard-allow`, `wildcard-disallow`, `no-rule`, `empty-group`) and the matched rule with its line number. **Accidental blocks of the three search crawlers are P0 findings** — they remove the site from ChatGPT search, Perplexity and Claude answers.
- `/llms.txt` against the **llmstxt.org** proposal: exactly one H1, blockquote summary (≤ 300 chars), H2 sections each with markdown links, `(optional)` markers, link descriptions, no H3+/bare URLs/free text. `/llms-full.txt` presence is reported separately.
- **Structured data & extractability**: `<title>` (15–70 chars), meta description (50–170), `rel="canonical"`, OpenGraph (6 properties), JSON-LD `@type`s (`Organization`, `SoftwareApplication`, `FAQPage`, `Product`, `Article` are the high-value types, `@graph` supported), `<main>`/`<article>` landmarks, `<html lang>`, single `<h1>`, text-to-HTML ratio, image `alt` coverage, `noindex` detection.

**Output (structuredContent, abbreviated)**

```json
{
  "target": { "url": "https://example.com", "host": "example.com", "mode": "live", "pageStatus": 200, "pageTitle": "…" },
  "geoScore": 37, "grade": "F",
  "scoreBreakdown": { "crawlers": 0, "llmsTxt": 23, "structuredData": 12, "semantic": 2, "coverageMax": 100 },
  "robots": { "status": "ok", "groupCount": 2, "wildcardDisallowRoot": true, "sitemaps": [] },
  "crawlerMatrix": [
    { "crawler": "OAI-SearchBot", "vendor": "OpenAI", "role": "search", "allowed": false, "basis": "wildcard-disallow", "matchedRule": "Disallow: / (line 3)", "isSearchCrawler": true, "accidentalSearchBlock": true },
    { "crawler": "PerplexityBot", "vendor": "Perplexity", "role": "search", "allowed": true, "basis": "explicit-allow", "isSearchCrawler": true, "accidentalSearchBlock": false }
  ],
  "llmsTxt": { "present": true, "status": "present", "grade": "A", "compliant": true, "totalLinks": 5, "sections": [{ "heading": "Docs", "optional": false, "linkCount": 2 }] },
  "structuredData": { "title": "…", "metaDescription": null, "canonical": null, "og": { "count": 0 }, "jsonLd": { "types": [], "targetTypes": [] }, "semantic": { "hasMain": false, "lang": null, "h1Count": 0, "textToHtmlRatio": 0.04 } },
  "findings": [
    { "id": "ROBOTS-SEARCH-BLOCK-OAI-SEARCHBOT", "priority": "P0", "category": "robots", "title": "OAI-SearchBot (OpenAI) is blocked — the site cannot appear in ChatGPT search", "detail": "…", "evidence": "wildcard-disallow — Disallow: / (line 3)", "fix": "User-agent: OAI-SearchBot\nAllow: /" }
  ],
  "checked": { "crawlers": 12, "crawlerTokens": ["…"], "llmsTxtSpec": "llmstxt.org", "rulesVerifiedOn": "2026-12" },
  "billing": { "mode": "apify", "chargedUsd": 0.02, "wouldChargeUsd": 0.02, "events": [{ "eventName": "tool-call-geo-audit", "count": 1, "chargedCount": 1, "eventPriceUsd": 0.02 }] }
}
```

**Scoring (0–100 → A ≥ 90, B ≥ 80, C ≥ 70, D ≥ 60, F):** AI crawlers 30 (−8 per blocked search crawler, −4 per other), `llms.txt` 25, structured data 30, semantic/extractability 15. When `robotsTxt`/`llmsTxt` are not supplied in offline mode their points are excluded and the score is normalised over the available components (`scoreBreakdown.coverageMax`).

### 2. `quickcheck_wcag22_html`

**Input** — raw HTML (deterministic, offline) or a URL:

```json
{ "html": "<!doctype html><html>…</html>", "url": "https://example.com" }
```

**15 deterministic WCAG 2.2 AA static rules**, each mapped to the exact Success Criterion:

| # | Rule | Criterion | Level | Impact | Flags |
|---|---|---|---|---|---|
| 1 | Document language | 3.1.1 Language of Page | A | serious | missing / empty / invalid `<html lang>` |
| 2 | Page title | 2.4.2 Page Titled | A | critical | missing or empty `<title>` |
| 3 | Viewport zoom | 1.4.4 Resize text | AA | serious | `user-scalable=no`, `maximum-scale` < 2 |
| 4 | Image alternative text | 1.1.1 Non-text Content | A | critical | `<img>` without `alt`, filename-as-alt (`IMG_1234.jpg`, `logo.png`, "image") |
| 5 | Form control labels | 3.3.2 Labels or Instructions (+1.3.1, 4.1.2) | A | critical | `input`/`select`/`textarea` without `label[for]`, wrapping `<label>`, `aria-label`, `aria-labelledby` or `title` |
| 6 | Empty links / icon-only buttons | 2.4.4 Link Purpose (+4.1.2) | A | serious | no accessible name, no `alt` on inner image |
| 7 | Positive tabindex | 2.4.3 Focus Order | A | serious | `tabindex > 0` |
| 8 | Clickable non-interactive elements | 2.1.1 Keyboard (+4.1.2) | A | critical | `div`/`span` with `onclick` lacking `role="button"`, `tabindex="0"` or a key handler |
| 9 | Bypass blocks | 2.4.1 Bypass Blocks | A | serious | neither a `<main>` landmark nor a skip-to-content link |
| 10 | Heading structure | 1.3.1 Info and Relationships (+2.4.6) | A | moderate | no `<h1>`, skipped levels (`h1 → h4`) |
| 11 | Frame title | 4.1.2 Name, Role, Value | A | serious | `<iframe>` without a meaningful `title` |
| 12 | Duplicate ids | 4.1.2 Name, Role, Value | A | serious | repeated `id`s, with the `label[for]` / `aria-labelledby` / in-page links they break |
| 13 | Non-descriptive link text | 2.4.4 Link Purpose (In Context) | A | moderate | "click here", "read more", "here", "learn more"… |
| 14 | Table headers | 1.3.1 Info and Relationships | A | serious | data table without `<th>`, `<caption>` or an accessible name |
| 15 | Autoplaying media | 1.4.2 Audio Control | A | serious | `<video>`/`<audio autoplay>` neither `muted` nor `controls` |

**Output (abbreviated)**

```json
{
  "wcagQuickScore": 12,
  "summary": { "critical": 3, "serious": 5, "moderate": 2, "violations": 10, "rulesTriggered": 10, "rulesChecked": 15 },
  "violations": [
    {
      "ruleId": "img-alt", "ruleName": "Image alternative text", "criterion": "1.1.1", "criterionTitle": "Non-text Content", "level": "A", "impact": "critical",
      "message": "<img src=\"/img/IMG_1234.jpg\"> has no alt attribute",
      "selector": "#content > img:nth-of-type(1)", "line": 18, "snippet": "<img src=\"/img/IMG_1234.jpg\">",
      "patch": { "before": "<img src=\"/img/IMG_1234.jpg\">", "after": "<img src=\"/img/IMG_1234.jpg\" alt=\"Describe what IMG 1234 shows\">", "note": "Describe what the image conveys; use alt=\"\" only for purely decorative images." }
    }
  ],
  "passedRules": [{ "ruleId": "doc-title", "ruleName": "Page title", "criterion": "2.4.2" }],
  "truncated": false, "totalCount": 10,
  "disclaimer": "Static HTML quick-check only: it complements — does not replace — manual keyboard navigation … Not legal advice."
}
```

**Score:** 100 − Σ per-rule weight (critical 20, serious 10, moderate 4) × min(1 + 0.5 × (instances − 1), 3). A clean page scores 100. `structuredContent.violations` is capped at 200 per rule and 500 in total (`truncated: true` + `totalCount`); `summary` and the score always use the full counts, and analysis yields to the event loop between rules.

### 3. `generate_llms_txt_and_teaser`

**Input** — a URL (live) or offline `baseUrl` + `html`, with optional `robotsTxt`, `llmsTxt`, `brandName`, `tagline`:

```json
{ "url": "https://example.com", "brandName": "Example", "tagline": "One-sentence description of the product." }
```

**Output**

```json
{
  "llmsTxtFileName": "/llms.txt",
  "llmsTxt": "# Example\n\n> One-sentence description…\n\n## Docs\n\n- [Getting started](https://example.com/docs): Getting started: what the reader will learn or configure.\n\n## Pricing\n\n- [Pricing](https://example.com/pricing): Pricing: included features and who each plan is for.\n",
  "extracted": { "title": "Example", "summary": "…", "brandName": "Example", "linkCount": 12, "categories": [{ "name": "Docs", "optional": false, "links": [{ "label": "Getting started", "href": "https://example.com/docs", "description": "…" }] }] },
  "existingLlmsTxt": { "present": false, "compliant": false, "grade": null },
  "scores": { "geoScore": 41, "geoGrade": "F", "wcagScore": 55, "crawlersAllowed": 12, "crawlersChecked": 12, "critical": 1, "serious": 3, "moderate": 2 },
  "topRedFlags": [
    { "rank": 1, "source": "GEO", "priority": "P0", "title": "No /llms.txt — AI assistants have no curated entry point for your product", "evidence": "GET https://example.com/llms.txt → 404", "fix": "# Example\n\n> …\n\n## Docs\n…" }
  ],
  "teaser": "# AI Search Readiness & Accessibility — Teaser Audit Card\n\n**Site:** example.com · **URL:** https://example.com · **Method:** static HTML analysis…\n\n| GEO / AI-citation readiness | WCAG 2.2 AA quick-check | AI crawlers allowed | Accessibility red flags |\n|---|---|---|---|\n| **41/100** (grade F) | **55/100** | 12/12 | 1 critical · 3 serious · 2 moderate |\n\n## Top 3 red flags\n…",
  "disclaimer": "Static HTML quick-check only…"
}
```

The draft is built from the page's real navigation and anchors, classified into `Docs`, `Pricing`, `Product`, `Blog`, `About` and `Legal (optional)` sections by URL path, with a description on every link; the rendered draft itself passes the `llms.txt` grader with grade A. The teaser card merges GEO findings (P0/P1/P2) and WCAG violations (critical/serious/moderate), ranks them by severity and lists the **top 3 with evidence and fix snippets** — the material for an ethical, evidence-based proposal. The text content of the tool result is the teaser card itself.

## Run it

### On Apify (Standby-mode MCP server) — 3 steps

1. **Link this directory to an Actor** — `.actor/actor.json` already names it (`llms-geo-audit-mcp`, `"webServerMcpPath": "/mcp"`), and `.actor/pay_per_event.json` / `.actor/input_schema.json` carry the pricing and input schema. Verify locally first, then initialise:
   ```bash
   npm ci && npm run build && SKIP_DOCKER=1 npm test   # install, strict build, full test suite (no Docker)
   apify init                                # links the directory to the Actor (creates it on first run)
   ```
2. **Push the image**: `cd <actor-dir> && apify push`. In the Apify Console open the Actor → **Settings** → enable **Standby mode** (idle timeout 60 s is enough, memory 512 MB), and under **Pricing** confirm the Pay-Per-Event events `tool-call-geo-audit` ($0.02), `tool-call-wcag-quickcheck` ($0.02), `tool-call-llmsteaser-generate` ($0.03) — they must match `.actor/pay_per_event.json` and `src/billing/ppe.ts` exactly.
3. **Connect any MCP client** to `https://mcp.apify.com/<actor-id>/llms-geo-audit-mcp` (Claude, Cursor, or the Apify MCP gateway / `mcp-remote`). Each `tools/call` is charged through `Actor.charge()` **before** the work runs; the `X-Actor-Request-ID` header sent by the platform is forwarded so multi-tenant Standby Actors bill the right caller. A failed charge returns an `isError` result and never serves unpaid work.

`GET /` is the readiness probe (also answers the `x-apify-container-server-readiness-probe` header), `GET /health` returns JSON with the billing summary, `POST /mcp` speaks Streamable HTTP (JSON responses by default; set Actor input `mcpJsonResponse=false` for SSE), `GET /mcp` opens the standalone SSE stream, `DELETE /mcp` ends a session. Idle sessions are swept after 30 minutes, concurrent sessions are capped (default 256, excess `initialize` returns 503), and SIGTERM shuts the server down gracefully.

### Locally (stdio)

```bash
npm install
npm run build
node dist/stdio.js            # add to Claude Desktop / Cursor: {"command": "node", "args": ["/path/to/dist/stdio.js"]}
```

Environment: `GEO_MCP_LOG_LEVEL=debug|info|warn|error`, `GEO_MCP_BILLING_LOG=<path>` (JSON-Lines dry-run telemetry, default `<os tmpdir>/apify-llms-geo-audit-mcp/billing-dryrun.jsonl`). stdout carries MCP traffic only; logs go to stderr. For an HTTP server locally: `node dist/http-standby.js` (binds `127.0.0.1:3000`, or `0.0.0.0` when `ACTOR_WEB_SERVER_PORT` is set / `APIFY_IS_AT_HOME=1`; override with `GEO_MCP_HOST`).

### Docker

```bash
docker build -t llms-geo-audit-mcp .
docker run --rm -p 127.0.0.1:3000:3000 -e ACTOR_WEB_SERVER_PORT=3000 llms-geo-audit-mcp
curl -s localhost:3000/health
```

## Safety, privacy and limits

- **SSRF guard on every fetch**: only public `http(s)` URLs — loopback (`127.0.0.0/8`, `::1`), RFC 1918 (`10/8`, `172.16/12`, `192.168/16`), link-local (`169.254/16`, `fe80::/10`), CGNAT, multicast/reserved ranges, IPv4-mapped IPv6 forms and internal hostnames (`localhost`, `*.local`, `*.internal`, `*.arpa`, single-label hosts) are rejected before any request; every redirect hop is re-validated and the hostname's DNS answers must be public too; the validated address is pinned into the actual connection lookup (no second DNS resolution / rebinding window). 8 s timeout, 1 MiB response cap, 5 redirects, a polite `User-Agent`, no cookies, no JavaScript execution. Pass raw `html` for anything that must stay offline.
- **No data is stored** by the Actor beyond the in-memory session and the dry-run telemetry file (local mode only).
- **Static analysis is a first pass.** The quick-check covers the rule-derivable part of WCAG 2.2 AA; keyboard operation, screen-reader output, contrast, focus visibility and user testing need a human pass for an EAA / EN 301 549 conformance statement. Results are technical findings and fix suggestions, not legal advice. `Google-Extended` and `Applebot-Extended` are opt-in controls, not crawlers; blocking training crawlers (`GPTBot`, `CCBot`, …) may be deliberate and is reported as P2 "intentional?".
- The crawler list, llmstxt.org rules and WCAG mappings were last reviewed in 2026-12 (`checked.rulesVerifiedOn`).

## Development

```bash
npm run build          # tsc strict build (exit 0)
npm test               # build + node --test: SSRF, robots, llms.txt, 15 WCAG rules (positive + negative), GEO audit, generator, PPE, privacy, stdio E2E, HTTP standby E2E, Docker build + smoke (container removed afterwards)
npm run test:unit      # everything except the E2E and Docker tests
npm run test:docker    # docker build + live smoke test only (SKIP_DOCKER=1 disables it inside npm test)
npm run smoke:docker   # docker build -t mcp-smoke:ci . + scripts/docker-smoke.mjs: live JSON-RPC smoke test (readiness, health, initialize, tools/call, SSRF / malformed-input checks)
npm run privacy-audit  # zero-leak scan of the repository (exits 1 on any hit)
```

GitHub Actions (`.github/workflows/ci.yml`) runs `npm ci`, typecheck, `npm test` (Docker test skipped) and the privacy audit on every push to `main` and every pull request, plus the Docker build + `scripts/docker-smoke.mjs` smoke test against the built image.

Layout: `src/geo` (robots parser, llms.txt grader, structured data, audit), `src/wcag` (15 rules, runner), `src/generator` (llms.txt draft + teaser), `src/net` (SSRF guard, safe fetch), `src/billing` (Pay-Per-Event metering, request context), `src/server.ts` (McpServer with the three tools), `src/http-standby.ts`, `src/stdio.ts`. MIT licensed.
