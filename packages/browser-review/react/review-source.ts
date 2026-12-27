import { useMemo } from "react";

export function useReviewSource(token: string, revision: string | number, readable: boolean) {
    return useMemo(() => {
        if (!readable) return undefined;
        return async (query: Record<string, string>, signal: AbortSignal) => {
            const params = new URLSearchParams({ ...query, revision: String(revision) });
            if (token) params.set("token", token);
            const response = await fetch(`/api/file-content?${params}`, { signal });
            if (!response.ok) {
                const body = await response.json();
                throw new Error(body.error || "The review source is unavailable.");
            }
            return response.json();
        };
    }, [token, revision, readable]);
}

export type ReviewSource = NonNullable<ReturnType<typeof useReviewSource>>;
