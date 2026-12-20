## Summary

What does this PR change and why?

## Changes

-

## Verification

- [ ] `npm ci`
- [ ] `npm run typecheck`
- [ ] `SKIP_DOCKER=1 npm test`
- [ ] `npm run privacy-audit`
- [ ] `npm run smoke:docker` (if the image or HTTP/MCP surface changed; requires Docker)

## Checklist

- [ ] No secrets, tokens, personal absolute paths, internal IPs or personal hostnames in tracked files.
- [ ] Tests were added or updated for behavior changes; docs (`README.md`, `CHANGELOG.md`) updated when user-visible.
- [ ] `.actor/` pricing/schema and `src/billing/ppe.ts` stay in sync if billing or inputs changed.
- [ ] No version bump or release/tag is included unless this is a dedicated release PR.
