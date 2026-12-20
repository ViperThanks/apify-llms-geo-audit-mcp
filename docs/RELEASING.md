# Releasing

This document describes the versioning, tagging and packaging conventions for `apify-llms-geo-audit-mcp`. It does not add new release automation; it references the existing build, test and smoke scripts in this repository.

## Versioning and tags

- Follow [Semantic Versioning](https://semver.org/spec/v2.0.0.html): `MAJOR.MINOR.PATCH`.
  - `MAJOR`: incompatible changes to tool names, input/output schemas, billing events or the MCP contract.
  - `MINOR`: backwards-compatible tools, rules, checks or features.
  - `PATCH`: backwards-compatible bug fixes, documentation and dependency updates.
- Release tags use the `vMAJOR.MINOR.PATCH` form (for example `v0.1.0`), are annotated, and point at a commit on `main`.
- Tags are immutable once pushed: never move or delete a published tag; ship a new patch release instead.
- Pre-releases, if ever needed, use a suffix such as `v0.2.0-rc.1` and must be marked as a pre-release on GitHub.
- Keep `package.json` `version` and the release tag in sync. The Actor manifest version in `.actor/actor.json` is documented separately by Apify and must be reviewed alongside the package version.
- Do not bump the version as part of ordinary documentation/foundation/CI changes; releases happen only in a dedicated release change.

## Changelog

- `CHANGELOG.md` follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).
- Every user-visible change lands under `## [Unreleased]` in one of `Added`, `Changed`, `Deprecated`, `Removed`, `Fixed` or `Security`.
- When preparing a release, move the `Unreleased` entries under a new `## [X.Y.Z] - YYYY-MM-DD` heading and leave an empty `Unreleased` section at the top.
- GitHub release notes are categorized by `.github/release.yml`; apply matching PR labels (`breaking-change`, `feature`, `enhancement`, `bug`, `fix`, `documentation`, `dependencies`, `ci`, or `skip-changelog`).

## Release checklist

Run from a clean checkout of `main`:

```bash
npm ci
npm run typecheck
SKIP_DOCKER=1 npm test
npm run privacy-audit
```

Optional, when Docker is available and image pulls are permitted:

```bash
npm run smoke:docker
```

Then:

1. Update `CHANGELOG.md` and `package.json` version (release PR only).
2. Commit with an English message such as `chore(release): vX.Y.Z` and merge through green CI.
3. Create an annotated tag on `main`:

   ```bash
   git tag -a vX.Y.Z -m "vX.Y.Z"
   git push origin vX.Y.Z
   ```

4. Publish the GitHub Release for the tag; GitHub generates categorized notes from `.github/release.yml` and the merged PR labels.

## Packaging and signing

- **Build artifact**: `npm run build` compiles `src/` to `dist/` with `tsc`. The published package whitelist in `package.json` `files` is `dist`, `README.md` and `LICENSE`.
- **npm package**: prepared with `npm pack` from a clean, verified tree; it is not published automatically by this repository's CI.
- **Docker image**: built from `Dockerfile` (multi-stage Node 22 Alpine). The existing smoke path is:
  - `scripts/docker-smoke.mjs` — starts the built image, checks readiness, `/health`, `POST /mcp`, `tools/list`, a dry-run billed `tools/call`, and adversarial inputs; removes its container in a `finally` block.
  - `npm run smoke:docker` — builds tag `mcp-smoke:ci` and runs the script against it.
- **Privacy gate**: `scripts/privacy-audit.mjs` (`npm run privacy-audit`) scans the tree for credentials, personal paths, personal hostnames and non-reserved IPs before release.
- **Signing**: this repository does not currently include a packaging or signing script, and no signing keys or credentials are stored in the repository. Do not add release-signing logic or keys as part of documentation or foundation changes; treat any future signing setup as a separate, reviewed change with credentials supplied by CI secrets.
- **Apify packaging**: deploying the Actor uses the Apify CLI (`apify push`) against `.actor/` and `Dockerfile`; this is a platform operation and is not performed by the repository's CI. See `README.md` for the Actor pricing/standby setup.
