/** Typed outcomes for validation operations that did not reach a terminal Plan state. */

import type { JsonValue } from "@runwield/parsing/jsonc";
import { getCustomSetting } from "@runwield/pi-ai/settings";
import type { ValidationRecoveryResult } from "@runwield/plans/controller-state";
import type { ValidationSessionPort } from "./host-contract.ts";
import {
    classifyValidationOperationalError,
    publicationFailureKindFromMergeKind,
    type ValidationOperationalFailure,
} from "./validation-operational-errors.ts";

export type {
    GitPublicationErrorKind,
    ProviderErrorKind,
    ValidationOperationalErrorSource,
    ValidationOperationalFailure,
    ValidationOperation,
} from "./validation-operational-errors.ts";

/** Project settings that control automatic retries and their delays. */
export type ValidationRetryPolicy = {
    enabled: boolean;
    maxRetries: number;
    baseDelayMs: number;
    maxDelayMs: number;
};

/** The next recovery action and the result validation reports to its caller. */
export type ValidationRecoveryDecision =
    | { action: "retry"; result: ValidationRecoveryResult; delayMs: number }
    | { action: "correct"; result: ValidationRecoveryResult }
    | { action: "pause"; result: ValidationRecoveryResult }
    | { action: "halt"; result: ValidationRecoveryResult };

const DEFAULT_VALIDATION_RETRY_POLICY: ValidationRetryPolicy = Object.freeze({
    enabled: true,
    maxRetries: 3,
    baseDelayMs: 2_000,
    maxDelayMs: 60_000,
});

const VALIDATION_PROTOCOL_CORRECTION_LIMIT = 3;

/** Describe a paused validation phase the host can try again. */
function retryValidationLater(
    code: string,
    message: string,
    nextPhase?: ValidationRecoveryResult["nextPhase"],
): ValidationRecoveryResult {
    return { kind: "retry_later", code, message, action: "retry_later", ...(nextPhase ? { nextPhase } : {}) };
}

function positiveNumber(value: JsonValue | undefined, fallback: number): number {
    const numberValue = typeof value === "number" ? value : typeof value === "string" ? Number(value) : NaN;
    return Number.isFinite(numberValue) && numberValue > 0 ? numberValue : fallback;
}

function nonNegativeNumber(value: JsonValue | undefined, fallback: number): number {
    const numberValue = typeof value === "number" ? value : typeof value === "string" ? Number(value) : NaN;
    return Number.isFinite(numberValue) && numberValue >= 0 ? numberValue : fallback;
}

function readValidationRetryPolicy(projectRoot: string): ValidationRetryPolicy {
    const enabled = getCustomSetting("retry.enabled", "project", projectRoot);
    return {
        enabled: typeof enabled === "boolean" ? enabled : DEFAULT_VALIDATION_RETRY_POLICY.enabled,
        maxRetries: Math.floor(
            nonNegativeNumber(
                getCustomSetting("retry.maxRetries", "project", projectRoot),
                DEFAULT_VALIDATION_RETRY_POLICY.maxRetries,
            ),
        ),
        baseDelayMs: positiveNumber(
            getCustomSetting("retry.baseDelayMs", "project", projectRoot),
            DEFAULT_VALIDATION_RETRY_POLICY.baseDelayMs,
        ),
        maxDelayMs: positiveNumber(
            getCustomSetting("retry.validation.maxDelayMs", "project", projectRoot),
            DEFAULT_VALIDATION_RETRY_POLICY.maxDelayMs,
        ),
    };
}

interface ValidationRetryDelayInput {
    retryIndex: number;
    baseDelayMs: number;
    maxDelayMs: number;
    randomUnit: number;
    retryAfterMs?: number;
}

function calculateValidationRetryDelayMs(args: ValidationRetryDelayInput): number {
    if (typeof args.retryAfterMs === "number" && args.retryAfterMs > 0 && args.retryAfterMs <= args.maxDelayMs) {
        return Math.ceil(args.retryAfterMs);
    }
    const boundedRandom = Math.min(1, Math.max(0, args.randomUnit));
    const cap = Math.min(args.maxDelayMs, args.baseDelayMs * 2 ** Math.max(0, args.retryIndex));
    return Math.floor(boundedRandom * cap);
}

function randomUnitFromCrypto(): number {
    const bytes = new Uint32Array(1);
    crypto.getRandomValues(bytes);
    return bytes[0] / 0xffffffff;
}

/** A classified failure, its attempt counts, and the policy for choosing the next action. */
export interface ValidationRecoveryDecisionInput {
    failure: ValidationOperationalFailure;
    attempt: number;
    correctionAttempt?: number;
    policy: ValidationRetryPolicy;
    nextPhase?: ValidationRecoveryResult["nextPhase"];
    randomUnit?: number;
}

function decideValidationRecovery(args: ValidationRecoveryDecisionInput): ValidationRecoveryDecision {
    const base = {
        code: args.failure.code,
        operation: args.failure.operation,
        recoveryClass: args.failure.recoveryClass,
        attempt: args.attempt,
        nextPhase: args.nextPhase,
    };
    switch (args.failure.recoveryClass) {
        case "transient": {
            if (!args.policy.enabled || args.attempt >= args.policy.maxRetries) {
                return {
                    action: "pause",
                    result: {
                        ...base,
                        kind: "retry_later",
                        action: "retry_later",
                        maxAttempts: args.policy.maxRetries,
                        message: `${args.failure.message} Retry budget is spent. Validation is paused at this phase.`,
                    },
                };
            }
            const delayMs = calculateValidationRetryDelayMs({
                retryIndex: args.attempt - 1,
                baseDelayMs: args.policy.baseDelayMs,
                maxDelayMs: args.policy.maxDelayMs,
                randomUnit: args.randomUnit ?? randomUnitFromCrypto(),
                retryAfterMs: args.failure.retry?.retryAfterMs,
            });
            return {
                action: "retry",
                delayMs,
                result: {
                    ...base,
                    kind: delayMs > 0 ? "retry_later" : "reconcile_and_retry",
                    action: delayMs > 0 ? "retry_later" : "retry_now",
                    maxAttempts: args.policy.maxRetries,
                    delayMs,
                    message: `${args.failure.message} Retrying ${args.failure.operation} (${args.attempt}/${args.policy.maxRetries}) in ${delayMs}ms.`,
                },
            };
        }
        case "correctable": {
            const correctionAttempt = args.correctionAttempt ?? args.attempt;
            if (correctionAttempt > VALIDATION_PROTOCOL_CORRECTION_LIMIT) {
                return {
                    action: "pause",
                    result: {
                        ...base,
                        kind: "retry_later",
                        action: "retry_later",
                        maxAttempts: VALIDATION_PROTOCOL_CORRECTION_LIMIT,
                        message: `${args.failure.message} Protocol correction budget is spent. Validation is paused at this phase.`,
                    },
                };
            }
            return {
                action: "correct",
                result: {
                    ...base,
                    kind: "agent_correction",
                    action: "correct_agent_output",
                    maxAttempts: VALIDATION_PROTOCOL_CORRECTION_LIMIT,
                    message: args.failure.correction?.required || args.failure.message,
                },
            };
        }
        case "missing_information":
            if (args.failure.correction) {
                return {
                    action: "correct",
                    result: {
                        ...base,
                        kind: "agent_correction",
                        action: "correct_agent_output",
                        message: args.failure.correction.required,
                    },
                };
            }
            return {
                action: "pause",
                result: {
                    ...base,
                    kind: "user_action",
                    action: "choose",
                    message: args.failure.userAction
                        ? `${args.failure.message} ${args.failure.userAction}`
                        : args.failure.message,
                },
            };
        case "fatal":
            return {
                action: "halt",
                result: {
                    ...base,
                    kind: "terminal",
                    action: "none",
                    message: args.failure.userAction
                        ? `${args.failure.message} ${args.failure.userAction}`
                        : args.failure.message,
                },
            };
        default: {
            const exhaustive: never = args.failure.recoveryClass;
            return exhaustive;
        }
    }
}

async function waitForValidationRetry(delayMs: number, signal?: AbortSignal): Promise<"completed" | "canceled"> {
    if (delayMs <= 0) return "completed";
    if (signal?.aborted) return "canceled";
    return await new Promise((resolve) => {
        const timer = setTimeout(() => {
            cleanup();
            resolve("completed");
        }, delayMs);
        const onAbort = () => {
            cleanup();
            resolve("canceled");
        };
        const cleanup = () => {
            clearTimeout(timer);
            signal?.removeEventListener("abort", onAbort);
        };
        signal?.addEventListener("abort", onAbort, { once: true });
    });
}

/** The Plan and host operations needed to register and clear a cancellable retry wait. */
export interface ValidationRetryWaitContext {
    planName: string;
    session: Pick<ValidationSessionPort, "registerActiveInteraction" | "unregisterActiveInteraction">;
}

async function waitForValidationRetryWithSessionCancellation(
    args: ValidationRetryWaitContext,
    delayMs: number,
    operation: string,
): Promise<"completed" | "canceled"> {
    if (delayMs <= 0) return "completed";
    const abortController = new AbortController();
    const interactionId = `validation-retry:${args.planName}:${operation}:${Date.now()}`;
    args.session.registerActiveInteraction(interactionId, abortController);
    try {
        return await waitForValidationRetry(delayMs, abortController.signal);
    } finally {
        args.session.unregisterActiveInteraction(interactionId);
    }
}

function importedInputMissing(): ValidationRecoveryResult {
    return retryValidationLater(
        "imported_validation_input_missing",
        "Validation paused because the original attempt's Plan input could not be verified. The saved checkpoint is unchanged.",
    );
}

/** Apply native validation's operational recovery policy. */
export const validationRecovery = {
    /** Translate a typed operational error into a bounded failure report. */
    classify: classifyValidationOperationalError,
    /** Translate publication results into the Git publication error vocabulary. */
    publicationFailureKind: publicationFailureKindFromMergeKind,
    /** Read the Project's retry settings with defaults. */
    readRetryPolicy: readValidationRetryPolicy,
    /** Select the recovery action and its result. */
    decide: decideValidationRecovery,
    /** Describe a paused phase the host can try again. */
    retryLater: retryValidationLater,
    importedInputMissing,
    /** Wait for a live retry with cancellation through the validation host. */
    waitForRetry: waitForValidationRetryWithSessionCancellation,
} as const;
