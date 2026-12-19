import { readFileSync } from 'node:fs';

export const fixture = (name: string): string => readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8');

export const PAGE_CLEAN = fixture('page-clean.html');
export const PAGE_BROKEN = fixture('page-broken.html');
export const ROBOTS_AI_ALLOW = fixture('robots-ai-allow.txt');
export const ROBOTS_WILDCARD_BLOCK = fixture('robots-wildcard-block.txt');
export const LLMS_VALID = fixture('llms-valid.txt');
export const LLMS_MALFORMED = fixture('llms-malformed.txt');

export const BASE_URL = 'https://northwind.example/';
