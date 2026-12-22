import type { HostedSession } from "../host.ts";

interface BackgroundSteeringOwner {
    clearBackgroundSteering(session: HostedSession): Promise<void>;
    withdrawBackgroundSteering(session: HostedSession, taskId: string): Promise<void>;
}

// Only a runtime that owns a Session can have queued background steering for it.
const owners = new WeakMap<HostedSession, BackgroundSteeringOwner>();

export function registerBackgroundSteeringOwner(session: HostedSession, owner: BackgroundSteeringOwner): void {
    owners.set(session, owner);
}

export async function clearBackgroundSteeringForCompletion(session: HostedSession): Promise<void> {
    await owners.get(session)?.clearBackgroundSteering(session);
}

/** An Agent read this final result through a tool, so RunWield must not deliver it again. */
export async function withdrawBackgroundResult(session: HostedSession, taskId: string): Promise<void> {
    // Acknowledge first so the delivery loop cannot queue this result again while steering is removed.
    session.backgroundTasks.discardPending(taskId);
    await owners.get(session)?.withdrawBackgroundSteering(session, taskId);
}
