import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { CodeReviewSurface } from "@runwield/browser-review/react/CodeReviewSurface";
import { RunWieldButton } from "@runwield/design-system/components/react/RunWieldPrimitives";
import type { WorkspaceCodeReviewDisplay } from "@runwield/acp/workspace-contract";
import type { CodeReviewAddress, DesktopCodeReviewClient, DesktopCodeReviewRequests } from "../../workspace/client/code-review-client.ts";

interface CodeReviewWorkbenchProps {
    client: DesktopCodeReviewClient;
    address: CodeReviewAddress;
    connected: boolean;
    connectionId: string;
    available: boolean;
    onReturn(): void;
    onFinish(): void;
}

export function CodeReviewWorkbench({ client, address, connected, connectionId, available, onReturn, onFinish }: CodeReviewWorkbenchProps) {
    const [openedConnectionId] = useState(connectionId);
    const [display, setDisplay] = useState<WorkspaceCodeReviewDisplay | null>(null);
    const [error, setError] = useState("");
    const [loading, setLoading] = useState(false);
    const [refreshEpoch, setRefreshEpoch] = useState(0);
    const uncertain = useRef<DesktopCodeReviewRequests["resolveDecision"] | null>(null);
    const reviewWindow = useRef<HTMLElement>(null);
    const scope = JSON.stringify([address.projectId, address.sessionId, address.operationId]);
    useEffect(() => {
        const previous = document.activeElement;
        reviewWindow.current?.focus();
        return () => { if (previous instanceof HTMLElement) requestAnimationFrame(() => previous.focus()); };
    }, []);
    useEffect(() => {
        if (!available || !connected || display) return;
        let current = true;
        setLoading(true);
        setError("");
        void client.read(address).then((result) => {
            if (current && !("status" in result)) setDisplay(result);
        }).catch((cause: Error) => {
            if (current) setError(cause.message);
        }).finally(() => { if (current) setLoading(false); });
        return () => { current = false; };
    }, [available, connected, address, refreshEpoch]);

    const readFile = useCallback((interactionId: string, documentRevision: string, query: Record<string, string>) => {
        const { path, oldPath, definition, language, side } = query;
        return client.readFile({ ...address, interactionId, documentRevision, path, oldPath, definition, language,
            side: side === "old" || side === "new" ? side : undefined });
    }, [address, client]);
    const readImage = useCallback(async (interactionId: string, documentRevision: string, input: string | URL | Request) => {
        const url = new URL(input instanceof Request ? input.url : input, "runwield://app/");
        const path = url.searchParams.get("path");
        const side = url.searchParams.get("side");
        if (url.pathname !== "/api/review-image" || !path || (side !== "old" && side !== "new"))
            return Response.json({ reason: "not-image" }, { status: 400 });
        try {
            const result = await client.readImage({ ...address, interactionId, documentRevision, path, side });
            const bytes = Uint8Array.from(atob(result.base64), (byte) => byte.charCodeAt(0));
            return new Response(bytes, { headers: result.headers });
        } catch (error) {
            const message = error instanceof Error ? error.message : "Image unavailable.";
            const tooLarge = message.includes("transfer limit");
            return Response.json({ reason: tooLarge ? "too-large" : "unavailable", error: message }, { status: tooLarge ? 413 : 404 });
        }
    }, [address, client]);
    const desktopReview = useMemo(() => ({
        connected,
        openedConnectionId,
        draftScope: scope,
        // A runtime restart can assign a new operation to this saved Session and Plan.
        recoveryScope: JSON.stringify([address.projectId, address.sessionId, display?.planName]),
        assetOrigin: "runwield://app/",
        refreshEpoch,
        finish: onFinish,
        read: (interactionId: string, afterRequestId?: string) => client.read({ ...address, interactionId, afterRequestId }),
        readFile,
        readImage,
        async decide(interactionId: string, documentRevision: string, requestId: string,
            input: Omit<DesktopCodeReviewRequests["decide"], keyof DesktopCodeReviewRequests["resolveDecision"] | "documentRevision">) {
            if (!connected) throw new Error("The runtime is disconnected. Code Review input was not sent.");
            if (uncertain.current) throw new Error("The previous Code Review decision could not be confirmed. Check the Session before sending again.");
            const receipt = { ...address, interactionId, requestId };
            try {
                const result = await client.decide({ ...receipt, documentRevision, ...input });
                if (result.status === "accepted") return;
            } catch (error) {
                // A named refusal is a definite answer. Resolve only a lost transport reply.
                if (error instanceof Error && !/runtime|closed|disconnect|connection/i.test(error.message)) throw error;
            }
            uncertain.current = receipt;
            const recorded = await client.resolveDecision(receipt).catch(() => ({ status: "unknown" }));
            if (recorded.status === "accepted") {
                uncertain.current = null;
                return;
            }
            throw new Error("The Code Review decision could not be confirmed. Your draft was kept.");
        },
    }), [address, client, connected, display?.planName, onFinish, openedConnectionId, readFile, readImage, refreshEpoch, scope]);

    return <section ref={reviewWindow} className="desktop-plan-review desktop-code-review" aria-label="Code Review window" tabIndex={-1}>
        <header className="desktop-plan-review-actions">
            <RunWieldButton onClick={onReturn}>Back to Session</RunWieldButton>
            {available && <RunWieldButton disabled={loading || !connected} onClick={() => setRefreshEpoch((epoch) => epoch + 1)}>Refresh Review</RunWieldButton>}
            {!available && <span role="status">Code Review needs a newer runtime</span>}
            {!connected && <span role="status">Runtime interrupted. Unsent review notes were kept.</span>}
            {loading && <span role="status">Reading Code Review…</span>}
            {error && <span role="alert">{error}</span>}
            {display && <h1>Code Review: {display.planTitle}</h1>}
            <div data-workspace-header-actions />
        </header>
        {display && <CodeReviewSurface presentation="workspace" payload={{ ...display, mode: "workspace", desktopReview }} />}
    </section>;
}
