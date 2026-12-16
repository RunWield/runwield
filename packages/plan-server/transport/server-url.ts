import type { JsonValue } from "@runwield/parsing/jsonc";

export function normalizeServerUrl(value: string): string {
    const message = "Expected an HTTP or HTTPS Plan Server URL without credentials, query or fragment.";
    let url;
    try {
        url = new URL(value);
    } catch {
        throw new Error(message);
    }
    if (!["https:", "http:"].includes(url.protocol) || url.username || url.password || /[?#]/.test(url.href)) {
        throw new Error(message);
    }
    return url.href.replace(/\/+$/, "");
}

export function normalizePlanServerUrl(value: JsonValue | undefined): string {
    if (typeof value !== "string") throw new Error("Expected a Plan Server URL.");
    return normalizeServerUrl(value);
}
