import { PlanStatuses } from "@runwield/plan-lifecycle/status";
import { isProjectAvailable } from "../project-availability.ts";
import type { ChangeEvent, ClipboardEvent, ReactNode, RefObject } from "react";
import type {
    ImageAttachment,
    RuntimeQueuedMessage,
    RuntimeValidationProgress,
    WorkflowContext,
} from "@runwield/session-runtime/events";
import type { LiveSessionInfo } from "@runwield/session-runtime/live/projection";
import type { SessionSidebarTab } from "@runwield/workflow-presentation/session-sidebar";
import type { WorkflowPresentationAction } from "@runwield/workflow-presentation";
import type { WorkspacePlanMetadata } from "../server/plan-adapter.ts";
import type { OwnerProjectView } from "../server/owner-projects.ts";
import type { OwnerPlanProgress } from "../server/owner-plan-progress.ts";
import type { WorkspaceSessionContinuationService, WorkspaceLiveSelection } from "../server/session-continuation.ts";
import type { SessionListData } from "../components/SessionList.tsx";
import type {
    TimelineAnswer,
    TimelineEvent,
    TimelineInteractionRequest,
    TimelineItem,
} from "../components/SessionTimeline.tsx";
import type {
    SessionAgentDefaults,
    SessionAgentOption,
    SessionCommand,
    SessionCommandSuggestion,
    SessionModelOption,
} from "../browser/session-commands.ts";
import {
    createSessionTabNotificationController,
    type SessionTabNotificationController,
} from "../browser/session-tab-notifications.ts";
import { submitWorkflowAction } from "../browser/workflow-action.ts";
import { mergePlanAssociations } from "@runwield/session-runtime/events";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { animateSidebarUpdate } from "@runwield/design-system/components/react/sidebar-motion";

// New Session chat structure is adapted from OpenChamber's ChatContainer/ChatInput UI.
// OpenChamber is MIT licensed: Copyright (c) 2025 Bohdan Triapitsyn.
import {
    RunWieldButton,
    RunWieldLink,
    RunWieldPanelToggle,
    RunWieldThinkingDots,
} from "@runwield/design-system/components/react/RunWieldPrimitives";
import { SessionList } from "../components/SessionList.tsx";
import { RunWieldDialog } from "@runwield/design-system/components/react/RunWieldDialog";
import {
    displayAgentName,
    mergeSessionTimelineItems,
    reduceSessionEvents,
    SessionTimeline,
} from "../components/SessionTimeline.tsx";
import {
    buildSessionSidebarProjection,
    defaultSessionSidebarTab,
    SESSION_SIDEBAR_TABS,
    sessionArtifactKindLabel,
    sessionSidebarFields,
} from "@runwield/workflow-presentation/session-sidebar";
import { WorkspaceHeaderActionsPortal } from "@runwield/browser-review/react/WorkspaceHeaderActionsPortal";
import { loadSessionDrafts, readSessionDraft, saveSessionDraft } from "../browser/session-drafts.ts";
import { sessionAgentSelection, sessionCommandSuggestions, sessionModelLabel } from "../browser/session-commands.ts";
import { RunWieldMascot } from "@runwield/design-system/components/react/RunWieldMascot";
import { mascotPose } from "@runwield/bundled-assets/mascot/mascot";
import { WorkflowSidebar } from "../react/WorkflowSidebar.tsx";

export const SESSION_PAGE_SIZE = 30;
const TIMELINE_PAGE_LIMIT = 200;
const POLL_INTERVAL_MS = 1500;
const INDEPENDENT_START_ADVISORY =
    "Another agent is running this Session. Your agent starts from saved history and does not receive the other agent’s live changes.";
const PLAN_PROGRESS_REFRESH_INTERVAL_MS = 5000;

export function sessionDraftKey(projectId: string, sessionId: string) {
    return `runwield:owner:project:${projectId}:session:${sessionId}:draft`;
}

let tabRequestId: string | undefined;

export function sessionRequestKey(projectId: string, sessionId: string) {
    // Only the tab that submitted a request can restore its selected operation.
    const key = "runwield:owner:tab";
    if (typeof sessionStorage === "undefined") return "";
    try {
        const tabId = sessionStorage.getItem(key) || crypto.randomUUID();
        sessionStorage.setItem(key, tabId);
        return `runwield:owner:project:${projectId}:session:${sessionId}:tab:${tabId}:request`;
    } catch {
        tabRequestId ??= crypto.randomUUID();
        return `runwield:owner:project:${projectId}:session:${sessionId}:tab:${tabRequestId}:request`;
    }
}

export function sessionAttachmentsKey(projectId: string, sessionId: string) {
    return `runwield:owner:project:${projectId}:session:${sessionId}:image-attachments`;
}

export function newSessionDraftInstanceStorageKey(projectId: string) {
    return `runwield:owner:project:${projectId}:session:new:draft-instance`;
}

function getNewSessionDraftInstanceId(projectId: string) {
    if (typeof sessionStorage === "undefined") return "";
    const key = newSessionDraftInstanceStorageKey(projectId);
    const stored = sessionStorage.getItem(key);
    if (stored) return stored;
    const next = `new:${crypto.randomUUID()}`;
    sessionStorage.setItem(key, next);
    return next;
}

export type SessionImageRequest = Pick<ImageAttachment, "mimeType" | "base64">;

export interface SessionImageAttachmentDraft extends SessionImageRequest {
    id: string;
    name: string;
}

interface OwnerResponseError {
    error?: string | null;
}

interface OwnerRequestError {
    status?: number;
}

interface WorkspaceProjectsResponse {
    projects?: OwnerProjectView[];
}

type WorkspaceSessionOptions = Awaited<ReturnType<WorkspaceSessionContinuationService["listSessionOptions"]>>;
type SessionCreateResponse = Awaited<ReturnType<WorkspaceSessionContinuationService["createSession"]>>;
interface WorkspaceSessionChange extends Partial<SessionAgentDefaults> {
    agentName?: string;
}
type SessionConfigureResponse = Awaited<ReturnType<WorkspaceSessionContinuationService["configureSession"]>>;
type SessionSteerResponse = Awaited<ReturnType<WorkspaceSessionContinuationService["steerOperation"]>>;
interface WorkflowProgressResponse extends OwnerPlanProgress {
    expectedRevision?: string | null;
}
type SessionArtifact = ReturnType<WorkspaceSessionContinuationService["store"]["listSessionArtifacts"]>[number];

type WorkspaceExecutionWorkflow = NonNullable<LiveSessionInfo["activeExecutionWorkflow"]> &
    Pick<SessionPlanContext, "planId">;

interface WorkspaceTimelineSnapshot extends Partial<LiveSessionInfo>, Pick<SessionModelSnapshot, "model" | "provider"> {
    activeAgentInfo?: SessionAgentDisplay;
}

interface SessionAgentDisplay {
    agentName?: string;
}

interface WorkspaceTimeline {
    events: TimelineEvent[];
    snapshot?: WorkspaceTimelineSnapshot;
    complete?: boolean;
    nextCursor?: string | null;
    previousCursor?: string | null;
    cursorReset?: boolean;
    artifacts?: SessionArtifact[];
}

interface ContinuationResponse {
    operationId: string;
    status?: string;
    overlap?: boolean;
}

interface LiveInteraction {
    interactionId: string;
    request?: TimelineInteractionRequest;
}

type BrowserAttentionEvent = Parameters<SessionTabNotificationController["notifyAgentStopped"]>[0];

interface OperationEvent extends TimelineEvent, BrowserAttentionEvent {
    validationProgress?: RuntimeValidationProgress;
}

interface OperationSnapshot extends ContinuationResponse, OwnerResponseError {
    status: string;
    events?: OperationEvent[];
    browserNotificationPolicy?: Parameters<SessionTabNotificationController["notifyAgentStopped"]>[1];
    sessionInfo?: LiveSessionInfo | null;
    liveInteraction?: LiveInteraction | null;
    remote?: boolean;
    selection?: WorkspaceLiveSelection;
    streamUnavailable?: boolean;
    pendingConfiguration?: WorkspaceSessionChange | null;
    queuedMessages?: RuntimeQueuedMessage[];
    runwieldSessionId?: string | null;
}

interface OperationAttempt {
    operationId: string;
    attempts: number;
    restored?: boolean;
}

interface ObservedOperation extends OperationAttempt {
    status: string;
    observed: number;
    remote?: boolean;
    selection?: WorkspaceLiveSelection;
    streamUnavailable?: boolean;
}

type OperationNotificationPayload = Pick<OperationSnapshot, "events" | "browserNotificationPolicy">;

interface NotificationOperation extends OperationAttempt {
    scopeKey?: string;
}

interface NotificationCursor {
    key: string;
    seen: Set<string>;
}

interface NotificationLifecycle {
    operationId?: string | null;
    scopeKey?: string;
    operationKeyRef: RefObject<string | null>;
    cursorRef: RefObject<NotificationCursor | null>;
}

interface LiveSessionResponse {
    targets: WorkspaceLiveSelection[];
}

interface PlanReviewResponse extends OwnerResponseError {
    kind?: string;
    message?: string;
    url?: string;
    operationId?: string;
}

interface StoredSessionRequest extends WorkspaceSessionChange {
    requestId?: string;
    text?: string;
    images?: SessionImageRequest[];
    status?: string;
    createdAt?: string;
    operationId?: string;
    responseAccepted?: boolean;
}

interface HistoryViewport {
    height: number;
    bottomGap: number;
}

type CommandMetricFinish = (outcome?: string) => void;
type CommandMetric = CommandMetricFinish & { dispatch(): void };

type RetryWorkRecordAction = {
    kind: "retry_work_record";
    planId?: string;
};

interface WorkspaceWorkflowAction {
    kind: WorkflowPresentationAction["kind"] | RetryWorkRecordAction["kind"];
    planId?: string;
}

interface PendingCommandPicker {
    name: string;
    finish: CommandMetric;
}

type ComposerSelection = (value: string) => boolean | void | Promise<boolean | void>;

export interface SessionComposerProps {
    id: string;
    draft: string;
    disabled?: boolean;
    controlsDisabled?: boolean;
    canSend?: boolean;
    submitting?: boolean;
    onDraftChange: (value: string) => void;
    onSubmit: () => void;
    onResizeStart?: () => void;
    onResize?: () => void;
    onStop?: () => void;
    sendLabel?: string;
    steeringMessages?: RuntimeQueuedMessage[];
    onPaste?: (event: ClipboardEvent<HTMLTextAreaElement>) => void;
    onFiles?: (files: File[]) => void;
    imageAttachments?: SessionImageAttachmentDraft[];
    onRemoveImage?: (id: string) => void;
    agents?: SessionAgentOption[];
    models?: SessionModelOption[];
    thinkingLevels?: string[];
    agentValue?: string;
    mascotAgent?: string;
    mascotParentAgent?: string;
    mascotActivity?: ReturnType<typeof mascotPose>;
    mascotVisible?: boolean;
    modelValue?: string;
    thinkingValue?: string;
    onAgentChange: ComposerSelection;
    onModelChange: ComposerSelection;
    onThinkingChange: ComposerSelection;
    agentFallback?: ReactNode;
    modelFallback?: ReactNode;
    thinkingFallback?: ReactNode;
    commands?: SessionCommand[];
    onCommand?: (text: string) => boolean | Promise<boolean>;
    onCommandPickerOpen?: (name: string, alias?: string) => void;
    onCommandPickerCancel?: () => void;
}

// Storage and HTTP responses use the browser's existing wire formats.
function asRecord<Fields>(value: unknown): Partial<Fields> {
    return value && typeof value === "object" ? (value as Partial<Fields>) : {};
}

function ownerCookie(name: string) {
    return (
        document.cookie
            .split("; ")
            .find((value) => value.startsWith(`${name}=`))
            ?.split("=")
            .slice(1)
            .join("=") || ""
    );
}

async function ownerFetch<Payload = OwnerResponseError>(url: string, options: RequestInit = {}): Promise<Payload> {
    const headers = new Headers(options.headers || {});
    if (!headers.has("content-type")) headers.set("content-type", "application/json");
    headers.set("x-runwield-csrf", decodeURIComponent(ownerCookie("rw_owner_csrf")));
    const response = await fetch(url, { ...options, headers });
    const payload: Payload & OwnerResponseError = await response.json().catch(() => ({}));
    if (!response.ok || payload.error) {
        const error = new Error(payload.error || `Request failed with ${response.status}`);
        Reflect.set(error, "status", response.status);
        Reflect.set(error, "payload", payload);
        throw error;
    }
    return payload;
}

/**
 * Open the current Workspace review, or wait for its operation to publish it.
 */
export async function requestWorkspacePlanReview(
    projectId: string,
    sessionId: string,
    isCurrent: () => boolean = () => true,
) {
    try {
        const result = await ownerFetch<PlanReviewResponse>(
            `/api/owner/projects/${encodeURIComponent(projectId)}/sessions/${encodeURIComponent(
                sessionId,
            )}/plan-review`,
            {
                method: "POST",
                body: JSON.stringify({
                    requestId: crypto.randomUUID(),
                }),
            },
        );
        if (result.kind === "busy" || result.kind === "no_reference") return result.message;
        if (result.url) {
            workspaceNavigate(result.url);
            return;
        }
        if (!result.operationId) {
            return result.message || "Plan review is not available.";
        }
        // The review surface is published by the existing interaction, not by a second turn.
        while (isCurrent()) {
            const current = await ownerFetch<OperationSnapshot>(
                `/api/owner/session-operations/${encodeURIComponent(result.operationId)}?view=plan-review`,
            );
            const reviewUrl =
                current?.liveInteraction?.request?.type === "plan_review"
                    ? current.liveInteraction.request.reviewUrl
                    : "";
            if (reviewUrl) {
                workspaceNavigate(reviewUrl);
                return;
            }
            if (current.status !== "running") {
                return current.error || "Plan review finished without opening a review surface.";
            }
            await new Promise<void>((resolve) => setTimeout(resolve, 300));
        }
    } catch (error) {
        return errorMessage(error);
    }
}

function readStored<Value>(key: string): Value | null {
    try {
        return JSON.parse(readSessionDraft(key) || "null");
    } catch {
        return null;
    }
}

function errorMessage<ErrorValue>(error: ErrorValue) {
    return error instanceof Error ? error.message : String(error);
}

function workspaceNavigate(href: string, history: "push" | "replace" = "push", onComplete?: (error?: Error) => void) {
    const event = new CustomEvent("runwield:workspace-navigate", {
        cancelable: true,
        detail: { href, history, onComplete },
    });
    if (document.dispatchEvent(event)) {
        if (history === "replace") globalThis.location.replace(href);
        else globalThis.location.assign(href);
    }
}

export function serializeSessionImageForRequest(image: SessionImageAttachmentDraft) {
    return { base64: image.base64, mimeType: image.mimeType };
}

async function readPastedImage(file: File) {
    if (!/^image\/(png|jpeg|jpg|gif|webp)$/.test(file.type)) throw new Error("Attach a PNG, JPEG, GIF, or WebP image.");
    if (file.size > 7 * 1024 * 1024) throw new Error("This image is too large. Choose an image smaller than 7 MB.");
    const dataUrl = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result || ""));
        reader.onerror = () => reject(reader.error || new Error("Image paste failed."));
        reader.readAsDataURL(file);
    });
    const marker = ";base64,";
    const markerIndex = dataUrl.indexOf(marker);
    if (markerIndex < 0) throw new Error("Image paste did not include base64 data.");
    return {
        id: crypto.randomUUID(),
        name: file.name || "pasted-image",
        mimeType: file.type,
        base64: dataUrl.slice(markerIndex + marker.length),
    };
}

type DraftRecoveryInput = Pick<StoredSessionRequest, "status" | "responseAccepted">;

export function draftRecoveryDecision(
    input: DraftRecoveryInput,
): "idle" | "retry-same-envelope" | "poll-operation" | "manual-resubmit" {
    if (input.status === "running" || input.status === "accepted" || input.responseAccepted) return "poll-operation";
    if (input.status === "network-error") return "retry-same-envelope";
    if (input.status === "conflict" || input.status === "unavailable") return "manual-resubmit";
    return "idle";
}

interface OperationPollInput {
    cancelled: boolean;
    currentOperationId?: string;
    polledOperationId: string;
}

export function shouldApplyOperationPoll(input: OperationPollInput) {
    return !input.cancelled && input.currentOperationId === input.polledOperationId;
}

export function reduceOperationTransientItems(events: TimelineEvent[] | undefined | null) {
    return reduceSessionEvents(
        Array.isArray(events) ? events.filter((event) => !event.eventId && event.type !== "interaction_requested") : [],
        { source: "transient" },
    );
}

export function latestLiveWorkflowInteraction(items: TimelineItem[]) {
    return (
        [...items]
            .reverse()
            .find(
                (item) =>
                    item?.source === "transient" &&
                    ["interaction", "plan-review", "code-review"].includes(item.kind) &&
                    item.interactionId,
            ) || null
    );
}

let operationNotificationController: SessionTabNotificationController | null = null;

function getOperationNotificationController() {
    if (!operationNotificationController) {
        operationNotificationController = createSessionTabNotificationController();
    }
    return operationNotificationController;
}

export function disposeOperationBrowserNotifications() {
    operationNotificationController?.dispose();
    operationNotificationController = null;
}

export function observeOperationBrowserNotifications(
    current: NotificationOperation,
    payload: OperationNotificationPayload,
    cursorRef: RefObject<NotificationCursor | null>,
) {
    const events = (Array.isArray(payload.events) ? payload.events : [])
        // Tagged events are delivered by the persistent Workspace notification stream.
        .filter(
            (event) =>
                !event.notificationSurface &&
                !event.eventId &&
                event.type === "attention_requested" &&
                event.reason === "agentStopped",
        );
    const key = `${current.scopeKey || ""}:${current.operationId}`;
    if (!cursorRef.current || cursorRef.current.key !== key) {
        cursorRef.current = {
            key,
            seen: new Set(
                current.restored && current.attempts === 0 ? events.map((event) => JSON.stringify(event)) : [],
            ),
        };
    }
    for (const event of events) {
        const identity = JSON.stringify(event);
        if (cursorRef.current.seen.has(identity)) continue;
        cursorRef.current.seen.add(identity);
        getOperationNotificationController().notifyAgentStopped(event, payload.browserNotificationPolicy);
    }
}

export function syncOperationBrowserNotificationLifecycle({
    operationId,
    scopeKey,
    operationKeyRef,
    cursorRef,
}: NotificationLifecycle) {
    const nextKey = operationId ? `${scopeKey || ""}:${operationId}` : null;
    const previousKey = operationKeyRef.current;
    if (!nextKey) {
        cursorRef.current = null;
        return;
    }
    if (previousKey && previousKey !== nextKey) disposeOperationBrowserNotifications();
    if (previousKey !== nextKey) cursorRef.current = null;
    operationKeyRef.current = nextKey;
}

interface LiveScrollEdgeInput extends Pick<HTMLElement, "scrollHeight" | "scrollTop" | "clientHeight"> {
    threshold?: number;
}

export function isAtLiveScrollEdge(input: LiveScrollEdgeInput) {
    const threshold = typeof input.threshold === "number" ? input.threshold : 48;
    return input.scrollHeight - input.scrollTop - input.clientHeight < threshold;
}

export type SessionModelState = { model?: string; provider?: string };

export type SessionModelSnapshot = { activeModel?: SessionModelState | null; model?: string; provider?: string };

export interface SessionPlanContext extends Partial<Pick<WorkspacePlanMetadata, "planId">> {
    planName?: string;
    triageMeta?: Partial<Pick<WorkspacePlanMetadata, "planId">>;
}
export type SessionPlanSnapshot = {
    workflowContext?: SessionPlanContext | null;
    activeExecutionWorkflow?: SessionPlanContext | null;
    planAssociations?: SessionPlanContext[];
};

export function activePlanId(snapshot: SessionPlanSnapshot | undefined | null) {
    for (const context of [snapshot?.activeExecutionWorkflow, snapshot?.workflowContext]) {
        const planId = context?.planId?.trim() || context?.triageMeta?.planId?.trim();
        if (planId) return planId;
        const planName = context?.planName?.trim();
        if (!planName) continue;
        const association = snapshot?.planAssociations?.findLast((item) => item.planName === planName);
        if (association?.planId) return association.planId;
    }
    return "";
}

interface LiveSessionTimeline {
    snapshot?: Partial<LiveSessionInfo>;
}

export function mergeLiveSessionInfo<Timeline extends LiveSessionTimeline>(
    timeline: Timeline,
    sessionInfo: LiveSessionInfo | null | undefined,
) {
    if (!sessionInfo) return timeline;
    return {
        ...timeline,
        snapshot: {
            ...timeline.snapshot,
            ...sessionInfo,
            planAssociations: mergePlanAssociations(timeline.snapshot?.planAssociations, sessionInfo.planAssociations),
        },
    };
}

export function activePlanHomeUrl(
    projectId: string,
    runwieldSessionId: string,
    snapshot: SessionPlanSnapshot | null | undefined,
) {
    const planId = activePlanId(snapshot);
    return planId
        ? `/projects/${encodeURIComponent(projectId)}/plans/${encodeURIComponent(planId)}?session=${encodeURIComponent(
              runwieldSessionId,
          )}`
        : "";
}

export function activePlanProgressApiUrl(
    projectId: string,
    runwieldSessionId: string,
    snapshot: SessionPlanSnapshot | null | undefined,
) {
    const planId = activePlanId(snapshot);
    return planId
        ? `/api/owner/projects/${encodeURIComponent(projectId)}/plans/${encodeURIComponent(planId)}/progress?session=${encodeURIComponent(
              runwieldSessionId,
          )}`
        : "";
}

function PaperAirplaneIcon() {
    return (
        <svg className="rw-session-toolbar-icon" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
            <path strokeLinecap="round" strokeLinejoin="round" d="M6 12L3.5 4.5 20.5 12 3.5 19.5 6 12Zm0 0h7" />
        </svg>
    );
}

function resizeComposerTextArea(textarea: HTMLTextAreaElement | null) {
    if (!textarea) return;
    textarea.style.height = "auto";
    textarea.style.height = `${textarea.scrollHeight}px`;
}

export function SessionComposer({
    id,
    draft,
    disabled,
    controlsDisabled = disabled,
    canSend,
    submitting,
    onDraftChange,
    onSubmit,
    onResizeStart = undefined,
    onResize = undefined,
    onStop = undefined,
    sendLabel = "Send",
    steeringMessages = [],
    onPaste,
    onFiles,
    imageAttachments = [],
    onRemoveImage,
    agents = [],
    models = [],
    thinkingLevels = [],
    agentValue,
    mascotAgent = agentValue || "",
    mascotParentAgent = undefined,
    mascotActivity = "idle",
    mascotVisible = false,
    modelValue,
    thinkingValue,
    onAgentChange,
    onModelChange,
    onThinkingChange,
    agentFallback = null,
    modelFallback = null,
    thinkingFallback = null,
    commands = [],
    onCommand = undefined,
    onCommandPickerOpen = undefined,
    onCommandPickerCancel = undefined,
}: SessionComposerProps) {
    const textareaRef = useRef<HTMLTextAreaElement>(null);
    const fileInputRef = useRef<HTMLInputElement>(null);
    const composerRef = useRef<HTMLFormElement>(null);
    const primaryButtonRef = useRef<HTMLButtonElement>(null);
    const composerAnimation = useRef<Animation>(null);
    const previousComposerHeight = useRef<number | null>(null);
    const focusInputOnExpand = useRef(false);
    const [expanded, setExpanded] = useState(false);
    const hasDraft = Boolean(draft.trim() || imageAttachments.length);
    const canReopenReview = draft.trim() === "/plan-review";
    const showStop = Boolean(onStop) && !hasDraft;
    const primaryLabel = showStop ? "Stop" : submitting ? "Sending" : sendLabel;
    const selectionSummary = [
        agents.find((agent) => agent.name === agentValue)?.displayName || agentValue || "Agent",
        modelValue?.replace("\u001f", "/") || "Project default",
        thinkingValue || "Default thinking",
    ].join(" · ");
    function setComposerExpanded(nextExpanded: boolean) {
        if (nextExpanded === expanded) return;
        onResizeStart?.();
        previousComposerHeight.current = composerRef.current?.getBoundingClientRect().height ?? null;
        composerAnimation.current?.cancel();
        setExpanded(nextExpanded);
    }
    function expandComposer() {
        focusInputOnExpand.current = true;
        setComposerExpanded(true);
    }
    useLayoutEffect(() => {
        if (expanded) resizeComposerTextArea(textareaRef.current);
        const composer = composerRef.current;
        const previousHeight = previousComposerHeight.current;
        previousComposerHeight.current = null;
        if (composer && previousHeight !== null && !globalThis.matchMedia("(prefers-reduced-motion: reduce)").matches) {
            const styles = getComputedStyle(composer);
            composerAnimation.current = composer.animate(
                [
                    { height: `${previousHeight}px`, overflow: "clip" },
                    { height: `${composer.getBoundingClientRect().height}px`, overflow: "clip" },
                ],
                {
                    duration: Number.parseFloat(styles.getPropertyValue("--rw-control-motion-duration")),
                    easing: styles.getPropertyValue("--rw-control-motion-ease").trim(),
                },
            );
        }
        onResize?.();
        if (expanded && focusInputOnExpand.current) {
            focusInputOnExpand.current = false;
            textareaRef.current?.focus({ preventScroll: true });
        }
    }, [expanded]);
    useEffect(() => () => composerAnimation.current?.cancel(), []);
    const [commandIndex, setCommandIndex] = useState(0);
    const [dismissedCommandDraft, setDismissedCommandDraft] = useState<string | null>(null);
    const commandSuggestions =
        dismissedCommandDraft === draft
            ? []
            : sessionCommandSuggestions(draft, {
                  commands,
                  agents,
                  models,
              });
    const selectedCommandIndex = Math.min(commandIndex, Math.max(0, commandSuggestions.length - 1));
    const commandListId = `${id}-commands`;
    useEffect(() => setCommandIndex(0), [draft]);
    useEffect(() => {
        document.getElementById(`${commandListId}-${selectedCommandIndex}`)?.scrollIntoView({ block: "nearest" });
    }, [commandListId, selectedCommandIndex, draft]);
    async function pickCommand(suggestion: SessionCommandSuggestion) {
        if (suggestion.kind === "command") {
            if (["/agent ", "/model "].includes(suggestion.value)) {
                onCommandPickerOpen?.(suggestion.value.trim().slice(1));
            }
            onDraftChange(suggestion.value);
        } else {
            if (controlsDisabled) return;
            const apply = suggestion.kind === "agent" ? onAgentChange : onModelChange;
            const applied = await apply(suggestion.value);
            if (applied !== false) onDraftChange("");
        }
        textareaRef.current?.focus();
    }
    async function submitComposer() {
        if (draft.startsWith("/") && (await onCommand?.(draft)) === true) return;
        onSubmit();
    }
    useEffect(() => resizeComposerTextArea(textareaRef.current), [draft]);
    return (
        <form
            className="session-composer"
            ref={composerRef}
            data-expanded={expanded}
            onFocusCapture={(event) => {
                const target = event.target as HTMLElement;
                // Keep Stop in place between pointer down and click.
                if (showStop && target === primaryButtonRef.current) return;
                if (!target.classList.contains("session-composer-summary")) setComposerExpanded(true);
            }}
            onBlurCapture={(event) => {
                if (!event.currentTarget.contains(event.relatedTarget)) {
                    setComposerExpanded(false);
                    onCommandPickerCancel?.();
                }
            }}
            onDragOver={(event) => {
                if (event.dataTransfer.types.includes("Files")) event.preventDefault();
            }}
            onDrop={(event) => {
                if (!event.dataTransfer.files.length) return;
                event.preventDefault();
                if (!disabled) onFiles?.(Array.from(event.dataTransfer.files));
            }}
            onSubmit={(event) => {
                event.preventDefault();
                void submitComposer();
            }}
        >
            {commandSuggestions.length > 0 && (
                <div
                    className="rw-command-menu"
                    hidden={!expanded}
                    id={commandListId}
                    role="listbox"
                    aria-label="Commands"
                >
                    {commandSuggestions.map((suggestion, index) => (
                        <button
                            key={suggestion.key}
                            id={`${commandListId}-${index}`}
                            type="button"
                            role="option"
                            aria-selected={index === selectedCommandIndex}
                            disabled={controlsDisabled && suggestion.kind !== "command"}
                            tabIndex={-1}
                            onMouseDown={(event) => event.preventDefault()}
                            onClick={() => pickCommand(suggestion)}
                        >
                            <strong>{suggestion.label}</strong>
                            <span>{suggestion.description}</span>
                        </button>
                    ))}
                </div>
            )}
            {steeringMessages.length ? (
                <ul className="session-composer-queue" hidden={!expanded} aria-label="Pending steering messages">
                    {steeringMessages.map((item) => (
                        <li key={item.id}>
                            <span>Steering · {item.text}</span>
                        </li>
                    ))}
                </ul>
            ) : null}
            <textarea
                ref={textareaRef}
                hidden={!expanded}
                id={id}
                value={draft}
                rows={2}
                disabled={disabled}
                role="combobox"
                aria-autocomplete="list"
                aria-expanded={expanded && commandSuggestions.length > 0}
                aria-controls={commandSuggestions.length ? commandListId : undefined}
                aria-activedescendant={
                    commandSuggestions.length ? `${commandListId}-${selectedCommandIndex}` : undefined
                }
                onPaste={onPaste}
                onChange={(event) => {
                    setDismissedCommandDraft(null);
                    onDraftChange(event.currentTarget.value);
                    resizeComposerTextArea(event.currentTarget);
                }}
                onKeyDown={(event) => {
                    if (event.nativeEvent.isComposing) return;
                    if (commandSuggestions.length) {
                        if (event.key === "Escape") {
                            event.preventDefault();
                            setDismissedCommandDraft(draft);
                            onCommandPickerCancel?.();
                            return;
                        }
                        if (event.key === "ArrowDown" || event.key === "ArrowUp") {
                            event.preventDefault();
                            setCommandIndex(
                                (selectedCommandIndex +
                                    (event.key === "ArrowDown" ? 1 : -1) +
                                    commandSuggestions.length) %
                                    commandSuggestions.length,
                            );
                            return;
                        }
                        if (event.key === "Tab" || (event.key === "Enter" && !event.shiftKey)) {
                            event.preventDefault();
                            void pickCommand(commandSuggestions[selectedCommandIndex]);
                            return;
                        }
                    }
                    if (event.key === "Escape" && onStop) {
                        event.preventDefault();
                        onStop();
                    }
                    if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
                        event.preventDefault();
                        if ((canSend || canReopenReview) && !submitting) void submitComposer();
                    }
                }}
                placeholder="Ask RunWield..."
                aria-label="Message"
            />
            {imageAttachments.length ? (
                <ul
                    className="session-image-attachments rw-image-previews"
                    hidden={!expanded}
                    aria-label="Attached images"
                >
                    {imageAttachments.map((image) => (
                        <li key={image.id}>
                            <img src={`data:${image.mimeType};base64,${image.base64}`} alt={image.name} />
                            <span>
                                {image.name} · {image.mimeType}
                            </span>
                            <button type="button" onClick={() => onRemoveImage?.(image.id)}>
                                Remove
                            </button>
                        </li>
                    ))}
                </ul>
            ) : null}
            <div className="session-composer-actions" aria-label="Session settings">
                {mascotVisible && (
                    <RunWieldMascot agentName={mascotAgent} parentAgentName={mascotParentAgent} pose={mascotActivity} />
                )}
                <input
                    ref={fileInputRef}
                    type="file"
                    accept="image/png,image/jpeg,image/gif,image/webp"
                    multiple
                    hidden
                    onChange={(event) => {
                        onFiles?.(Array.from(event.currentTarget.files || []));
                        event.currentTarget.value = "";
                    }}
                />
                <button
                    type="button"
                    className="rw-toolbar-button session-composer-icon-button session-attach-button"
                    aria-label="Attach image"
                    title="Attach image"
                    disabled={disabled}
                    onClick={() => fileInputRef.current?.click()}
                >
                    <svg
                        className="rw-session-toolbar-icon"
                        viewBox="0 0 24 24"
                        fill="none"
                        stroke="currentColor"
                        strokeWidth={2}
                        aria-hidden="true"
                    >
                        <path strokeLinecap="round" d="M12 5v14M5 12h14" />
                    </svg>
                </button>
                <button
                    type="button"
                    className="session-composer-summary"
                    hidden={expanded}
                    aria-label={`${hasDraft ? "Continue draft" : "Write a message"} · ${selectionSummary}`}
                    title={selectionSummary}
                    disabled={disabled}
                    onPointerDown={(event) => {
                        if (event.button !== 0) return;
                        event.preventDefault();
                        expandComposer();
                    }}
                    onFocus={expandComposer}
                    onClick={expandComposer}
                >
                    <span>{selectionSummary}</span>
                </button>
                <select
                    hidden={!expanded}
                    aria-label="Agent"
                    className="rw-toolbar-select"
                    title={`Agent: ${agents.find((agent) => agent.name === agentValue)?.displayName || agentValue}`}
                    value={agentValue}
                    disabled={controlsDisabled || !agents.length}
                    onChange={(event) => onAgentChange(event.currentTarget.value)}
                >
                    {agentFallback}
                    {agents.map((agent) => (
                        <option key={agent.name} value={agent.name}>
                            {agent.displayName || agent.name}
                        </option>
                    ))}
                </select>
                <select
                    hidden={!expanded}
                    aria-label="Model"
                    className="rw-toolbar-select session-model-select"
                    title={`Provider/model: ${modelValue?.replace("\u001f", "/") || "Project default"}`}
                    value={modelValue}
                    disabled={controlsDisabled || !models.length}
                    onChange={(event) => onModelChange(event.currentTarget.value)}
                >
                    {modelFallback}
                    {models.map((model) => (
                        <option key={`${model.provider}/${model.id}`} value={`${model.provider}\u001f${model.id}`}>
                            {sessionModelLabel(model)}
                        </option>
                    ))}
                </select>
                <select
                    hidden={!expanded}
                    aria-label="Thinking"
                    className="rw-toolbar-select"
                    title={`Thinking: ${thinkingValue}`}
                    value={thinkingValue}
                    disabled={controlsDisabled || !thinkingLevels.length}
                    onChange={(event) => onThinkingChange(event.currentTarget.value)}
                >
                    {thinkingFallback}
                    {thinkingLevels.map((level) => (
                        <option key={level} value={level}>
                            {level}
                        </option>
                    ))}
                </select>
                <button
                    ref={primaryButtonRef}
                    type={showStop ? "button" : "submit"}
                    className="rw-toolbar-button session-composer-icon-button session-send-button"
                    disabled={!showStop && ((!canSend && !canReopenReview) || submitting)}
                    onClick={showStop ? onStop : undefined}
                    aria-label={primaryLabel}
                    title={primaryLabel}
                >
                    {showStop ? (
                        <svg
                            className="rw-session-toolbar-icon"
                            viewBox="0 0 24 24"
                            fill="currentColor"
                            aria-hidden="true"
                        >
                            <rect x="6" y="6" width="12" height="12" rx="2" />
                        </svg>
                    ) : submitting ? (
                        <RunWieldThinkingDots label="Sending" showLabel={false} />
                    ) : (
                        <PaperAirplaneIcon />
                    )}
                </button>
            </div>
        </form>
    );
}

export interface SessionSurfaceProps {
    projectId: string;
    mode?: "list" | "detail" | "new";
    runwieldSessionId?: string;
    initialOperationId?: string;
    planId?: string;
    returnHref?: string;
}

export function SessionSurface({
    projectId,
    mode = "detail",
    runwieldSessionId = "",
    initialOperationId = "",
    planId = "",
    returnHref = "",
}: SessionSurfaceProps) {
    const [listData, setListData] = useState<SessionListData | null>(null);
    const [listPage, setListPage] = useState(0);
    const [listError, setListError] = useState("");
    const [loadingList, setLoadingList] = useState(mode === "list");
    const [savedTimeline, setSavedTimeline] = useState<WorkspaceTimeline | null>(null);
    const [liveSessionInfo, setLiveSessionInfo] = useState<LiveSessionInfo | null>(null);
    const timeline = useMemo(
        () => savedTimeline && mergeLiveSessionInfo(savedTimeline, liveSessionInfo),
        [savedTimeline, liveSessionInfo],
    );
    const [timelineItems, setTimelineItems] = useState<TimelineItem[]>([]);
    const [pendingUserMessages, setPendingUserMessages] = useState<TimelineItem[]>([]);
    const [transientItems, setTransientItems] = useState<TimelineItem[]>([]);
    const [workflowProgress, setWorkflowProgress] = useState<WorkflowProgressResponse | null>(null);
    const [workflowProgressError, setWorkflowProgressError] = useState("");
    const [liveValidationProgress, setLiveValidationProgress] = useState<RuntimeValidationProgress | null>(null);
    const [sessionSidebarTab, setSessionSidebarTab] = useState<SessionSidebarTab>("session");
    const sidebarPlanRef = useRef("");
    const [contextCollapsed, setContextCollapsed] = useState(false);
    const [isNarrowScreen, setIsNarrowScreen] = useState(false);
    useEffect(() => {
        const narrowScreen = globalThis.matchMedia("(max-width: 900px)");
        function syncContextVisibility() {
            setIsNarrowScreen(narrowScreen.matches);
            let savedCollapsed = false;
            try {
                savedCollapsed = localStorage.getItem("runwield:owner:session-context-collapsed") === "true";
            } catch {
                /* Sidebar state is optional. */
            }
            setContextCollapsed(narrowScreen.matches || savedCollapsed);
        }
        syncContextVisibility();
        narrowScreen.addEventListener("change", syncContextVisibility);
        return () => narrowScreen.removeEventListener("change", syncContextVisibility);
    }, []);
    function toggleContext() {
        animateSidebarUpdate(() => {
            setContextCollapsed((current) => {
                const collapsed = !current;
                try {
                    if (!globalThis.matchMedia("(max-width: 900px)").matches) {
                        localStorage.setItem("runwield:owner:session-context-collapsed", String(collapsed));
                    }
                } catch {
                    /* Sidebar state is optional. */
                }
                return collapsed;
            });
        });
    }
    const sidebarSessionRef = useRef("");
    const [detailError, setDetailError] = useState("");
    const [loadingDetail, setLoadingDetail] = useState(mode === "detail");
    const [draft, setDraft] = useState("");
    const [loadedDraftKey, setLoadedDraftKey] = useState("");
    const operationNavigationRef = useRef(false);
    const [imageAttachments, setImageAttachments] = useState<SessionImageAttachmentDraft[]>([]);
    const [advisoryRequestId, setAdvisoryRequestId] = useState<string | undefined>();
    const [savedLaunch, setSavedLaunch] = useState<WorkspaceSessionChange>({});
    const [connectOpen, setConnectOpen] = useState(false);
    const [connectPending, setConnectPending] = useState(false);
    const [connectError, setConnectError] = useState("");
    const [liveTargets, setLiveTargets] = useState<WorkspaceLiveSelection[]>([]);
    const [chosenTarget, setChosenTarget] = useState("");
    const connectRequest = useRef(0);
    const [message, setMessage] = useState("");
    const [operation, setOperation] = useState<ObservedOperation | null>(null);
    const [steeringMessages, setSteeringMessages] = useState<RuntimeQueuedMessage[]>([]);
    const [pendingConfiguration, setPendingConfiguration] = useState<WorkspaceSessionChange | null>(null);
    const [liveThinkingLevel, setLiveThinkingLevel] = useState("");
    useEffect(() => setLiveThinkingLevel(""), [timeline?.snapshot?.activeAgent, timeline?.snapshot?.thinkingLevel]);
    const [sessionOptions, setSessionOptions] = useState<WorkspaceSessionOptions | null>(null);
    const [optionsError, setOptionsError] = useState("");
    const [projects, setProjects] = useState<OwnerProjectView[] | null>(null);
    const [projectsError, setProjectsError] = useState("");
    const [navigationPending, setNavigationPending] = useState(false);
    const navigationInFlight = useRef(false);
    const [requestUnresolved, setRequestUnresolved] = useState(false);
    const [creationAccepted, setCreationAccepted] = useState(false);
    const loadGeneration = useRef(0);
    const optionsGeneration = useRef(0);
    const surfaceCurrent = useRef(true);
    useEffect(() => {
        surfaceCurrent.current = true;
        return () => {
            surfaceCurrent.current = false;
            loadGeneration.current++;
            optionsGeneration.current++;
        };
    }, []);
    async function loadProjects() {
        const generation = ++loadGeneration.current;
        setProjects(null);
        setProjectsError("");
        try {
            const payload = await ownerFetch<WorkspaceProjectsResponse>("/api/owner/projects");
            if (surfaceCurrent.current && generation === loadGeneration.current) {
                setProjects(Array.isArray(payload.projects) ? payload.projects : []);
            }
        } catch (error) {
            if (surfaceCurrent.current && generation === loadGeneration.current) setProjectsError(errorMessage(error));
        }
    }
    const [selectedAgent, setSelectedAgent] = useState("router");
    const [selectedModelKey, setSelectedModelKey] = useState("");
    const [selectedThinking, setSelectedThinking] = useState("default");
    const [modelExplicitlySelected, setModelExplicitlySelected] = useState(false);
    const [thinkingExplicitlySelected, setThinkingExplicitlySelected] = useState(false);
    const [submitting, setSubmitting] = useState(false);
    const [attachingImages, setAttachingImages] = useState(false);
    const [loadingEarlier, setLoadingEarlier] = useState(false);
    const timelineLoadRef = useRef(0);
    const timelineRef = useRef(savedTimeline);
    timelineRef.current = savedTimeline;
    const sessionIdentityRef = useRef(runwieldSessionId);
    sessionIdentityRef.current = runwieldSessionId;
    const [interruptedOperation, setInterruptedOperation] = useState(false);
    const [operationStreamFailed, setOperationStreamFailed] = useState(false);
    const operationRef = useRef(operation);
    operationRef.current = operation;
    const notificationCursorRef = useRef<NotificationCursor | null>(null);
    const notificationOperationKeyRef = useRef<string | null>(null);
    const timelineEndRef = useRef<HTMLDivElement>(null);
    const timelineScrollRef = useRef<HTMLDivElement>(null);
    const historyViewportRef = useRef<HistoryViewport | null>(null);
    const followingLiveEdgeRef = useRef(true);
    const didPinInitialTimelineRef = useRef(false);
    const [, setFollowingLiveEdge] = useState(true);
    const [latestActivityAvailable, setLatestActivityAvailable] = useState(false);
    const [newSessionStorageId] = useState(() => (mode === "new" ? getNewSessionDraftInstanceId(projectId) : ""));
    const sessionStorageId = runwieldSessionId || newSessionStorageId;

    const draftKey = sessionStorageId ? sessionDraftKey(projectId, sessionStorageId) : "";
    const requestKey = sessionStorageId ? sessionRequestKey(projectId, sessionStorageId) : "";
    const attachmentsKey = sessionStorageId ? sessionAttachmentsKey(projectId, sessionStorageId) : "";

    const notificationScopeKey = `${projectId}:${runwieldSessionId || sessionStorageId}`;

    useEffect(() => {
        return () => {
            disposeOperationBrowserNotifications();
            notificationCursorRef.current = null;
            notificationOperationKeyRef.current = null;
        };
    }, [notificationScopeKey]);

    useEffect(() => {
        syncOperationBrowserNotificationLifecycle({
            operationId: operation?.operationId,
            scopeKey: notificationScopeKey,
            operationKeyRef: notificationOperationKeyRef,
            cursorRef: notificationCursorRef,
        });
    }, [notificationScopeKey, operation?.operationId]);

    const listGeneration = useRef(0);
    async function loadList(requestedPage = listPage) {
        const generation = ++listGeneration.current;
        setLoadingList(true);
        setListError("");
        try {
            const query = new URLSearchParams({ page: String(requestedPage), pageSize: String(SESSION_PAGE_SIZE) });
            if (planId) query.set("plan", planId);
            const payload = await ownerFetch<SessionListData>(
                `/api/owner/projects/${encodeURIComponent(projectId)}/sessions?${query}`,
                {
                    method: "GET",
                },
            );
            if (generation === listGeneration.current) {
                setListData(payload);
                if (!payload.sessions?.length && requestedPage > 0) setListPage(requestedPage - 1);
            }
        } catch (error) {
            if (generation === listGeneration.current) setListError(errorMessage(error));
        } finally {
            if (generation === listGeneration.current) setLoadingList(false);
        }
    }

    async function loadSessionOptions(retainPrevious = false) {
        const generation = ++optionsGeneration.current;
        if (!retainPrevious) setSessionOptions(null);
        setOptionsError("");
        try {
            const query =
                mode === "detail" && runwieldSessionId ? `?${new URLSearchParams({ session: runwieldSessionId })}` : "";
            const payload = await ownerFetch<WorkspaceSessionOptions>(
                `/api/owner/projects/${encodeURIComponent(projectId)}/session-options${query}`,
                {
                    method: "GET",
                },
            );
            if (!surfaceCurrent.current || generation !== optionsGeneration.current) return;
            setSessionOptions(payload);
            if (retainPrevious) return payload;
            const defaults = asRecord<WorkspaceSessionChange>(payload.defaults);
            const defaultProvider = typeof defaults.provider === "string" ? defaults.provider : "";
            const defaultModel = typeof defaults.model === "string" ? defaults.model : "";
            setSelectedAgent(
                typeof defaults.agentName === "string" && defaults.agentName ? defaults.agentName : "router",
            );
            setSelectedModelKey(defaultModel ? `${defaultProvider}\u001f${defaultModel}` : "");
            setSelectedThinking(
                typeof defaults.thinkingLevel === "string" && defaults.thinkingLevel
                    ? defaults.thinkingLevel
                    : "default",
            );
            setModelExplicitlySelected(false);
            setThinkingExplicitlySelected(false);
            return payload;
        } catch (error) {
            if (surfaceCurrent.current && generation === optionsGeneration.current) {
                setSessionOptions(null);
                setOptionsError(errorMessage(error));
            }
        }
    }

    function selectNewAgent(agent: SessionAgentOption | undefined) {
        if (!agent) return false;
        const defaults = sessionAgentSelection(agent);
        setSelectedAgent(agent.name);
        setSelectedModelKey(defaults.model ? `${defaults.provider}\u001f${defaults.model}` : "");
        setSelectedThinking(defaults.thinkingLevel);
        setModelExplicitlySelected(false);
        setThinkingExplicitlySelected(false);
        return true;
    }

    function selectNewModel(modelKey: string) {
        setSelectedModelKey(modelKey);
        setModelExplicitlySelected(Boolean(modelKey));
    }

    function selectNewThinking(thinkingLevel: string) {
        setSelectedThinking(thinkingLevel);
        setThinkingExplicitlySelected(thinkingLevel !== "default");
    }

    const pendingPicker = useRef<PendingCommandPicker | null>(null);
    useEffect(() => {
        const pending = pendingPicker.current;
        if (pending && !draft.startsWith(`/${pending.name}`)) {
            pendingPicker.current = null;
            pending.finish("canceled");
        }
    }, [draft]);

    function cancelCommandPicker() {
        const pending = pendingPicker.current;
        pendingPicker.current = null;
        pending?.finish("canceled");
    }

    function openCommandPicker(name: string, alias?: string) {
        if (pendingPicker.current?.name === name) return;
        if (pendingPicker.current) pendingPicker.current.finish("canceled");
        pendingPicker.current = { name, finish: beginClientCommandMetric(name, "opened", alias) };
    }

    function finishCommandPicker(name: string, succeeded: boolean, selected = true) {
        const pending = pendingPicker.current;
        pendingPicker.current = null;
        if (pending?.name !== name) {
            if (!selected) beginClientCommandMetric(name)("rejected");
            return;
        }
        if (selected) pending.finish.dispatch();
        pending.finish(succeeded ? "succeeded" : selected ? "failed" : "rejected");
    }

    function beginClientCommandMetric(commandName: string, startPhase = "start", alias?: string) {
        const invocationId = `cmd_${crypto.randomUUID()}`;
        const startedAt = Date.now();
        let dispatched = false;
        const post = (phase: string, outcome?: string) => {
            if (!projectId) return;
            void ownerFetch(`/api/owner/projects/${encodeURIComponent(projectId)}/command-metrics`, {
                method: "POST",
                body: JSON.stringify({
                    invocationId,
                    command: commandName,
                    alias,
                    kind: "builtin",
                    sessionId: runwieldSessionId || undefined,
                    phase,
                    ...(phase === "finish"
                        ? { outcome, dispatched, durationMs: Math.max(0, Date.now() - startedAt) }
                        : {}),
                }),
            }).catch(() => {});
        };
        post(startPhase);
        const finish = (outcome = "succeeded") => post("finish", outcome);
        finish.dispatch = () => {
            if (dispatched) return;
            dispatched = true;
            post("dispatched");
        };
        return finish;
    }

    async function handleComposerCommand(text: string) {
        const [rawName, ...args] = text.trim().slice(1).split(/\s+/);
        const name = rawName === "models" ? "model" : rawName === "agents" ? "agent" : rawName;
        const available = await loadSessionOptions(true);
        if (!available) return true;
        const command = available.commands?.find((item) => item.name === name);
        if (command?.kind === "prompt") return false;
        if (!command) {
            beginClientCommandMetric(name)("rejected");
            setMessage(`Unknown command: /${name}. Type / to see available commands.`);
            return true;
        }
        const argument = args.join(" ");
        if (name === "plan-review") {
            if (argument || mode === "new") {
                beginClientCommandMetric("plan-review")("rejected");
                setMessage(mode === "new" ? "Open a Session before reviewing a Plan." : "Usage: /plan-review");
                return true;
            }
            const finish = beginClientCommandMetric("plan-review");
            setDraft("");
            finish.dispatch();
            void openPlanReview().then((opened) => finish(opened ? "succeeded" : "failed"));
            return true;
        }
        if (["agent", "model"].includes(name)) {
            if (!argument) {
                openCommandPicker(name, rawName === name ? undefined : rawName);
                setDraft(`/${name} `);
                return true;
            }
            const agent = available.agents.find((item) => item.name === argument || item.displayName === argument);
            const model = available.models.find((item) => sessionModelLabel(item) === argument);
            if ((name === "agent" && !agent) || (name === "model" && !model)) {
                finishCommandPicker(name, false, false);
                setMessage(`No matching ${name}. Choose an available option from the command picker.`);
                return true;
            }
            const finish =
                pendingPicker.current?.name === name
                    ? pendingPicker.current.finish
                    : beginClientCommandMetric(name, "start", rawName === name ? undefined : rawName);
            pendingPicker.current = null;
            finish.dispatch();
            if (mode === "new") {
                if (name === "agent" && !selectNewAgent(agent)) {
                    finish("rejected");
                    return true;
                }
                if (name === "model") selectNewModel(`${model!.provider}\u001f${model!.id}`);
                setDraft("");
                finish();
            } else {
                const change =
                    name === "agent" ? { agentName: agent!.name } : { provider: model!.provider, model: model!.id };
                void configureSession(change)
                    .then((applied) => {
                        if (applied) setDraft("");
                        finish(applied ? "succeeded" : "failed");
                    })
                    .catch(() => finish("failed"));
            }
            return true;
        }
        const finish = beginClientCommandMetric(name);
        finish.dispatch();
        const projectPath = `/projects/${encodeURIComponent(projectId)}`;
        const destination = {
            new: `${projectPath}/sessions/new`,
            resume: `${projectPath}/sessions`,
            settings: `${projectPath}/settings`,
            plans: `${projectPath}/plans`,
        }[name];
        if (destination) {
            setDraft("");
            void saveSessionDraft(draftKey, null)
                .then(() => {
                    finish();
                    workspaceNavigate(destination);
                })
                .catch(() => finish("failed"));
        } else if (name === "help") {
            setDraft("/");
            finish();
        } else {
            setContextCollapsed(false);
            setSessionSidebarTab("session");
            setDraft("");
            finish();
        }
        return true;
    }

    async function openPlanReview() {
        setMessage("Opening Plan review…");
        const sessionId = runwieldSessionId;
        try {
            const message = await requestWorkspacePlanReview(
                projectId,
                sessionId,
                () => sessionIdentityRef.current === sessionId,
            );
            if (message && sessionIdentityRef.current === sessionId) setMessage(message);
            return !message;
        } catch (error) {
            if (sessionIdentityRef.current === sessionId) setMessage(errorMessage(error));
            return false;
        }
    }

    async function fetchTimeline(beforeEventId = "") {
        const existing = timelineRef.current;
        const qs = new URLSearchParams({ limit: String(TIMELINE_PAGE_LIMIT) });
        if (beforeEventId) qs.set("beforeEventId", beforeEventId);
        else if (existing?.nextCursor) qs.set("cursorEventId", existing.nextCursor);
        else qs.set("latest", "true");
        const url = `/api/owner/projects/${encodeURIComponent(projectId)}/sessions/${encodeURIComponent(
            runwieldSessionId,
        )}/timeline`;
        let payload = await ownerFetch<WorkspaceTimeline>(`${url}?${qs}`, { method: "GET" });
        if (beforeEventId || !existing?.nextCursor) return payload;
        const events = [...(payload.cursorReset ? [] : existing.events), ...payload.events];
        // Only catch up new events. Older history is loaded explicitly by the reader.
        while (payload.complete === false) {
            if (!payload.nextCursor || payload.nextCursor === qs.get("cursorEventId")) break;
            qs.set("cursorEventId", payload.nextCursor);
            payload = await ownerFetch<WorkspaceTimeline>(`${url}?${qs}`, { method: "GET" });
            events.push(...payload.events);
        }
        return { ...payload, events, previousCursor: existing.previousCursor };
    }

    function applyTimeline(nextTimeline: WorkspaceTimeline) {
        const events = Array.isArray(nextTimeline.events)
            ? [...new Map(nextTimeline.events.map((event) => [event.eventId, event])).values()]
            : [];
        const merged = { ...nextTimeline, events };
        timelineRef.current = merged;
        setSavedTimeline(merged);
        if (typeof merged.snapshot?.name === "string") {
            document.dispatchEvent(
                new CustomEvent("runwield:session-named", {
                    detail: { projectId, runwieldSessionId, name: merged.snapshot.name },
                }),
            );
        }
        setTimelineItems(reduceSessionEvents(events, { source: "committed" }));
        setPendingUserMessages((messages) => {
            const committedUserText = new Set(
                events.filter((event) => event.type === "user_message").map((event) => event.text),
            );
            return messages.filter((item) => !committedUserText.has(item.text));
        });
    }

    async function loadTimeline() {
        if (!runwieldSessionId) return null;
        const identity = runwieldSessionId;
        const loadId = ++timelineLoadRef.current;
        try {
            const nextTimeline = await fetchTimeline();
            if (sessionIdentityRef.current !== identity || loadId !== timelineLoadRef.current) return null;
            applyTimeline(nextTimeline);
            setDetailError("");
            return nextTimeline;
        } catch (error) {
            if (sessionIdentityRef.current === identity) setDetailError(errorMessage(error));
            return null;
        } finally {
            if (sessionIdentityRef.current === identity) setLoadingDetail(false);
        }
    }

    async function loadEarlierMessages() {
        const cursor = timelineRef.current?.previousCursor;
        if (!cursor || loadingEarlier) return;
        setLoadingEarlier(true);
        const identity = runwieldSessionId;
        const scroller = timelineScrollRef.current;
        const height = scroller?.scrollHeight || 0;
        try {
            const earlier = await fetchTimeline(cursor);
            if (sessionIdentityRef.current !== identity) return;
            const current = timelineRef.current;
            applyTimeline({
                ...current,
                events: [...earlier.events, ...current!.events],
                previousCursor: earlier.previousCursor,
            });
            followingLiveEdgeRef.current = false;
            requestAnimationFrame(() => {
                if (scroller) scroller.scrollTop += scroller.scrollHeight - height;
            });
        } catch (error) {
            setMessage(errorMessage(error));
        } finally {
            setLoadingEarlier(false);
        }
    }

    useEffect(() => {
        didPinInitialTimelineRef.current = false;
        followingLiveEdgeRef.current = true;
        setFollowingLiveEdge(true);
        setLatestActivityAvailable(false);
        if (mode === "list") loadList(listPage);
        if (mode === "detail") {
            connectRequest.current++;
            setConnectOpen(false);
            setConnectPending(false);
            setLiveTargets([]);
            setAdvisoryRequestId(undefined);
            setSavedLaunch({});
            setLiveSessionInfo(null);
            timelineRef.current = null;
            setSavedTimeline(null);
            setLoadingDetail(true);
            loadTimeline();
            loadSessionOptions();
        }
        if (mode === "new") {
            setSavedTimeline(null);
            setTimelineItems([]);
            setPendingUserMessages([]);
            setTransientItems([]);
            setDetailError("");
            setLoadingDetail(false);
            loadSessionOptions();
            loadProjects();
        }
        return () => {
            optionsGeneration.current++;
            loadGeneration.current++;
        };
    }, [mode, projectId, runwieldSessionId, listPage, planId]);

    useEffect(() => {
        if (!draftKey) return;
        let cancelled = false;
        setLoadedDraftKey("");
        void loadSessionDrafts([draftKey, attachmentsKey, requestKey]).then(() => {
            if (cancelled) return;
            const storedDraft = readSessionDraft(draftKey) || "";
            setDraft(storedDraft);
            const storedAttachments = readStored<SessionImageAttachmentDraft[]>(attachmentsKey);
            setImageAttachments(Array.isArray(storedAttachments) ? storedAttachments : []);
            setOperation(null);
            const storedRequest = asRecord<StoredSessionRequest>(readStored(requestKey));
            setRequestUnresolved(
                storedRequest.status === "network-error" ||
                    storedRequest.status === "pending" ||
                    Boolean(storedRequest.operationId),
            );
            setCreationAccepted(Boolean(storedRequest.responseAccepted));
            const restoredOperationId = initialOperationId || storedRequest.operationId;
            if (restoredOperationId) {
                setOperation({
                    operationId: restoredOperationId,
                    status: "running",
                    observed: 0,
                    attempts: 0,
                    restored: true,
                });
                if (restoredOperationId === storedRequest.operationId) setMessage("Reconnected.");
            } else if (storedRequest.requestId && storedRequest.status === "network-error") {
                if (mode === "detail") {
                    const { agentName, model, provider, thinkingLevel } = storedRequest;
                    setSavedLaunch({ agentName, model, provider, thinkingLevel });
                }
                setMessage("The connection was interrupted. Send again to retry your message.");
            }
            setLoadedDraftKey(draftKey);
        });
        return () => {
            cancelled = true;
        };
    }, [draftKey, requestKey, attachmentsKey, initialOperationId]);

    useEffect(() => {
        if (!draftKey || loadedDraftKey !== draftKey) return;
        if (draft) saveSessionDraft(draftKey, draft);
        else saveSessionDraft(draftKey, null);
    }, [draft, draftKey, loadedDraftKey]);

    useEffect(() => {
        if (!attachmentsKey || loadedDraftKey !== draftKey) return;
        void saveSessionDraft(attachmentsKey, imageAttachments.length ? JSON.stringify(imageAttachments) : null).then(
            (saved) => {
                if (!saved && imageAttachments.length) {
                    setMessage("Image kept in this tab. Browser storage is unavailable; send before closing it.");
                }
            },
        );
    }, [attachmentsKey, imageAttachments, draftKey, loadedDraftKey]);

    useEffect(() => {
        if (!timeline || !runwieldSessionId) return;
        const planId = activePlanId(timeline.snapshot);
        if (sidebarSessionRef.current !== runwieldSessionId) {
            sidebarSessionRef.current = runwieldSessionId;
            setSessionSidebarTab(defaultSessionSidebarTab(Boolean(planId)));
        } else if (planId && planId !== sidebarPlanRef.current) {
            setSessionSidebarTab("workflow");
        }
        sidebarPlanRef.current = planId;
    }, [timeline, runwieldSessionId]);

    async function createSession() {
        const text = draft;
        if (
            (!text.trim() && !imageAttachments.length) ||
            submitting ||
            attachingImages ||
            navigationPending ||
            !sessionOptions ||
            !projects?.some((project) => project.projectId === projectId && isProjectAvailable(project)) ||
            loadedDraftKey !== draftKey
        )
            return;
        scrollToLiveEdge();
        setSubmitting(true);
        setRequestUnresolved(true);
        setMessage("");
        const [selectedProvider, selectedModel] = selectedModelKey ? selectedModelKey.split("\u001f") : ["", ""];
        const existing = asRecord<StoredSessionRequest>(readStored(requestKey));
        const envelope =
            existing.requestId && existing.status === "network-error"
                ? existing
                : {
                      requestId: crypto.randomUUID(),
                      text,
                      images: imageAttachments.map(serializeSessionImageForRequest),
                      agentName: selectedAgent,
                      model: modelExplicitlySelected ? selectedModel || "" : "",
                      provider: modelExplicitlySelected ? selectedProvider || "" : "",
                      thinkingLevel: thinkingExplicitlySelected ? selectedThinking : "default",
                      status: "pending",
                      createdAt: new Date().toISOString(),
                  };
        await saveSessionDraft(requestKey, JSON.stringify(envelope));
        setPendingUserMessages([
            {
                kind: "message",
                role: "user",
                key: `pending-user:${envelope.requestId}`,
                text: envelope.text,
                images: envelope.images,
                source: "transient",
            },
        ]);
        try {
            const payload = await ownerFetch<SessionCreateResponse>(
                `/api/owner/projects/${encodeURIComponent(projectId)}/sessions`,
                {
                    method: "POST",
                    body: JSON.stringify({
                        requestId: envelope.requestId,
                        text: envelope.text,
                        images: envelope.images || [],
                        agentName: envelope.agentName,
                        model: envelope.model,
                        provider: envelope.provider,
                        thinkingLevel: envelope.thinkingLevel,
                    }),
                },
            );
            if (!surfaceCurrent.current) return;
            setCreationAccepted(true);
            setDraft("");
            setImageAttachments([]);
            const stored = {
                ...envelope,
                status: payload.status || "running",
                operationId: payload.operationId,
                responseAccepted: true,
            };
            await saveSessionDraft(requestKey, JSON.stringify(stored));
            if (!surfaceCurrent.current) return;
            if (payload.runwieldSessionId) {
                await saveSessionDraft(sessionRequestKey(projectId, payload.runwieldSessionId), JSON.stringify(stored));
                await saveSessionDraft(requestKey, null);
                if (!surfaceCurrent.current) return;
                workspaceNavigate(
                    `/projects/${encodeURIComponent(projectId)}/sessions/${encodeURIComponent(
                        payload.runwieldSessionId,
                    )}`,
                    "replace",
                );
                return;
            }
            if (payload.operationId) {
                setOperation({
                    operationId: payload.operationId,
                    status: payload.status || "running",
                    observed: 0,
                    attempts: 0,
                });
                setMessage("");
            }
        } catch (error) {
            if (!surfaceCurrent.current) return;
            setPendingUserMessages([]);
            const errorRecord = asRecord<OwnerRequestError>(error);
            const status = Number(errorRecord.status || 0);
            await saveSessionDraft(
                requestKey,
                JSON.stringify({
                    ...envelope,
                    status: status === 422 ? "validation-error" : "network-error",
                }),
            );
            setRequestUnresolved(status !== 422);
            setMessage(errorMessage(error));
        } finally {
            if (surfaceCurrent.current) setSubmitting(false);
        }
    }

    async function handleComposerFiles(files: File[]) {
        if (!files.length || attachingImages) return;
        setAttachingImages(true);
        try {
            const images = await Promise.all(files.map(readPastedImage));
            const size = [...imageAttachments, ...images].reduce((total, image) => total + image.base64.length, 0);
            if (size > 10 * 1024 * 1024) {
                throw new Error(
                    "These images are too large to send together. Remove an image or choose smaller files.",
                );
            }
            setImageAttachments((current) => [...current, ...images]);
            setMessage(`${files.length} image${files.length === 1 ? "" : "s"} attached.`);
        } catch (error) {
            setMessage(errorMessage(error));
        } finally {
            setAttachingImages(false);
        }
    }

    async function handleComposerPaste(event: ClipboardEvent<HTMLTextAreaElement>) {
        const files = new Map<string, File>();
        for (const file of Array.from(event.clipboardData?.files || [])) {
            if (file.type.startsWith("image/")) files.set(`${file.name}:${file.size}`, file);
        }
        for (const item of Array.from(event.clipboardData?.items || [])) {
            if (item.kind !== "file" || !item.type.startsWith("image/")) continue;
            const file = item.getAsFile();
            if (file) files.set(`${file.name}:${file.size}`, file);
        }
        if (!files.size) return;
        event.preventDefault();
        const pastedText = event.clipboardData.getData("text/plain");
        if (pastedText) {
            const input = event.currentTarget;
            setDraft(draft.slice(0, input.selectionStart) + pastedText + draft.slice(input.selectionEnd));
        }
        await handleComposerFiles([...files.values()]);
    }

    function removeImageAttachment(id: string) {
        setImageAttachments((current) => current.filter((image) => image.id !== id));
    }

    async function configureSession(change: WorkspaceSessionChange) {
        const current = operationRef.current;
        if (!current) {
            setSavedLaunch((prior) => ({ ...(change.agentName ? {} : prior), ...change }));
            return true;
        }
        setMessage("");
        try {
            const result = await ownerFetch<SessionConfigureResponse>(
                `/api/owner/projects/${encodeURIComponent(projectId)}/sessions/${encodeURIComponent(runwieldSessionId)}/configure`,
                {
                    method: "POST",
                    body: JSON.stringify({ operationId: current.operationId, selection: current.selection, ...change }),
                },
            );
            setPendingConfiguration(result.pendingConfiguration || null);
            if (change.agentName) setLiveThinkingLevel("");
            if (change.thinkingLevel) setLiveThinkingLevel(change.thinkingLevel);
            setMessage(result.status === "staged" ? "Applies after this response." : "Thinking level updated.");
            return true;
        } catch (error) {
            setMessage(errorMessage(error));
            return false;
        }
    }

    async function cancelOperation() {
        const current = operationRef.current;
        if (!current) return;
        setMessage("");
        try {
            await ownerFetch(`/api/owner/session-operations/${encodeURIComponent(current.operationId)}/cancel`, {
                method: "POST",
                body: JSON.stringify({ selection: current.selection }),
            });
            setMessage("Stop requested.");
        } catch (error) {
            setMessage(errorMessage(error));
        }
    }

    function acceptContinuation(envelope: StoredSessionRequest, payload: ContinuationResponse) {
        setPendingUserMessages((messages) => [
            ...messages,
            {
                kind: "message",
                role: "user",
                key: `pending-user:${envelope.requestId}`,
                text: envelope.text,
                images: envelope.images,
                timestamp: envelope.createdAt,
                source: "transient",
            },
        ]);
        const stored = {
            ...envelope,
            status: payload.status || "running",
            operationId: payload.operationId,
            responseAccepted: true,
        };
        saveSessionDraft(requestKey, JSON.stringify(stored));
        setOperationStreamFailed(false);
        setOperation({
            operationId: payload.operationId,
            status: payload.status || "running",
            observed: 0,
            attempts: 0,
        });
        setMessage("");
        if (payload.overlap) setAdvisoryRequestId(envelope.requestId);
    }

    async function postContinuation(envelope: StoredSessionRequest) {
        return await ownerFetch<ContinuationResponse>(
            `/api/owner/projects/${encodeURIComponent(projectId)}/sessions/${encodeURIComponent(
                runwieldSessionId,
            )}/continue`,
            {
                method: "POST",
                body: JSON.stringify({
                    requestId: envelope.requestId,
                    agentName: envelope.agentName,
                    model: envelope.model,
                    provider: envelope.provider,
                    thinkingLevel: envelope.thinkingLevel,
                    text: envelope.text,
                    images: Array.isArray(envelope.images) ? envelope.images : [],
                }),
            },
        );
    }

    function leaveSelectedOperation() {
        const current = operationRef.current;
        if (current && !["completed", "failed", "canceled", "unknown"].includes(current.status)) {
            setLiveTargets((targets) =>
                current.selection && !targets.some((target) => target.operationId === current.selection?.operationId)
                    ? [...targets, current.selection]
                    : targets,
            );
        }
        operationRef.current = null;
        setOperation(null);
        setLiveSessionInfo(null);
        setLiveValidationProgress(null);
        setTransientItems([]);
        setPendingUserMessages([]);
        setPendingConfiguration(null);
        setSteeringMessages([]);
        setLiveThinkingLevel("");
        setInterruptedOperation(false);
        setMessage("");
        void saveSessionDraft(requestKey, null);
    }

    function startAnotherAgent() {
        if (operationRef.current) leaveSelectedOperation();
        const composer = document.querySelector(".session-surface-detail .session-composer");
        const input = composer?.querySelector<HTMLTextAreaElement>("textarea");
        if (input && !input.hidden) input.focus();
        else composer?.querySelector<HTMLButtonElement>(".session-composer-summary")?.click();
    }

    const liveUrl = `/api/owner/projects/${encodeURIComponent(projectId)}/sessions/${encodeURIComponent(runwieldSessionId)}/live`;

    async function discoverRunningAgents() {
        const request = ++connectRequest.current;
        setConnectOpen(true);
        setConnectPending(true);
        setLiveTargets([]);
        setConnectError("");
        setChosenTarget("");
        try {
            const { targets } = await ownerFetch<LiveSessionResponse>(liveUrl);
            if (request !== connectRequest.current || !surfaceCurrent.current) return;
            setLiveTargets(targets);
            if (targets.length === 1) setChosenTarget(targets[0].operationId);
        } catch (error) {
            if (request === connectRequest.current) setConnectError(errorMessage(error));
        } finally {
            if (request === connectRequest.current) setConnectPending(false);
        }
    }

    async function connectRunningAgent() {
        const selection = liveTargets.find((target) => target.operationId === chosenTarget);
        if (!selection || connectPending) return;
        const request = ++connectRequest.current;
        setConnectPending(true);
        setConnectError("");
        try {
            const payload = await ownerFetch<OperationSnapshot>(`${liveUrl}/attach`, {
                method: "POST",
                body: JSON.stringify(selection),
            });
            if (request !== connectRequest.current || !surfaceCurrent.current) return;
            if (operationRef.current?.operationId !== payload.operationId) leaveSelectedOperation();
            setOperationStreamFailed(false);
            setConnectOpen(false);
            await applyOperationSnapshot({ operationId: payload.operationId, attempts: 0 }, payload);
        } catch (error) {
            if (request === connectRequest.current) {
                setLiveTargets((targets) => targets.filter((target) => target.operationId !== selection.operationId));
                setChosenTarget("");
                setConnectError(errorMessage(error));
            }
        } finally {
            if (request === connectRequest.current) setConnectPending(false);
        }
    }

    async function sendRequest() {
        const text = draft;
        if (
            (!text.trim() && !imageAttachments.length) ||
            submitting ||
            attachingImages ||
            loadedDraftKey !== draftKey ||
            !timeline
        )
            return;
        scrollToLiveEdge();
        setSubmitting(true);
        setMessage("");
        const existing = asRecord<StoredSessionRequest>(readStored(requestKey));
        const images = imageAttachments.map(serializeSessionImageForRequest);
        const current = operationRef.current;
        const retry =
            !current &&
            existing.status === "network-error" &&
            existing.text === text &&
            JSON.stringify(existing.images) === JSON.stringify(images) &&
            existing.agentName === savedLaunch.agentName &&
            existing.model === savedLaunch.model &&
            existing.provider === savedLaunch.provider &&
            existing.thinkingLevel === savedLaunch.thinkingLevel;
        const envelope: StoredSessionRequest = retry
            ? existing
            : {
                  ...savedLaunch,
                  requestId: crypto.randomUUID(),
                  text,
                  images,
                  status: "pending",
                  createdAt: new Date().toISOString(),
              };
        try {
            if (current) {
                const result = await ownerFetch<SessionSteerResponse>(
                    `/api/owner/projects/${encodeURIComponent(projectId)}/session-operations/${encodeURIComponent(current.operationId)}/steer`,
                    {
                        method: "POST",
                        body: JSON.stringify({
                            requestId: envelope.requestId,
                            text,
                            images,
                            selection: current.selection,
                        }),
                    },
                );
                if (!result.ok || !result.queued)
                    throw new Error("The selected agent did not accept the message. Your draft is still available.");
            } else {
                setAdvisoryRequestId(liveTargets.length ? envelope.requestId : undefined);
                await saveSessionDraft(requestKey, JSON.stringify(envelope));
                const payload = await postContinuation(envelope);
                acceptContinuation(envelope, payload);
                setSavedLaunch({});
            }
            setDraft("");
            setImageAttachments([]);
        } catch (error) {
            if (!current) {
                const status = asRecord<OwnerRequestError>(error).status;
                await saveSessionDraft(
                    requestKey,
                    JSON.stringify({ ...envelope, status: status ? "rejected" : "network-error" }),
                );
            }
            setMessage(errorMessage(error));
        } finally {
            setSubmitting(false);
        }
    }

    async function applyOperationSnapshot(current: OperationAttempt, payload: OperationSnapshot) {
        setLiveSessionInfo(payload.sessionInfo || null);
        const events = Array.isArray(payload.events) ? payload.events : [];
        const validationEvent = events.findLast((event) => event.validationProgress);
        setLiveValidationProgress(
            validationEvent ? { ...validationEvent.validationProgress!, message: validationEvent.message } : null,
        );
        let items = reduceOperationTransientItems(events);
        if (payload.liveInteraction?.interactionId) {
            items = items.filter((item) => item.kind !== "busy");
            const request = payload.liveInteraction.request || {};
            const isPlanReview = request.type === "plan_review";
            const isCodeReview = request.type === "code_review";
            items = [
                ...items,
                {
                    kind: isPlanReview ? "plan-review" : isCodeReview ? "code-review" : "interaction",
                    key: `interaction:${payload.liveInteraction.interactionId}`,
                    interactionId: payload.liveInteraction.interactionId,
                    operationId: current.operationId,
                    request,
                    reviewUrl: request.reviewUrl,
                    source: "transient",
                },
            ];
        }
        setTransientItems(items);
        const next = {
            operationId: current.operationId,
            remote: payload.remote === true,
            selection:
                payload.selection ??
                (operationRef.current?.operationId === current.operationId
                    ? operationRef.current.selection
                    : undefined),
            streamUnavailable: payload.streamUnavailable,
            status: payload.status || "unknown",
            observed: events.length,
            attempts: current.attempts + 1,
        };
        operationRef.current = next;
        setOperation(next);
        setPendingConfiguration(payload.pendingConfiguration || null);
        setSteeringMessages((payload.queuedMessages || []).filter((item) => item.delivery === "steer"));
        if (payload.runwieldSessionId && (mode === "new" || payload.runwieldSessionId !== runwieldSessionId)) {
            if (operationNavigationRef.current) return;
            operationNavigationRef.current = true;
            await saveSessionDraft(
                sessionRequestKey(projectId, payload.runwieldSessionId),
                JSON.stringify({
                    ...asRecord<StoredSessionRequest>(readStored(requestKey)),
                    operationId: current.operationId,
                }),
            );
            await saveSessionDraft(requestKey, null);
            workspaceNavigate(
                `/projects/${encodeURIComponent(projectId)}/sessions/${encodeURIComponent(payload.runwieldSessionId)}`,
                "replace",
            );
            return;
        }
        if (!["completed", "canceled", "failed", "unknown"].includes(next.status)) return;
        const storedRequest = asRecord<StoredSessionRequest>(readStored(requestKey));
        const preserveRequest =
            initialOperationId === current.operationId && storedRequest.operationId !== current.operationId;
        if (next.status === "failed" && !preserveRequest) {
            const failedRequest = storedRequest;
            if (
                failedRequest.operationId === current.operationId &&
                typeof failedRequest.text === "string" &&
                !draft &&
                !imageAttachments.length
            ) {
                setDraft(failedRequest.text);
                const images = Array.isArray(failedRequest.images) ? failedRequest.images : [];
                const attachments = images.map((image, index) => ({
                    ...image,
                    id: crypto.randomUUID(),
                    name: `Image ${index + 1}`,
                }));
                setImageAttachments(attachments);
                await saveSessionDraft(draftKey, failedRequest.text);
                await saveSessionDraft(attachmentsKey, JSON.stringify(attachments));
            }
            await saveSessionDraft(requestKey, null);
        }
        if (next.status === "completed" || next.status === "canceled") {
            if (!preserveRequest) await saveSessionDraft(requestKey, null);
            setMessage("");
        } else {
            if (next.status === "unknown") setInterruptedOperation(true);
            setMessage(
                next.status === "unknown"
                    ? "The agent was interrupted. Ask it to continue."
                    : payload.error || "The response failed. Your conversation is saved.",
            );
        }
        if (next.selection)
            setLiveTargets((targets) => targets.filter((target) => target.operationId !== next.selection?.operationId));
        setLiveSessionInfo(null);
        setPendingUserMessages([]);
        setPendingConfiguration(null);
        setSteeringMessages([]);
        setLiveThinkingLevel("");
        setOperationStreamFailed(false);
        setOperation(null);
        setTransientItems([]);
        operationRef.current = null;
        document.dispatchEvent(new CustomEvent("runwield:session-updated"));
        await loadTimeline();
    }

    useEffect(() => {
        if (!operation?.operationId) return undefined;
        let cancelled = false;
        let receivedTerminal = false;
        const observeSnapshot = async (current: OperationAttempt, payload: OperationSnapshot) => {
            if (
                !shouldApplyOperationPoll({
                    cancelled,
                    currentOperationId: operationRef.current?.operationId,
                    polledOperationId: current.operationId,
                })
            )
                return;
            observeOperationBrowserNotifications(
                { ...current, scopeKey: notificationScopeKey },
                payload,
                notificationCursorRef,
            );
            await applyOperationSnapshot(current, payload);
        };
        if (typeof EventSource !== "undefined" && !operationStreamFailed && !operation.streamUnavailable) {
            const source = new EventSource(
                `/api/owner/session-operations/${encodeURIComponent(operation.operationId)}/stream`,
            );
            source.onmessage = (event: MessageEvent<string>) => {
                const current = operationRef.current;
                if (!current || cancelled || current.operationId !== operation.operationId) return;
                try {
                    const payload: OperationSnapshot = JSON.parse(event.data);
                    if (["completed", "canceled", "failed", "unknown"].includes(payload.status)) {
                        receivedTerminal = true;
                        source.close();
                    }
                    void observeSnapshot(current, payload).catch((error) => setMessage(errorMessage(error)));
                } catch (error) {
                    setMessage(`Observation interrupted: ${errorMessage(error)}.`);
                }
            };
            source.onerror = () => {
                if (cancelled || receivedTerminal) return;
                setMessage("");
                setOperationStreamFailed(true);
                source.close();
            };
            return () => {
                cancelled = true;
                source.close();
            };
        }
        let pending = false;
        const controller = new AbortController();
        const tick = async () => {
            const current = operationRef.current;
            if (!current || cancelled || pending || current.operationId !== operation.operationId) return;
            pending = true;
            try {
                const payload = await ownerFetch<OperationSnapshot>(
                    `/api/owner/session-operations/${encodeURIComponent(current.operationId)}`,
                    { method: "GET", signal: controller.signal },
                );
                await observeSnapshot(current, payload);
            } catch (error) {
                if (!cancelled && !controller.signal.aborted) {
                    setMessage(
                        `Observation interrupted: ${errorMessage(error)}. The server-owned operation was not canceled.`,
                    );
                }
            } finally {
                pending = false;
            }
        };
        const id = setInterval(tick, POLL_INTERVAL_MS);
        void tick();
        return () => {
            cancelled = true;
            clearInterval(id);
            controller.abort();
        };
    }, [
        operation?.operationId,
        operation?.streamUnavailable,
        operationStreamFailed,
        requestKey,
        mode,
        projectId,
        notificationScopeKey,
    ]);

    useEffect(() => {
        if (mode !== "detail" || !timeline) {
            setWorkflowProgress(null);
            setWorkflowProgressError("");
            return;
        }
        const apiUrl = activePlanProgressApiUrl(projectId, runwieldSessionId, timeline.snapshot);
        if (!apiUrl) {
            setWorkflowProgress(null);
            setWorkflowProgressError("");
            return;
        }
        let cancelled = false;
        let refreshing = false;
        setWorkflowProgress(null);
        setWorkflowProgressError("");
        const refresh = async () => {
            if (cancelled || refreshing) return;
            refreshing = true;
            try {
                const payload = await ownerFetch<WorkflowProgressResponse>(apiUrl, { method: "GET" });
                if (!cancelled) {
                    setWorkflowProgress(payload);
                    setWorkflowProgressError("");
                }
            } catch (error) {
                if (!cancelled) setWorkflowProgressError(errorMessage(error));
            } finally {
                refreshing = false;
            }
        };
        void refresh();
        const id = setInterval(refresh, PLAN_PROGRESS_REFRESH_INTERVAL_MS);
        return () => {
            cancelled = true;
            clearInterval(id);
        };
    }, [mode, projectId, runwieldSessionId, activePlanId(timeline?.snapshot)]);

    function captureHistoryViewport() {
        const scroller = timelineScrollRef.current;
        if (!scroller) return;
        historyViewportRef.current = {
            height: scroller.clientHeight,
            bottomGap: scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight,
        };
    }

    function restoreHistoryViewport() {
        const scroller = timelineScrollRef.current;
        const previous = historyViewportRef.current;
        if (!scroller || !previous) return;
        scroller.scrollTop = scroller.scrollHeight - scroller.clientHeight - previous.bottomGap;
        captureHistoryViewport();
    }

    useLayoutEffect(() => {
        const scroller = timelineScrollRef.current;
        if (!scroller) return;
        captureHistoryViewport();
        const resize = new ResizeObserver(() => {
            const previous = historyViewportRef.current;
            const height = scroller.clientHeight;
            if (!previous || previous.height === height) return;
            // Use the saved gap: browsers may clamp scrollTop before resize is delivered.
            restoreHistoryViewport();
        });
        resize.observe(scroller);
        return () => resize.disconnect();
    }, [mode, Boolean(timeline)]);

    function scrollToLiveEdge() {
        const scroller = timelineScrollRef.current;
        if (scroller) scroller.scrollTop = scroller.scrollHeight;
        followingLiveEdgeRef.current = true;
        setFollowingLiveEdge(true);
        setLatestActivityAvailable(false);
    }

    function updateScrollFollowState() {
        const scroller = timelineScrollRef.current;
        if (!scroller) return;
        if (historyViewportRef.current && historyViewportRef.current.height !== scroller.clientHeight) return;
        captureHistoryViewport();
        const atLiveEdge = isAtLiveScrollEdge(scroller);
        followingLiveEdgeRef.current = atLiveEdge;
        setFollowingLiveEdge(atLiveEdge);
        if (atLiveEdge) setLatestActivityAvailable(false);
    }

    useLayoutEffect(() => {
        if (mode !== "detail" && mode !== "new") return;
        const scroller = timelineScrollRef.current;
        if (!scroller) return;
        const shouldPinInitial = !didPinInitialTimelineRef.current && (mode === "new" || !loadingDetail);
        if (shouldPinInitial || followingLiveEdgeRef.current) {
            scroller.scrollTop = scroller.scrollHeight;
            didPinInitialTimelineRef.current = true;
            followingLiveEdgeRef.current = true;
            setFollowingLiveEdge(true);
            setLatestActivityAvailable(false);
            return;
        }
        setLatestActivityAvailable(true);
    }, [mode, loadingDetail, timelineItems, transientItems, pendingUserMessages, interruptedOperation]);

    useEffect(() => {
        if (!operation?.operationId) return undefined;
        const onKeyDown = (event: KeyboardEvent) => {
            if (event.key === "Escape" && !event.defaultPrevented && !document.querySelector("dialog[open]")) {
                cancelOperation();
            }
        };
        globalThis.addEventListener("keydown", onKeyDown);
        return () => globalThis.removeEventListener("keydown", onKeyDown);
    }, [operation?.operationId]);

    async function answerInteraction(operationId: string, interactionId: string, response: TimelineAnswer) {
        try {
            await ownerFetch(
                `/api/owner/projects/${encodeURIComponent(projectId)}/session-operations/${encodeURIComponent(
                    operationId,
                )}/interactions/${encodeURIComponent(interactionId)}/answer`,
                {
                    method: "POST",
                    body: JSON.stringify({
                        response,
                        requestId: crypto.randomUUID(),
                        runwieldSessionId: runwieldSessionId || undefined,
                        selection:
                            operationRef.current?.operationId === operationId
                                ? operationRef.current.selection
                                : undefined,
                    }),
                },
            );
            setMessage("");
        } catch (error) {
            const message = errorMessage(error);
            setMessage(message);
            throw new Error(message);
        }
    }

    useEffect(() => {
        if (!location.hash.startsWith("#interaction-")) return;
        const interactionId = location.hash.slice("#interaction-".length);
        if (!latestLiveWorkflowInteraction(transientItems.filter((item) => item.interactionId === interactionId))) {
            return;
        }
        const target = document.getElementById(location.hash.slice(1));
        const focusTarget = target?.querySelector?.("textarea, input, button, a") || target;
        if (focusTarget instanceof HTMLElement) focusTarget.focus();
    }, [transientItems]);

    if (mode === "list") {
        return (
            <SessionList
                projectId={projectId}
                data={listData}
                preserveArchived={Boolean(planId)}
                loading={loadingList}
                error={listError}
                onRetry={() => loadList(listPage)}
                onPageChange={setListPage}
                onSessionChanged={() => {
                    void loadList(listPage);
                }}
            />
        );
    }

    if (mode === "new") {
        const newSessionItems: TimelineItem[] = [
            ...(transientItems.some((item) => item.kind === "message" && item.role === "user")
                ? []
                : pendingUserMessages),
            ...transientItems.map((item) =>
                item.kind === "interaction"
                    ? {
                          ...item,
                          onAnswer: (response: TimelineAnswer) =>
                              answerInteraction(item.operationId!, item.interactionId!, response),
                      }
                    : item,
            ),
            ...(interruptedOperation
                ? [{ kind: "interruption" as const, key: "interruption:lost-workspace-operation" }]
                : []),
        ];
        const availableProjects = projects?.filter((project) => isProjectAvailable(project) && project.projectId);
        const currentProject = availableProjects?.find((project) => project.projectId === projectId);
        const canChangeProject = Boolean(
            availableProjects &&
            loadedDraftKey === draftKey &&
            !draft.length &&
            !imageAttachments.length &&
            !attachingImages &&
            !navigationPending &&
            !submitting &&
            !requestUnresolved &&
            !operation?.operationId,
        );
        const canSendNew =
            !submitting &&
            !attachingImages &&
            !navigationPending &&
            !creationAccepted &&
            loadedDraftKey === draftKey &&
            Boolean(currentProject) &&
            Boolean(sessionOptions) &&
            !operation?.operationId;
        const changeProject = (event: ChangeEvent<HTMLSelectElement>) => {
            const nextId = event.currentTarget.value;
            if (
                !canChangeProject ||
                navigationInFlight.current ||
                nextId === projectId ||
                !availableProjects!.some((project) => project.projectId === nextId)
            )
                return;
            navigationInFlight.current = true;
            setNavigationPending(true);
            workspaceNavigate(`/projects/${encodeURIComponent(nextId)}/sessions/new`, "push", (error) => {
                if (!error || !surfaceCurrent.current) return;
                navigationInFlight.current = false;
                setNavigationPending(false);
                setMessage("Project could not open. Try again.");
            });
        };
        const agents = Array.isArray(sessionOptions?.agents) ? sessionOptions.agents : [];
        const models = Array.isArray(sessionOptions?.models) ? sessionOptions.models : [];
        const thinkingLevels = Array.isArray(sessionOptions?.thinkingLevels) ? sessionOptions.thinkingLevels : [];
        return (
            <section className="session-surface session-surface-detail" aria-label="RunWield Session chat">
                {optionsError && (
                    <p className="rw-plan-review-dev-notice session-dev-shell-bar" role="status">
                        Session settings could not load: {optionsError}{" "}
                        <button type="button" onClick={() => void loadSessionOptions()}>
                            Retry
                        </button>
                    </p>
                )}
                <div className="session-detail-layout session-detail-layout--chat-only">
                    <main className="session-stream-panel" aria-label="Session stream">
                        <div
                            className="session-timeline-scroll"
                            ref={timelineScrollRef}
                            onScroll={updateScrollFollowState}
                        >
                            <div className="session-surface-status" aria-live="polite">
                                {message}
                            </div>
                            <SessionTimeline items={newSessionItems} emptyMessage="" />
                            <div ref={timelineEndRef} aria-hidden="true" />
                        </div>
                        {!creationAccepted && (
                            <div className="session-project-choice">
                                <label htmlFor="new-session-project">Project</label>
                                {projectsError ? (
                                    <span role="alert">
                                        Projects could not load: {projectsError}{" "}
                                        <button type="button" onClick={loadProjects}>
                                            Retry
                                        </button>
                                    </span>
                                ) : availableProjects?.length === 0 ? (
                                    <span>
                                        No available Projects. <a href="/projects">View Projects</a>
                                    </span>
                                ) : (
                                    <select
                                        id="new-session-project"
                                        className="rw-toolbar-select"
                                        value={currentProject ? projectId : ""}
                                        title={currentProject?.displayName || "Project unavailable"}
                                        disabled={!canChangeProject || availableProjects?.length === 0}
                                        onChange={changeProject}
                                    >
                                        {!currentProject && (
                                            <option value="">
                                                {projects ? "Project unavailable" : "Loading Projects"}
                                            </option>
                                        )}
                                        {availableProjects?.map((project) => (
                                            <option key={project.projectId} value={project.projectId}>
                                                {project.displayName}
                                                {availableProjects.filter(
                                                    (entry) => entry.displayName === project.displayName,
                                                ).length > 1 && project.rootLabel
                                                    ? ` · ${project.rootLabel}`
                                                    : ""}
                                            </option>
                                        ))}
                                    </select>
                                )}
                            </div>
                        )}
                        <SessionComposer
                            id="new-session-request-text"
                            onResizeStart={captureHistoryViewport}
                            onResize={restoreHistoryViewport}
                            draft={draft}
                            disabled={!canSendNew}
                            canSend={canSendNew && Boolean(draft.trim() || imageAttachments.length)}
                            submitting={submitting || Boolean(operation?.operationId)}
                            onDraftChange={setDraft}
                            onSubmit={createSession}
                            onStop={operation?.operationId ? cancelOperation : undefined}
                            onPaste={handleComposerPaste}
                            onFiles={handleComposerFiles}
                            imageAttachments={imageAttachments}
                            onRemoveImage={removeImageAttachment}
                            agents={agents}
                            models={models}
                            thinkingLevels={thinkingLevels}
                            mascotVisible={Boolean(sessionOptions) && sessionOptions!.mascot !== false}
                            agentValue={selectedAgent}
                            modelValue={selectedModelKey}
                            thinkingValue={selectedThinking}
                            onAgentChange={(agentName) => {
                                const applied = selectNewAgent(agents.find((item) => item.name === agentName));
                                finishCommandPicker("agent", applied);
                                return applied;
                            }}
                            onModelChange={(modelKey) => {
                                selectNewModel(modelKey);
                                finishCommandPicker("model", true);
                            }}
                            onThinkingChange={selectNewThinking}
                            commands={sessionOptions?.commands || []}
                            onCommand={handleComposerCommand}
                            onCommandPickerOpen={openCommandPicker}
                            onCommandPickerCancel={cancelCommandPicker}
                            agentFallback={agents.length ? null : <option value="router">Router</option>}
                            modelFallback={<option value="">Project default</option>}
                            thinkingFallback={<option value="default">Default</option>}
                        />
                    </main>
                </div>
            </section>
        );
    }

    const allItems = mergeSessionTimelineItems(timelineItems, [
        ...(transientItems.some((item) => item.kind === "message" && item.role === "user") ? [] : pendingUserMessages),
        ...transientItems.map((item) =>
            item.kind === "interaction"
                ? {
                      ...item,
                      onAnswer: (response: TimelineAnswer) =>
                          answerInteraction(item.operationId!, item.interactionId!, response),
                  }
                : item,
        ),
        ...(interruptedOperation
            ? [{ kind: "interruption" as const, key: "interruption:lost-workspace-operation" }]
            : []),
    ]);
    const liveWorkflowInteraction = latestLiveWorkflowInteraction(transientItems);
    const activeExecutionWorkflow = asRecord<WorkspaceExecutionWorkflow>(
        timeline?.snapshot?.activeExecutionWorkflow || {},
    );
    const persistedWorkflowContext = asRecord<WorkflowContext>(timeline?.snapshot?.workflowContext || {});
    const workflowContext = Object.keys(activeExecutionWorkflow).length
        ? activeExecutionWorkflow
        : persistedWorkflowContext;
    const activeWorkflowTriageMeta = asRecord<WorkspacePlanMetadata>(activeExecutionWorkflow.triageMeta || {});
    const workflowEpic = activeExecutionWorkflow.planName
        ? typeof activeWorkflowTriageMeta.parentPlan === "string"
            ? activeWorkflowTriageMeta.parentPlan
            : ""
        : typeof persistedWorkflowContext.parentPlan === "string"
          ? persistedWorkflowContext.parentPlan
          : "";
    const activeWorkflowPlan =
        typeof workflowContext.planName === "string"
            ? workflowContext.planName
            : typeof workflowContext.planId === "string"
              ? workflowContext.planId
              : "";
    const workflowSidebar = buildSessionSidebarProjection({
        workflowPlan: activeWorkflowPlan,
        workflowEpic,
        workflowIntent:
            typeof persistedWorkflowContext.routingIntent === "string" ? persistedWorkflowContext.routingIntent : "",
        workflowStatus:
            workflowProgress?.overall?.state === "completed"
                ? PlanStatuses.VERIFIED
                : typeof workflowProgress?.plan?.status === "string"
                  ? workflowProgress.plan.status
                  : "",
        workflowClassification:
            typeof workflowProgress?.plan?.classification === "string" ? workflowProgress.plan.classification : "",
        workflowValidationPhase: workflowProgress?.plan?.validationPhase,
        workflowProgressFacts: Array.isArray(workflowProgress?.progressFacts)
            ? workflowProgress.progressFacts
            : undefined,
        workflowLiveValidationProgress: operation?.status === "running" ? liveValidationProgress : null,
        workflowDegradedMessage:
            typeof workflowProgress?.degraded?.message === "string"
                ? workflowProgress.degraded.message
                : workflowProgressError,
        workflowSessionState:
            (operation?.status === "running" && liveValidationProgress?.outcome === "running") ||
            ["running", "repairing", "delivering"].includes(workflowProgress?.overall?.state || "")
                ? "active"
                : undefined,
        workflowHasWorkingSession: Boolean(workflowProgress?.session?.runwieldSessionId || runwieldSessionId),
        workflowHasLiveQuestion: liveWorkflowInteraction?.kind === "interaction",
        workflowHasPlanReview: liveWorkflowInteraction?.kind === "plan-review",
        workflowHasCodeReview: liveWorkflowInteraction?.kind === "code-review",
        workflowCanResume: Boolean(runwieldSessionId && workflowProgress?.canResume),
        workflowCanRecover: Boolean(runwieldSessionId && workflowProgress?.canRecover),
    }).workflow;
    const planHomeFromSnapshot = timeline ? activePlanHomeUrl(projectId, runwieldSessionId, timeline.snapshot) : "";
    const planHomeUrl = planHomeFromSnapshot;
    const workflowActionUrl =
        liveWorkflowInteraction?.reviewUrl ||
        (liveWorkflowInteraction?.interactionId ? `#interaction-${liveWorkflowInteraction.interactionId}` : "") ||
        planHomeUrl;
    function runWorkflowAction(action: RetryWorkRecordAction): Promise<string>;
    function runWorkflowAction(action: WorkspaceWorkflowAction): Promise<string | undefined>;
    async function runWorkflowAction(action: WorkspaceWorkflowAction) {
        if (!["run", "resume", "recover", "review_plan", "resume_from_hold", "retry_work_record"].includes(action.kind))
            return;
        const currentTimeline = timeline;
        const planId = action.planId || activePlanId(currentTimeline?.snapshot);
        if (!planId) {
            throw new Error("Plan workflow evidence is unavailable. Refresh the Session and try again.");
        }
        const result = await submitWorkflowAction(
            `/api/owner/projects/${encodeURIComponent(projectId)}/sessions/${encodeURIComponent(
                runwieldSessionId,
            )}/plan-workflow`,
            {
                requestId: crypto.randomUUID(),
                planId,
                action: action.kind,
                expectedRevision: workflowProgress?.expectedRevision,
            },
        );
        if (result.canceled) return "Plan remains on hold.";
        if (action.kind === "resume_from_hold") {
            const progressUrl = activePlanProgressApiUrl(projectId, runwieldSessionId, currentTimeline!.snapshot);
            if (progressUrl) setWorkflowProgress(await ownerFetch<WorkflowProgressResponse>(progressUrl));
        }
        if (result.reviewUrl) {
            workspaceNavigate(result.reviewUrl);
            return "Plan review opened.";
        }
        if (result.operationId) {
            setOperationStreamFailed(false);
            setOperation({
                operationId: result.operationId,
                status: result.status || "running",
                observed: 0,
                attempts: 0,
            });
        }
        await loadTimeline();
        return result.result?.message || result.reason || "Workflow started.";
    }
    const agents = Array.isArray(sessionOptions?.agents) ? sessionOptions.agents : [];
    const models = Array.isArray(sessionOptions?.models) ? sessionOptions.models : [];
    const thinkingLevels = Array.isArray(sessionOptions?.thinkingLevels) ? sessionOptions.thinkingLevels : [];
    const activeModel = asRecord<SessionModelState>(timeline?.snapshot?.activeModel || {});
    const activeProvider =
        typeof activeModel.provider === "string" ? activeModel.provider : timeline?.snapshot?.provider || "";
    const activeModelId = typeof activeModel.model === "string" ? activeModel.model : timeline?.snapshot?.model || "";
    const activeModelKey = activeModelId ? `${activeProvider}\u001f${activeModelId}` : "";
    const activeThinking =
        typeof timeline?.snapshot?.thinkingLevel === "string" ? timeline.snapshot.thinkingLevel : "default";
    const hasActivePlan = Boolean(workflowContext.planId || workflowContext.planName || planHomeFromSnapshot);
    const localOperationActive = Boolean(
        operation && !["completed", "canceled", "failed", "unknown"].includes(operation.status),
    );
    const canConfigureSession = !localOperationActive || !operation?.remote;
    const launch = localOperationActive ? pendingConfiguration : savedLaunch;
    const stagedAgent = launch?.agentName || timeline?.snapshot?.activeAgent || "";
    const stagedAgentDefaults = launch?.agentName
        ? agents.find((agent) => agent.name === launch.agentName)?.defaults
        : null;
    const stagedModelKey = launch?.model
        ? `${launch.provider || ""}\u001f${launch.model}`
        : stagedAgentDefaults?.model
          ? `${stagedAgentDefaults.provider}\u001f${stagedAgentDefaults.model}`
          : activeModelKey;
    const displayedThinking =
        launch?.thinkingLevel || liveThinkingLevel || stagedAgentDefaults?.thinkingLevel || activeThinking;
    const canSubmitSession = Boolean(timeline);
    const sessionSidebar = buildSessionSidebarProjection({
        sessionName: timeline?.snapshot?.name,
        ...timeline?.snapshot?.sessionStats,
        queuedMessages: steeringMessages.length,
        contextUsedTokens: timeline?.snapshot?.contextUsage?.tokens,
        contextWindowTokens: timeline?.snapshot?.contextUsage?.contextWindow,
        contextPercent: timeline?.snapshot?.contextUsage?.percent,
        systemContextTokens: timeline?.snapshot?.systemContextTokens,
    }).session;
    const currentAgent = timeline?.snapshot?.activeAgent || "";
    const sessionFields = sessionSidebarFields(sessionSidebar).filter((field) => field.label !== "Session");
    sessionFields.unshift(
        {
            label: "Agent",
            value: currentAgent
                ? agents.find((agent) => agent.name === currentAgent)?.displayName || displayAgentName(currentAgent)
                : "Unknown",
        },
        {
            label: "Model",
            value: activeModelId
                ? activeProvider && !activeModelId.startsWith(`${activeProvider}/`)
                    ? [activeProvider, activeModelId].filter(Boolean).join("/")
                    : activeModelId
                : "Unknown",
        },
        {
            label: "Thinking",
            value: activeThinking,
        },
    );
    return (
        <section className="session-surface session-surface-detail" aria-label="RunWield Session chat">
            {timeline && (
                <WorkspaceHeaderActionsPortal>
                    {returnHref && <RunWieldLink href={returnHref}>Back to Search</RunWieldLink>}
                    <div className="session-context-header" data-expanded={!contextCollapsed}>
                        <RunWieldPanelToggle
                            side="right"
                            collapsed={contextCollapsed}
                            label="Session sidebar"
                            controls="session-context-sidebar"
                            onClick={toggleContext}
                        />
                        {!contextCollapsed && (
                            <div
                                className="rw-underline-tabs session-context-tabs"
                                role="tablist"
                                aria-label="Session context views"
                            >
                                {SESSION_SIDEBAR_TABS.map((tab) => (
                                    <button
                                        key={tab}
                                        type="button"
                                        role="tab"
                                        id={`session-context-tab-${tab}`}
                                        aria-controls="session-context-panel"
                                        aria-selected={sessionSidebarTab === tab}
                                        tabIndex={sessionSidebarTab === tab ? 0 : -1}
                                        onKeyDown={(event) => {
                                            const index = SESSION_SIDEBAR_TABS.indexOf(tab);
                                            const next =
                                                event.key === "ArrowRight"
                                                    ? (index + 1) % SESSION_SIDEBAR_TABS.length
                                                    : event.key === "ArrowLeft"
                                                      ? (index - 1 + SESSION_SIDEBAR_TABS.length) %
                                                        SESSION_SIDEBAR_TABS.length
                                                      : event.key === "Home"
                                                        ? 0
                                                        : event.key === "End"
                                                          ? SESSION_SIDEBAR_TABS.length - 1
                                                          : -1;
                                            if (next < 0) return;
                                            event.preventDefault();
                                            const nextTab = SESSION_SIDEBAR_TABS[next];
                                            setSessionSidebarTab(nextTab);
                                            document.getElementById(`session-context-tab-${nextTab}`)?.focus();
                                        }}
                                        onClick={() => setSessionSidebarTab(tab)}
                                    >
                                        {tab[0].toUpperCase() + tab.slice(1)}
                                        {tab === "artifacts" &&
                                        Array.isArray(timeline.artifacts) &&
                                        timeline.artifacts.length ? (
                                            <span>{timeline.artifacts.length}</span>
                                        ) : null}
                                    </button>
                                ))}
                            </div>
                        )}
                    </div>
                </WorkspaceHeaderActionsPortal>
            )}
            {loadingDetail && !timeline ? (
                <p className="session-list-state" aria-busy="true">
                    <RunWieldThinkingDots label="Loading conversation" />
                </p>
            ) : null}
            {detailError ? (
                <section className="error-panel" role="alert">
                    <h2>Session failed to load</h2>
                    <p>{detailError}</p>
                    <RunWieldButton type="button" onClick={loadTimeline}>
                        Retry
                    </RunWieldButton>
                </section>
            ) : null}
            {timeline ? (
                <div className={`session-detail-layout${contextCollapsed ? " session-detail-layout--chat-only" : ""}`}>
                    <main
                        className="session-stream-panel"
                        aria-label="Session stream"
                        inert={!contextCollapsed && isNarrowScreen}
                    >
                        <div
                            className="session-timeline-scroll"
                            ref={timelineScrollRef}
                            onScroll={updateScrollFollowState}
                        >
                            {loadingDetail ? (
                                <div className="session-inline-loader" aria-live="polite" aria-busy="true">
                                    <RunWieldThinkingDots label="Updating conversation" />
                                </div>
                            ) : null}
                            <div className="session-surface-status" aria-live="polite">
                                {message && <div>{message}</div>}
                            </div>
                            {latestActivityAvailable ? (
                                <div className="session-scroll-offer" role="status">
                                    <span>New activity is available.</span>
                                    <button type="button" onClick={scrollToLiveEdge}>
                                        Latest activity
                                    </button>
                                </div>
                            ) : null}
                            {timeline.previousCursor ? (
                                <RunWieldButton type="button" onClick={loadEarlierMessages} disabled={loadingEarlier}>
                                    {loadingEarlier ? (
                                        <RunWieldThinkingDots label="Loading earlier messages" />
                                    ) : (
                                        "Load earlier messages"
                                    )}
                                </RunWieldButton>
                            ) : null}
                            <SessionTimeline
                                items={allItems}
                                onRetryWorkRecord={(report) =>
                                    runWorkflowAction({ kind: "retry_work_record", planId: report.planId })
                                }
                                sessionPath={`/projects/${encodeURIComponent(projectId)}/sessions/${encodeURIComponent(
                                    runwieldSessionId,
                                )}`}
                            />
                            <div ref={timelineEndRef} aria-hidden="true" />
                        </div>
                        <div className="session-surface-status session-start-advisory-region" aria-live="polite">
                            {advisoryRequestId && (
                                <div className="session-start-advisory" key={advisoryRequestId}>
                                    {INDEPENDENT_START_ADVISORY}
                                </div>
                            )}
                        </div>
                        <div className="session-execution-actions">
                            <RunWieldButton onClick={startAnotherAgent} disabled={submitting}>
                                Start another agent
                            </RunWieldButton>
                            <RunWieldDialog
                                trigger={
                                    <RunWieldButton disabled={submitting}>Connect to running agent</RunWieldButton>
                                }
                                title="Connect to running agent"
                                description="Choose which agent to follow and send messages to. Connecting does not stop any work."
                                open={connectOpen}
                                onOpenChange={(open) => (open ? void discoverRunningAgents() : setConnectOpen(false))}
                                busy={connectPending}
                                footer={
                                    <>
                                        <RunWieldButton onClick={() => setConnectOpen(false)} disabled={connectPending}>
                                            Cancel
                                        </RunWieldButton>
                                        <RunWieldButton
                                            variant="primary"
                                            onClick={connectRunningAgent}
                                            disabled={connectPending || !chosenTarget}
                                        >
                                            Connect
                                        </RunWieldButton>
                                    </>
                                }
                            >
                                {connectPending ? <RunWieldThinkingDots label="Checking running agents" /> : null}
                                {connectError ? (
                                    <p role="alert">
                                        {connectError}{" "}
                                        <RunWieldButton onClick={discoverRunningAgents}>Try again</RunWieldButton>
                                    </p>
                                ) : null}
                                {!connectPending && !connectError && liveTargets.length === 0 ? (
                                    <p>No running agents found for this Session.</p>
                                ) : null}
                                {liveTargets.length ? (
                                    <fieldset>
                                        <legend>Running agents</legend>
                                        {liveTargets.map((target) => (
                                            <div key={target.operationId}>
                                                <label>
                                                    <input
                                                        type="radio"
                                                        name="running-agent"
                                                        checked={chosenTarget === target.operationId}
                                                        disabled={connectPending}
                                                        onChange={() => setChosenTarget(target.operationId)}
                                                    />
                                                    {`Operation ${target.operationId.slice(0, 8)} · Execution ${target.runtimeSessionId.slice(0, 8)}`}
                                                </label>
                                            </div>
                                        ))}
                                    </fieldset>
                                ) : null}
                            </RunWieldDialog>
                        </div>
                        <SessionComposer
                            id="session-request-text"
                            onResizeStart={captureHistoryViewport}
                            onResize={restoreHistoryViewport}
                            draft={draft}
                            disabled={!canSubmitSession || submitting || attachingImages || loadedDraftKey !== draftKey}
                            controlsDisabled={!canConfigureSession}
                            canSend={
                                canSubmitSession &&
                                !attachingImages &&
                                loadedDraftKey === draftKey &&
                                Boolean(draft.trim() || imageAttachments.length)
                            }
                            submitting={submitting}
                            onDraftChange={setDraft}
                            onSubmit={() => sendRequest()}
                            onStop={localOperationActive ? cancelOperation : undefined}
                            sendLabel={localOperationActive ? "Steer" : "Send"}
                            steeringMessages={steeringMessages}
                            onPaste={handleComposerPaste}
                            onFiles={handleComposerFiles}
                            imageAttachments={imageAttachments}
                            onRemoveImage={removeImageAttachment}
                            agents={agents}
                            models={models}
                            thinkingLevels={thinkingLevels}
                            mascotVisible={Boolean(sessionOptions) && sessionOptions!.mascot !== false}
                            agentValue={stagedAgent}
                            mascotAgent={timeline.snapshot?.activeAgentInfo?.agentName || currentAgent}
                            mascotParentAgent={currentAgent}
                            mascotActivity={mascotPose({
                                busy: transientItems.some((item) => item.kind === "busy"),
                                waiting: Boolean(liveWorkflowInteraction),
                                answering:
                                    transientItems.filter((item) => item.kind !== "busy").at(-1)?.kind === "message" &&
                                    transientItems.filter((item) => item.kind !== "busy").at(-1)?.role === "assistant",
                            })}
                            modelValue={stagedModelKey}
                            thinkingValue={displayedThinking}
                            onAgentChange={async (agentName) => {
                                const applied = await configureSession({ agentName });
                                finishCommandPicker("agent", applied);
                                return applied;
                            }}
                            onModelChange={async (value) => {
                                const [provider, model] = value ? value.split("\u001f") : ["", ""];
                                const applied = model ? await configureSession({ provider, model }) : false;
                                finishCommandPicker("model", applied);
                                return applied;
                            }}
                            onThinkingChange={(thinkingLevel) => configureSession({ thinkingLevel })}
                            commands={sessionOptions?.commands || []}
                            onCommand={handleComposerCommand}
                            onCommandPickerOpen={openCommandPicker}
                            onCommandPickerCancel={cancelCommandPicker}
                            agentFallback={
                                agents.some((agent) => agent.name === timeline.snapshot?.activeAgent) ? null : (
                                    <option value={timeline.snapshot?.activeAgent || ""}>
                                        {timeline.snapshot?.activeAgent || "Agent"}
                                    </option>
                                )
                            }
                            modelFallback={
                                activeModelKey &&
                                !models.some((model) => `${model.provider}\u001f${model.id}` === activeModelKey) ? (
                                    <option value={activeModelKey}>
                                        {activeProvider}/{activeModelId}
                                    </option>
                                ) : null
                            }
                            thinkingFallback={
                                thinkingLevels.includes(displayedThinking) ? null : (
                                    <option value={displayedThinking}>{displayedThinking}</option>
                                )
                            }
                        />
                    </main>
                    <aside
                        id="session-context-sidebar"
                        hidden={contextCollapsed}
                        className="session-workflow-sidebar session-context-sidebar"
                        aria-label="Session context"
                    >
                        <div className="session-context-content">
                            {sessionSidebarTab === "workflow" ? (
                                <div
                                    id="session-context-panel"
                                    className="session-context-panel"
                                    role="tabpanel"
                                    aria-labelledby="session-context-tab-workflow"
                                >
                                    {hasActivePlan ? (
                                        <WorkflowSidebar
                                            presentation={workflowSidebar}
                                            payload={{
                                                planHref: planHomeUrl,
                                                sessionHref: runwieldSessionId
                                                    ? `/projects/${encodeURIComponent(
                                                          projectId,
                                                      )}/sessions/${encodeURIComponent(runwieldSessionId)}`
                                                    : "",
                                                reviewHref: liveWorkflowInteraction?.reviewUrl || "",
                                                interactionHref: workflowActionUrl,
                                            }}
                                            title="Workflow"
                                            embedded
                                            onAction={runWorkflowAction}
                                            onAnswerAgent={() => {
                                                setContextCollapsed(true);
                                                globalThis.requestAnimationFrame(() => {
                                                    const target = document.getElementById(
                                                        `interaction-${liveWorkflowInteraction?.interactionId}`,
                                                    );
                                                    target?.scrollIntoView({ block: "nearest" });
                                                    (
                                                        target?.querySelector<HTMLElement>(
                                                            "textarea, input, button, a",
                                                        ) || target
                                                    )?.focus();
                                                });
                                            }}
                                            onOpenSession={() => {
                                                setContextCollapsed(true);
                                                scrollToLiveEdge();
                                            }}
                                        />
                                    ) : (
                                        <p className="session-context-empty">
                                            This Session does not have an active Plan workflow.
                                        </p>
                                    )}
                                </div>
                            ) : sessionSidebarTab === "session" ? (
                                <div
                                    id="session-context-panel"
                                    className="session-context-panel"
                                    role="tabpanel"
                                    aria-labelledby="session-context-tab-session"
                                >
                                    <dl>
                                        {sessionFields.map((field) => (
                                            <div key={field.label}>
                                                <dt>{field.label}</dt>
                                                <dd>{field.value}</dd>
                                            </div>
                                        ))}
                                    </dl>
                                </div>
                            ) : (
                                <div
                                    id="session-context-panel"
                                    className="session-context-panel"
                                    role="tabpanel"
                                    aria-labelledby="session-context-tab-artifacts"
                                >
                                    {Array.isArray(timeline.artifacts) && timeline.artifacts.length ? (
                                        <ul className="session-artifact-list">
                                            {timeline.artifacts.map((artifact) => (
                                                <li key={artifact.artifactId}>
                                                    <a
                                                        href={`/projects/${encodeURIComponent(
                                                            projectId,
                                                        )}/sessions/${encodeURIComponent(
                                                            runwieldSessionId,
                                                        )}/artifacts/${encodeURIComponent(artifact.artifactId)}`}
                                                    >
                                                        <span>{artifact.title}</span>
                                                        <small>{sessionArtifactKindLabel(artifact.kind)}</small>
                                                    </a>
                                                </li>
                                            ))}
                                        </ul>
                                    ) : (
                                        <p className="session-context-empty">
                                            Meaningful Markdown outputs will appear here when an agent declares them.
                                        </p>
                                    )}
                                </div>
                            )}
                        </div>
                    </aside>
                </div>
            ) : null}
        </section>
    );
}

export default SessionSurface;
