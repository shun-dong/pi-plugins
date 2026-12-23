// Adapted from @mzwing/pi-permission-auto-review 1.0.2 (MIT).
const TRUNCATION_TAG = '\n...[truncated]...\n';
export const jsonBytes = value => Buffer.byteLength(JSON.stringify(value));
export function approximateTokens(text) {
    return Math.ceil(text.length / 4);
}
export function serializeUnknown(value) {
    if (typeof value === 'string') {
        return value;
    }
    try {
        return JSON.stringify(value);
    } catch  {
        return String(value);
    }
}
export function truncateToCharacters(text, maxCharacters) {
    if (text.length <= maxCharacters) {
        return text;
    }
    const available = Math.max(0, maxCharacters - TRUNCATION_TAG.length);
    const headLength = Math.floor(available * 0.7);
    const tailLength = available - headLength;
    return `${text.slice(0, headLength)}${TRUNCATION_TAG}${text.slice(text.length - tailLength)}`;
}
export function truncateToFit(text, maxCharacters, render) {
    if (render(text).length <= maxCharacters) {
        return text;
    }
    let lower = 0;
    let upper = Math.min(text.length, maxCharacters);
    let fitted = truncateToCharacters(text, 0);
    while(lower <= upper){
        const middle = Math.floor((lower + upper) / 2);
        const candidate = truncateToCharacters(text, middle);
        if (render(candidate).length <= maxCharacters) {
            fitted = candidate;
            lower = middle + 1;
        } else {
            upper = middle - 1;
        }
    }
    return fitted;
}
