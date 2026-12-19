import { pathToFileURL } from 'node:url';

/** True when `moduleUrl` is the entry module of the current Node process. */
export function isMain(moduleUrl: string): boolean {
    const entry = process.argv[1];
    if (!entry) return false;
    try {
        return pathToFileURL(entry).href === moduleUrl;
    } catch {
        return false;
    }
}
