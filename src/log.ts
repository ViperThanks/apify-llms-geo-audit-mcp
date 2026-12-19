/**
 * Structured logging that never touches stdout.
 *
 * stdout is the MCP message channel in stdio mode, so every diagnostic line goes to stderr
 * as a single JSON object. Set `GEO_MCP_LOG_LEVEL` to `debug` | `info` | `warn` | `error`.
 */

type LogLevel = 'debug' | 'info' | 'warn' | 'error';

const LEVEL_ORDER: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 };

function configuredLevel(): LogLevel {
    const raw = (process.env.GEO_MCP_LOG_LEVEL ?? 'info').toLowerCase();
    return raw === 'debug' || raw === 'warn' || raw === 'error' ? raw : 'info';
}

let currentLevel = configuredLevel();

export function setLogLevel(level: LogLevel): void {
    currentLevel = level;
}

export function isLogEnabled(level: LogLevel): boolean {
    return LEVEL_ORDER[level] >= LEVEL_ORDER[currentLevel];
}

export function log(level: LogLevel, message: string, fields: Record<string, unknown> = {}): void {
    if (!isLogEnabled(level)) return;
    const line = JSON.stringify({ ts: new Date().toISOString(), level, message, ...fields });
    process.stderr.write(`${line}\n`);
}

export const logger = {
    debug: (message: string, fields?: Record<string, unknown>) => log('debug', message, fields),
    info: (message: string, fields?: Record<string, unknown>) => log('info', message, fields),
    warn: (message: string, fields?: Record<string, unknown>) => log('warn', message, fields),
    error: (message: string, fields?: Record<string, unknown>) => log('error', message, fields),
};
