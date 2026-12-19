/** Small text helpers shared by the analyzers (deterministic, no locale dependence). */

export function collapseWhitespace(value: string): string {
    return value.replace(/\s+/g, ' ').trim();
}

export function truncate(value: string, max: number): string {
    return value.length <= max ? value : `${value.slice(0, Math.max(0, max - 1))}…`;
}

export function roundTo(value: number, digits: number): number {
    const factor = 10 ** digits;
    return Math.round(value * factor) / factor;
}

export function clamp(value: number, min: number, max: number): number {
    return Math.min(max, Math.max(min, value));
}

/** Count words in a whitespace-separated string (ASCII + CJK-aware: every CJK character counts as one word). */
export function countWords(text: string): number {
    const cjk = (text.match(/[\u3400-\u9fff\uf900-\ufaff\u3040-\u30ff\uac00-\ud7af]/g) ?? []).length;
    const latin = text.replace(/[\u3400-\u9fff\uf900-\ufaff\u3040-\u30ff\uac00-\ud7af]/g, ' ').split(/\s+/).filter(Boolean).length;
    return cjk + latin;
}

export function toPercent(ratio: number, digits = 1): number {
    return roundTo(ratio * 100, digits);
}
