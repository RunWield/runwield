/**
 * @module workflow/interactions
 * User interactions for the session-independent engine.
 *
 * `requestInteraction` is the engine's thin window onto the port's interaction
 * method; `pauseForUserAction` is the standard pause the loop offers whenever it
 * runs out of moves.
 */

import type { PendingHostDecision } from "@runwield/plans/controller-state";
import { ValidationInteractionTypes, type UserActionChoice, type UserActionPause } from "./validation-policy.ts";
import { buildValidationUserMessage } from "./validation-user-messages.ts";

import {
    hostResponseDigest,
    sameHostIdentity,
    ValidationHostRejected,
    ValidationHostWait,
    type HostValidationAnswer,
    type ValidationCheckpointContext,
    type ValidationInteractionRequest,
    type ValidationInteractionRequestMetadata,
    type ValidationInteractionResponse,
    type ValidationSessionPort,
    type ValidationHostTurn,
} from "./host-contract.ts";
import { validationHostEvidence } from "./validation-host-evidence.ts";

/** The Plan and host state used to present or resume a validation decision. */
export interface ValidationInteractionContext<
    Metadata extends ValidationInteractionRequestMetadata = ValidationInteractionRequestMetadata,
> extends ValidationCheckpointContext {
    planContent: string;
    frozenImportedPlan?: string;
    hostTurn?: ValidationHostTurn;
    session: ValidationCheckpointContext["session"] &
        Pick<ValidationSessionPort<Metadata>, "requestInteraction" | "emitStatus">;
}

function isPauseDecision(answer: ValidationInteractionResponse | undefined): boolean {
    return answer?.outcome === "selected" && ["stop", "close"].includes(String(answer.value));
}

async function hashDecision(json: string): Promise<string> {
    const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(json));
    return Array.from(new Uint8Array(bytes), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** Distinguish a replay from a new answer for an already consumed interaction. */
export function hostDecisionResponseDigest(answer: HostValidationAnswer["answer"]): Promise<string> {
    return hostResponseDigest(JSON.stringify(answer));
}

/** Ask the session for a decision or checkpoint a host request and resume with its matching answer. */
export async function requestInteraction<Metadata extends ValidationInteractionRequestMetadata>(
    args: ValidationInteractionContext<Metadata>,
    request: ValidationInteractionRequest<Metadata>,
): Promise<ValidationInteractionResponse> {
    if (!args.hostTurn) return await args.session.requestInteraction(request);
    const checkpoint = args.validationCheckpoint!;
    const pending = checkpoint.pendingHostDecision;
    const requestKey = (candidate: ValidationInteractionRequest | (string | undefined)[]) =>
        hashDecision(JSON.stringify([candidate, checkpoint.pendingCiDecision, checkpoint.generation]));
    let key;
    if (request.type === ValidationInteractionTypes.CODE_REVIEW) {
        const { planName, planContent, diffText, targetBranch, targetBaseRef } = request._meta || {};
        const legacyCandidate = [request.type, planName, diffText, targetBranch];
        key = await requestKey([...legacyCandidate, planContent, targetBaseRef]);
        if (
            pending?.interaction._meta?.planContent === planContent &&
            pending?.interaction._meta?.targetBaseRef === targetBaseRef
        ) {
            const legacyKey = await requestKey(legacyCandidate);
            if (pending?.identity.key.startsWith(`${legacyKey}:`)) key = legacyKey;
        }
    } else key = await requestKey(request);
    // Answers replay by logical prompt; request identities belong to one durable wait.
    // A repeated CI failure can show the same prompt, but must not accept an old Retry.
    const sequence = (checkpoint.hostDecisionSequence || 0) + 1;
    const identity = pending?.identity.key.startsWith(`${key}:`)
        ? pending.identity
        : {
              attemptId: checkpoint.attemptId,
              generation: checkpoint.generation,
              kind: "decision" as const,
              key: `${key}:${sequence}`,
          };
    const resume = args.hostTurn.resume;
    const savedAnswer = checkpoint.hostDecisionChoices?.[key];
    const accepted = isPauseDecision(savedAnswer) ? undefined : savedAnswer;
    if (
        accepted &&
        (resume?.kind !== "decision" || !sameHostIdentity(identity, resume.identity) || args.hostTurn.consumed)
    )
        return accepted;
    if (resume?.kind === "decision" && !args.hostTurn.consumed) {
        if (!sameHostIdentity(identity, resume.identity)) throw new ValidationHostRejected();
        const answer = resume.answer;
        if (
            request.type === "select" &&
            (answer.outcome !== "selected" || !request.options?.some((option) => option.value === answer.value))
        )
            throw new ValidationHostRejected("Invalid decision option.");
        if (
            request.type === "text" &&
            (answer.outcome !== "text" ||
                typeof answer.value !== "string" ||
                (!request.allowEmpty && !answer.value.trim()))
        )
            throw new ValidationHostRejected("Invalid text answer.");
        args.hostTurn.consumed = true;
        await validationHostEvidence.saveCheckpoint(
            args,
            {
                // Stop and Close pause this call, not every future call for the same round.
                hostDecisionChoices: isPauseDecision(answer)
                    ? checkpoint.hostDecisionChoices
                    : { ...checkpoint.hostDecisionChoices, [key]: answer },
                pendingHostDecision: undefined,
                hostDecisionResponses: {
                    ...checkpoint.hostDecisionResponses,
                    [identity.key]: await hostDecisionResponseDigest(answer),
                },
            },
            request.type === ValidationInteractionTypes.CODE_REVIEW && args.frozenImportedPlan === undefined
                ? args.planContent
                : undefined,
        );
        return answer;
    }
    if (accepted) return accepted;
    // Save the host request as JSON. Live presentation callbacks are omitted.
    const hostRequest: PendingHostDecision =
        pending && sameHostIdentity(pending.identity, identity)
            ? pending
            : { kind: "decision" as const, identity, interaction: JSON.parse(JSON.stringify(request)) };
    await validationHostEvidence.saveCheckpoint(args, {
        pendingHostDecision: hostRequest,
        hostDecisionResponses: checkpoint.hostDecisionResponses ?? {},
        ...(request.type === ValidationInteractionTypes.CODE_REVIEW
            ? {
                  hostDecisionChoices: Object.fromEntries(
                      Object.entries(checkpoint.hostDecisionChoices || {}).filter(
                          ([, answer]) => answer.value !== "retry",
                      ),
                  ),
              }
            : {}),
        hostDecisionSequence: identity === pending?.identity ? checkpoint.hostDecisionSequence : sequence,
    });
    throw new ValidationHostWait(hostRequest);
}

/**
 * Pause for a decision only the user can make, and offer exactly two ways out.
 *
 * RunWield does not halt. When it runs out of moves it says what happened in plain
 * words, says what the user should do, and waits — Retry runs the same thing again,
 * Stop leaves the work at its last safe point. A failed Retry lands right back here
 * with the same two choices, so there is never a dead end.
 *
 * A session that cannot prompt (headless, scripted, cancelled) reads as Stop, which
 * is the safe answer: it never loops unattended and never guesses on the user's
 * behalf.
 */
export async function pauseForUserAction<Metadata extends ValidationInteractionRequestMetadata>(
    args: ValidationInteractionContext<Metadata>,
    pause: UserActionPause,
): Promise<UserActionChoice> {
    const message = buildValidationUserMessage({
        kind: "user_action",
        whatHappened: pause.whatHappened,
        doThis: pause.doThis,
        details: pause.details,
    });
    const options = pause.options || [
        { value: "retry" as const, label: "Retry" },
        { value: "stop" as const, label: "Stop" },
    ];
    args.session.emitStatus(message, "warning");
    const response = await requestInteraction(args, {
        type: ValidationInteractionTypes.SELECT,
        prompt: message,
        options,
    });
    if (args.hostTurn) {
        // Keep cancellation only until its Retry/Stop prompt has been answered. A
        // fresh process must replay that route, not replay cancellation forever.
        await validationHostEvidence.saveCheckpoint(args, {
            hostDecisionChoices: Object.fromEntries(
                Object.entries(args.validationCheckpoint?.hostDecisionChoices || {}).filter(
                    ([, answer]) => answer.outcome !== "canceled",
                ),
            ),
        });
    }
    const selectedValue =
        response.outcome === "selected" && typeof response.value === "string"
            ? options.find((option) => option.value === response.value)?.value
            : undefined;
    return selectedValue || "stop";
}
