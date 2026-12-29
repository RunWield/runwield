export const DEFAULT_REMOTE_MAX_REQUEST_BYTES = 5 * 1024 * 1024;

export function parseMaxRequestBytes(value: string | undefined, fallback = DEFAULT_REMOTE_MAX_REQUEST_BYTES): number {
    if (value === undefined || value.trim() === "") return fallback;
    const bytes = Number(value);
    if (!Number.isSafeInteger(bytes) || bytes < 1024 || bytes > 100 * 1024 * 1024) {
        throw new Error("RUNWIELD_REMOTE_MAX_REQUEST_BYTES must be an integer from 1024 to 104857600.");
    }
    return bytes;
}

export function parseRetentionDays(value: string | undefined): number | undefined {
    if (value === undefined || value.trim() === "" || value.trim() === "0") return undefined;
    const days = Number(value);
    if (!Number.isSafeInteger(days) || days < 1 || days > 3650) {
        throw new Error("RUNWIELD_REMOTE_RETENTION_DAYS must be a positive integer number of days, or 0/unset.");
    }
    return days;
}
