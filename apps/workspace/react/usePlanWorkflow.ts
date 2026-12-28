import { useEffect, useRef, useState } from "react";
import type {
    DesktopWorkflowClient,
    DesktopWorkflowRequests,
    DesktopWorkflowResults,
} from "../client/workflow-client.ts";

interface PlanWorkflowOptions {
    client?: DesktopWorkflowClient;
    projectId?: string;
    planId: string;
    visible: boolean;
    refreshKey?: string;
}

export function usePlanWorkflow({ client, projectId, planId, visible, refreshKey }: PlanWorkflowOptions) {
    const [progress, setProgress] = useState<Exclude<DesktopWorkflowResults["progress"], { kind: "unsupported" }>>();
    const [state, setState] = useState<"loading" | "ready" | "unsupported" | "failed">("loading");
    const [pending, setPending] = useState(false);
    const [uncertain, setUncertain] = useState(false);
    const readInFlight = useRef(false);
    const actionInFlight = useRef(false);
    const settled = useRef(0);
    const mounted = useRef(false);
    useEffect(() => {
        mounted.current = true;
        return () => {
            mounted.current = false;
        };
    }, []);
    useEffect(() => setUncertain(false), [refreshKey]);
    useEffect(() => {
        if (!client || !projectId || !visible) return;
        let current = true;
        const target = { projectId, planId };
        async function read() {
            if (document.hidden || readInFlight.current) return;
            const version = settled.current;
            readInFlight.current = true;
            try {
                const next = await client!.progress(target);
                if (!current || version !== settled.current) return;
                if ("kind" in next) setState("unsupported");
                else {
                    setProgress(next);
                    setState("ready");
                }
            } catch {
                if (current && version === settled.current) setState("failed");
            } finally {
                readInFlight.current = false;
            }
        }
        void read();
        const timer = setInterval(read, 5000);
        document.addEventListener("visibilitychange", read);
        return () => {
            current = false;
            clearInterval(timer);
            document.removeEventListener("visibilitychange", read);
        };
    }, [client, projectId, planId, visible, refreshKey]);

    const enabled = visible && state === "ready" && !uncertain;
    async function act(
        request: Omit<DesktopWorkflowRequests["act"], "projectId" | "planId" | "requestId">,
    ): Promise<DesktopWorkflowResults["act"]> {
        if (!client || !projectId || !enabled || actionInFlight.current)
            throw new Error("The workflow action is unavailable. Refresh the Plan before trying again.");
        actionInFlight.current = true;
        setPending(true);
        const identity = { projectId, planId, requestId: crypto.randomUUID(), sessionId: request.sessionId };
        try {
            let result;
            try {
                result = await client.act({ ...identity, ...request });
            } catch {
                const receipt = await client.resolveAction(identity).catch(() => ({ kind: "unknown" as const }));
                result = receipt.kind === "recorded" ? receipt.result : { kind: "unknown" as const };
            }
            if (!mounted.current) return { kind: "unknown" };
            if (result.kind === "progress") {
                settled.current++;
                setProgress(result.progress);
            }
            if (result.kind === "unknown") {
                setUncertain(true);
                throw new Error("The action outcome is unknown. Refresh the Plan before trying again.");
            }
            if (result.kind === "refused") throw new Error(result.message);
            return result;
        } finally {
            actionInFlight.current = false;
            if (mounted.current) setPending(false);
        }
    }
    return { progress, state, enabled, pending, act };
}
