import { useMemo } from "react";

type DesktopReviewSource = (query: Record<string, string>) => Promise<import("@runwield/acp/workspace-contract").WorkspaceCodeReviewResults["readFile"]>;

export function useReviewSource(token: string | undefined, revision: string | number, readable: boolean, desktopRead?: DesktopReviewSource) {
    return useMemo(() => {
        if (!readable) return undefined;
        return async (query: Record<string, string>, signal: AbortSignal) => {
            if (desktopRead) {
                const result = await desktopRead(query);
                signal.throwIfAborted();
                return result;
            }
            const params = new URLSearchParams({ ...query, revision: String(revision) });
            if (token) params.set("token", token);
            const response = await fetch(`/api/file-content?${params}`, { signal });
            if (!response.ok) {
                const body = await response.json();
                throw new Error(body.error || "The review source is unavailable.");
            }
            return response.json();
        };
    }, [token, revision, readable, desktopRead]);
}

export type ReviewSource = NonNullable<ReturnType<typeof useReviewSource>>;
