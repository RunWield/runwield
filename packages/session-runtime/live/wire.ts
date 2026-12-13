import type { ReviewAnswerReference } from "@runwield/plan-lifecycle";
import type { ImageAttachment, NotificationSurface, RuntimeQueuedMessage, SessionRuntimeEvent } from "../events.ts";
import type { RuntimeInteractionRequest, RuntimeInteractionResponse } from "../interactions.ts";
import type { PlanReviewImages } from "../persistence.ts";
import type { LiveSessionTarget } from "./descriptor.ts";
import type { LiveSessionInfo } from "./projection.ts";

export const LIVE_TARGET_HEADER = "x-runwield-live-target";
export const LIVE_REQUEST_TIMEOUT_MS = 3_000;

export type LiveSessionCommand =
    | { action: "stop" | "cancel" }
    | {
          action: "steer";
          requestId: string;
          text?: string;
          images?: ImageAttachment[];
          inputSurface?: NotificationSurface;
      }
    | {
          action: "answer";
          interactionId: string;
          response: RuntimeInteractionResponse;
          inputSurface?: NotificationSurface;
      }
    | {
          action: "record_plan_review_submission" | "release_plan_review_submission";
          interactionId: string;
          submission: ReviewAnswerReference;
          approvalImages?: PlanReviewImages;
      };

export interface LiveSessionCommandResult {
    ok: boolean;
    queued?: boolean;
    aborted?: boolean;
    error?: string;
    reason?: string;
    message?: RuntimeQueuedMessage;
}

export type LiveSessionOutcome = { status: "completed" } | { status: "canceled" } | { status: "failed"; error: string };

export interface LiveSessionInteraction {
    request: RuntimeInteractionRequest & { id: string };
    canRecordPlanReviewSubmission?: boolean;
    planReviewSegmentId?: string;
}

export interface LiveSessionSnapshot {
    target: LiveSessionTarget;
    /** Recent events at the same point as the initial state. */
    events?: SessionRuntimeEvent[];
    busy: boolean;
    activeTurnId: string | null;
    queuedMessages: RuntimeQueuedMessage[];
    sessionInfo: LiveSessionInfo | null;
    interactions: LiveSessionInteraction[];
    /** Names only. MCP connection arguments and environment values stay with the owner. */
    mcpTools?: string[];
}

export interface LiveSessionEvent<Interaction extends LiveSessionInteraction> {
    type: "event";
    event: SessionRuntimeEvent;
    interaction?: Interaction;
    /** Exact context measurement at this usage event, when the owner has one. */
    contextUsage?: LiveSessionInfo["contextUsage"];
}

export type LiveSessionUpdate =
    LiveSessionEvent<LiveSessionInteraction> | { type: "terminal"; outcome: LiveSessionOutcome };

export interface LiveSessionFallbackRead {
    operationId: string;
    events: SessionRuntimeEvent[];
    interaction: LiveSessionInteraction["request"] | null;
    queuedMessages: RuntimeQueuedMessage[];
    sessionInfo?: LiveSessionInfo | null;
    canRecordPlanReviewSubmission?: boolean;
    planReviewSegmentId?: string;
}

export class LiveSessionUnavailableError extends Error {
    constructor(cause?: Error) {
        super("The selected live operation is no longer available.", { cause });
        this.name = "LiveSessionUnavailableError";
    }
}

export function wireError(error: Error | string | null | undefined) {
    return error instanceof Error ? error.message : String(error || "The operation failed.");
}
