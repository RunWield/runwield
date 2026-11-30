import { AsyncLocalStorage } from "node:async_hooks";
import type { WorkflowEventHost } from "./event-queue.ts";

/** Identity of the root or isolated agent that emitted a report. */
interface WorkflowEventOwner {
    dispose?: () => void | Promise<void>;
}

export type OwningSession = WorkflowEventOwner | null;

interface WorkflowEventSource {
    host: WorkflowEventHost;
    session: OwningSession;
}

const eventSources = new AsyncLocalStorage<WorkflowEventSource>();

/** Attribute reports to the invoking agent even while another agent owns steering. */
export function withWorkflowEventSource<T>(host: WorkflowEventHost, session: OwningSession, run: () => Promise<T>) {
    return eventSources.run({ host, session }, run);
}

export function workflowEventSource(host: WorkflowEventHost): OwningSession {
    const source = eventSources.getStore();
    return source?.host === host ? source.session : host.getActiveSteeringTargetSession();
}

/** Match the root session or the session wrapped by its external CLI adapter. */
export function isRootOwnedSession(owningSession: OwningSession, rootSession: OwningSession): boolean {
    if (owningSession === null || owningSession === rootSession) return true;
    if (!owningSession || !rootSession) return false;
    if (typeof owningSession !== "object" || typeof rootSession !== "object") return false;
    return (
        "kind" in rootSession &&
        rootSession.kind === "claude-cli" &&
        "session" in rootSession &&
        rootSession.session === owningSession
    );
}
