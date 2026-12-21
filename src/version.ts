/** Package/version constants shared by the server, transports and billing telemetry. */
export const PACKAGE_NAME = 'apify-llms-geo-audit-mcp';
export const PACKAGE_VERSION = '0.1.1';
export const SERVER_NAME = 'llms-geo-audit-mcp';

/** Polite crawler user-agent used for every outbound HTTP request. */
export const USER_AGENT = `${SERVER_NAME}/${PACKAGE_VERSION} (+standby-mcp; polite single-page fetch; contact via the Apify Store listing)`;

/** Month in which the AI crawler list, llmstxt.org rules and WCAG mappings were last reviewed. */
export const RULES_VERIFIED_ON = '2026-12';
