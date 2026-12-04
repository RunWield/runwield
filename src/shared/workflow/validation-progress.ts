/**
 * @module shared/workflow/validation-progress
 * The Workflow Validation progress record and the status line that carries it.
 *
 * Progress is attached to every status message rather than emitted separately, so
 * the UI never has to correlate two streams to know which cycle a line belongs to.
 */

import { emitSystemStatus, type HostedSession } from "@runwield/session-runtime/host";
import type { RuntimeValidationProgress } from "@runwield/session-runtime/events";
import type { TransitionResult } from "../../plan-store/index.ts";

/**
 * The last progress seen for a session, so a plain status line still carries it.
 *
 * Keyed weakly on the session object: progress is per-run UI state and must not
 * keep a finished session alive.
 */
const CURRENT_VALIDATION_PROGRESS = new WeakMap<HostedSession, RuntimeValidationProgress>();

/**
 * Attach an unrecorded-outcome note to a halt reason.
 *
 * A halt reason is what the user reads and what the Plan's failure reason keeps.
 * If RunWield also failed to write that outcome down, saying only why the work
 * stopped would imply the Plan reflects it.
 */
export function appendUnsettledNote(reason: string, unsettledNote: string): string {
    return unsettledNote ? `${reason} ${unsettledNote}` : reason;
}

/**
 * Explain a transition that could not be recorded, in terms of what it means for
 * the Plan the user is looking at.
 *
 * The distinction that matters: the repository change already happened — the merge
 * really did fail — but the Plan may still read `implemented` with no reason
 * attached. That gap is RunWield's own bookkeeping, so it must be stated plainly
 * with the commands that resolve it, never left as a one-line warning the user is
 * expected to decode.
 */
export function describeUnsettledTransition(transition: TransitionResult, intent: string): string {
    const commands = (transition.recoveryActions || [])
        .map((action) => action.command)
        .filter((command, index, all) => command && all.indexOf(command) === index);
    return [
        `RunWield could not record ${intent}: ${transition.message}`,
        "The repository change already happened; only RunWield's record of it is behind, so the Plan may still show " +
            "its previous status until this is resolved.",
        ...(commands.length > 0 ? [`Resolve it with: ${commands.join("  or  ")}`] : []),
    ].join(" ");
}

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

export function emitRunWieldSystemStatus(
    hostedSession: HostedSession | undefined,
    text: string,
    level: "info" | "success" | "warning" | "error" | boolean = "info",
    validationProgress?: RuntimeValidationProgress,
): void {
    const resolvedLevel = level === true ? "error" : level === false ? "info" : level;
    const currentProgress = validationProgress || getCurrentValidationProgress(hostedSession);
    const snapshot = currentProgress ? structuredClone(currentProgress) : undefined;
    // A saved report is emitted once with explicit completion, not on unrelated later status lines.
    if (snapshot && !validationProgress) delete snapshot.deliveryReport;
    emitSystemStatus(hostedSession, text, {
        level: resolvedLevel,
        header: "RunWield",
        ...(snapshot ? { validationProgress: snapshot } : {}),
    });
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

export interface CodeReviewAnnotation {
    file?: string;
    path?: string;
    filePath?: string;
    line?: number;
    text?: string;
    comment?: string;
}

export function formatCodeReviewAnnotations(annotations: CodeReviewAnnotation[]): string {
    return annotations
        .map((annotation, index) => {
            const file = annotation.file || annotation.path || annotation.filePath || "unknown file";
            const line = typeof annotation.line === "number" ? `:${annotation.line}` : "";
            const text = annotation.text || annotation.comment || "";
            return `${index + 1}. ${file}${line}${text ? `\n${text}` : ""}`;
        })
        .join("\n\n");
}
