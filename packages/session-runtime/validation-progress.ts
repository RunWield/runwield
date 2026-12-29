/**
 * @module session-runtime/validation-progress
 * The Workflow Validation progress record and the status line that carries it.
 *
 * Progress is attached to every status message rather than emitted separately, so
 * the UI never has to correlate two streams to know which cycle a line belongs to.
 */

import type { ValidationStatusOptions } from "@runwield/workflow/host-contract";
import { logValidationFailure } from "@runwield/workflow/validation-state-errors";
import { emitSystemStatus } from "./event-publication.ts";
import type { RuntimeSystemStatusEvent, RuntimeValidationProgress } from "./events.ts";
import type { HostedSession } from "./hosted-session.ts";

export const DELIVERY_REPORT_CUSTOM_TYPE = "runwield.delivery_report";

/**
 * The last progress seen for a session, so a plain status line still carries it.
 *
 * Keyed weakly on the session object: progress is per-run UI state and must not
 * keep a finished session alive.
 */
const CURRENT_VALIDATION_PROGRESS = new WeakMap<HostedSession, RuntimeValidationProgress>();

/**
 * The progress this session is currently showing, if any.
 *
 * This is the loop's memory of where it is. Plan status only has three values and
 * a phase re-derives from it on a cold start, but while a run is in flight the
 * stage, the round and the per-check verdicts live here — a status of
 * `implemented` cannot say whether CI is running, failed, or waiting on a repair.
 */
export function getCurrentValidationProgress(
    hostedSession: HostedSession | undefined,
): RuntimeValidationProgress | undefined {
    return (
        (hostedSession ? CURRENT_VALIDATION_PROGRESS.get(hostedSession) : undefined) ||
        hostedSession?.getWorkflowContext?.()?.validationProgress
    );
}

/**
 * Remember a progress record for a session without emitting a status line.
 *
 * Used by the validation session adapter to implement the port's
 * `setCurrentProgress`; records written this way came from the engine's own
 * update chain and were validated at the emit boundary on their way in.
 */
export function setCurrentValidationProgress(
    hostedSession: HostedSession | undefined,
    progress: RuntimeValidationProgress | undefined,
): void {
    if (hostedSession) {
        if (progress) CURRENT_VALIDATION_PROGRESS.set(hostedSession, progress);
        else CURRENT_VALIDATION_PROGRESS.delete(hostedSession);
    }
}

/** Publish RunWield status and remember an explicit progress update after event validation. */
export function emitRunWieldSystemStatus(
    hostedSession: HostedSession | undefined,
    text: string,
    level: RuntimeSystemStatusEvent["level"] | boolean = "info",
    validationProgress?: RuntimeValidationProgress,
    options?: ValidationStatusOptions,
): void {
    const resolvedLevel = level === true ? "error" : level === false ? "info" : level;
    const currentProgress = validationProgress || getCurrentValidationProgress(hostedSession);
    const snapshot = currentProgress ? structuredClone(currentProgress) : undefined;
    // Send report snapshots only with explicit completion updates.
    if (snapshot && !validationProgress) delete snapshot.deliveryReport;
    const reportMessageId = snapshot?.deliveryReport ? (options?.messageId ?? crypto.randomUUID()) : undefined;
    emitSystemStatus(hostedSession, text, {
        messageId: reportMessageId,
        level: resolvedLevel,
        header: "RunWield",
        interactionPresentation: options?.interactionPresentation,
        ...(snapshot ? { validationProgress: snapshot } : {}),
    });
    if (reportMessageId && snapshot) {
        try {
            hostedSession?.getRootSessionManager()?.appendCustomEntry?.(DELIVERY_REPORT_CUSTOM_TYPE, {
                messageId: reportMessageId,
                message: text,
                validationProgress: snapshot,
            });
        } catch (error) {
            void logValidationFailure(
                error instanceof Error ? error : new Error(String(error)),
                "session_delivery_report",
            );
            emitSystemStatus(
                hostedSession,
                "Could not save the Delivery Report in this Session. Use wld plans report.",
                {
                    header: "RunWield",
                    level: "warning",
                },
            );
        }
    }
    // The runtime event boundary validates the semantic consistency of the
    // snapshot. Commit it to session memory only after that boundary accepts it;
    // caching first leaves a rejected stage/check combination behind, so every
    // later plain status line or retry re-emits the same invalid snapshot.
    if (hostedSession && validationProgress) {
        CURRENT_VALIDATION_PROGRESS.set(hostedSession, validationProgress);
        const context = hostedSession.getWorkflowContext?.();
        if (context) {
            hostedSession.replaceWorkflowContext?.(
                {
                    ...context,
                    validationProgress: structuredClone(validationProgress),
                },
                { persist: true },
            );
        }
    }
}
