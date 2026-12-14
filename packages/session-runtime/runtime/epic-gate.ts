/**
 * @module session-runtime/runtime/epic-gate
 * Runs the Epic integration gate inside a hosted Session: the manual entry from
 * the Epic menu and the automatic run after an Epic's last child is delivered.
 * The gate itself lives in `workflow/epic-integration.ts`; this module supplies
 * the system ports and the Session messages around it.
 */

import { emitSystemStatus } from "../event-publication.ts";
import { requestHostedSessionInteraction } from "../interaction-broker.ts";
import type { LocalCIPort } from "../mechanical-validation.ts";
import type { SemanticReviewPort } from "../validation-reviewer.ts";
import type { EpicIntegrationGateResult } from "@runwield/workflow/epic-integration";
import type { HostedSession } from "../host.ts";

/** Which Epic the integration gate checks. */
export interface RuntimeEpicIntegrationGateOptions {
    epicPlanName: string;
    expectedGeneration?: number;
}

/** Bind the workflow's external capabilities to a live Session. */
interface HostedEpicIntegrationGateOptions {
    hostedSession: HostedSession;
    projectRoot: string;
    epicPlanName: string;
    semanticReviewPort?: SemanticReviewPort;
    localCIPort?: LocalCIPort;
}

export async function runHostedEpicIntegrationGate({
    hostedSession,
    projectRoot,
    epicPlanName,
    semanticReviewPort,
    localCIPort,
}: HostedEpicIntegrationGateOptions): Promise<EpicIntegrationGateResult> {
    const [
        { runEpicIntegrationGate },
        { sessionMechanicalValidation },
        { sessionValidationFeedback },
        { createHostedValidationReviewer },
    ] = await Promise.all([
        import("@runwield/workflow/epic-integration"),
        import("../mechanical-validation.ts"),
        import("../validation-feedback.ts"),
        import("../validation-reviewer.ts"),
    ]);
    const localCI = localCIPort || sessionMechanicalValidation;
    return await runEpicIntegrationGate({
        projectRoot,
        epicPlanName,
        host: {
            runReviewer: createHostedValidationReviewer(hostedSession, semanticReviewPort),
            emitStatus: (message, level) => {
                hostedSession.getManagedOperationCapability?.()?.assertLive();
                sessionValidationFeedback.emitStatus(hostedSession, message, level);
                hostedSession.getManagedOperationCapability?.()?.assertLive();
            },
            requestInteraction: (request) =>
                requestHostedSessionInteraction(
                    hostedSession,
                    request,
                    undefined,
                    hostedSession.getManagedOperationCapability?.() || null,
                ),
            registerActiveInteraction: (id, abortController) =>
                hostedSession.addActiveInteraction(id, { abortController }),
            unregisterActiveInteraction: (id) => hostedSession.removeActiveInteraction(id),
        },
        localCI: { run: ({ cwd }) => localCI.run({ hostedSession, cwd }) },
    });
}

/** Report the manual or automatic gate result in the Session. */
export async function runEpicGateInSession(
    session: HostedSession,
    projectRoot: string,
    epicPlanName: string,
): Promise<EpicIntegrationGateResult> {
    const gate = await runHostedEpicIntegrationGate({ hostedSession: session, projectRoot, epicPlanName });
    if (gate.kind === "not_ready" || gate.kind === "paused") {
        emitSystemStatus(session, gate.reason, { level: "warning", header: "RunWield" });
    }
    return gate;
}

/**
 * After an Epic's last child finishes, bring the Epic up to date with its
 * branch and say whether the integration gate should run. Epics without their
 * own branch keep the legacy status-based completion and never run the gate.
 */
export async function isEpicGateReadyAfterChildren(
    session: HostedSession,
    projectRoot: string,
    epicPlanName: string,
): Promise<boolean> {
    const { reconcileEpicDelivery } = await import("@runwield/workflow/epic-integration");
    const reconciled = await reconcileEpicDelivery(projectRoot, epicPlanName);
    if (!reconciled.state || reconciled.gateReady) return reconciled.gateReady;
    const waiting = reconciled.state.children.filter((child) => !child.settled).map((child) => child.name);
    emitSystemStatus(
        session,
        waiting.length
            ? `Epic ${epicPlanName} is waiting for delivery to ${reconciled.state.branch}: ${waiting.join(", ")}.`
            : `Epic ${epicPlanName} has no integration gate to run.`,
        { level: "info", header: "RunWield" },
    );
    return false;
}
