// @ts-nocheck: Component props and event-handler types are implicit.
import { PlanStatuses } from "@runwield/plan-lifecycle/status";
import { CodeFilePopout } from "@plannotator/ui/components/CodeFilePopout.tsx";
import type { ReactNode } from "react";
import type { DesktopWorkflowClient, DesktopWorkflowResults } from "../client/workflow-client.ts";
import { PlanLifecycleControls, type PlanLifecycleChoice } from "./PlanLifecycleControls.tsx";
import { usePlanWorkflow } from "./usePlanWorkflow.ts";
import type { WorkspacePlanDocument } from "@runwield/owner-coordination/plan-presentation-contract";
import type { PlanBodyEditorPlan } from "../islands/PlanBodyEditor.tsx";
import { PlanBodyEditor } from "../islands/PlanBodyEditor.tsx";
import { submitWorkflowAction } from "../browser/workflow-action.ts";

import { useEffect, useMemo, useState } from "react";
import { ArtifactReadSurface } from "@runwield/browser-review/react/ArtifactReadSurface";
import { WorkflowSidebar } from "./WorkflowSidebar.tsx";
import { buildWorkflowPresentation } from "@runwield/workflow-presentation";

function ownerCookie(name) {
    return (
        document.cookie
            .split("; ")
            .find((value) => value.startsWith(`${name}=`))
            ?.split("=")
            .slice(1)
            .join("=") || ""
    );
}

async function ownerFetch(url, options = {}) {
    const headers = new Headers(options.headers || {});
    if (!headers.has("content-type")) headers.set("content-type", "application/json");
    headers.set("x-runwield-csrf", decodeURIComponent(ownerCookie("rw_owner_csrf")));
    const response = await fetch(url, { ...options, headers });
    const payload = await response.json().catch(() => ({}));
    if (!response.ok || payload.error) throw new Error(payload.error || `Request failed with ${response.status}`);
    return payload;
}

function progressFacts(progress) {
    return Array.isArray(progress?.progressFacts) ? progress.progressFacts : [];
}

function valueFromProgress(payload, progress, field) {
    return progress && Object.hasOwn(progress, field) ? progress[field] : payload[field];
}

function buildPresentation(payload, progress, desktop) {
    const decision = progress?.liveDecision?.kind;
    const presentation = buildWorkflowPresentation({
        planName: payload.title || payload.planName || payload.planId,
        epicName: payload.epicName || payload.parentPlan,
        intent: payload.classification,
        classification: payload.classification,
        projectPlanType: payload.type || payload.attrs?.type,
        status:
            progress?.overall?.state === "completed" ? PlanStatuses.VERIFIED : progress?.plan?.status || payload.status,
        validationPhase: progress?.plan?.validationPhase || payload.attrs?.validationPhase,
        progressFacts: progressFacts(progress || payload.workflow),
        degradedMessage:
            typeof progress?.degraded?.message === "string"
                ? progress.degraded.message
                : typeof payload.workflow?.degradedMessage === "string"
                  ? payload.workflow.degradedMessage
                  : "",
        hasWorkingSession: Boolean(
            desktop ? progress?.navigationSessionId : valueFromProgress(payload, progress, "sessionHref"),
        ),
        sessionState: progress?.sessionState,
        hasLiveQuestion: desktop
            ? decision === "question"
            : Boolean(valueFromProgress(payload, progress, "interactionHref")),
        hasPlanReview: desktop
            ? decision === "plan_review"
            : valueFromProgress(payload, progress, "reviewKind") === "plan",
        hasCodeReview: desktop
            ? decision === "code_review"
            : valueFromProgress(payload, progress, "reviewKind") === "code",
        canRun: valueFromProgress(payload, progress, "canRun") === true,
        canResume: valueFromProgress(payload, progress, "canResume") === true,
        canRecover: Boolean(valueFromProgress(payload, progress, "canRecover")),
    });
    return desktop ? { ...presentation, action: progress?.nextAction ?? null } : presentation;
}

interface PlanHomePayload {
    planId: string;
    packageDocument?: WorkspacePlanDocument;
    planName?: string;
    title?: string;
    status?: string;
    classification?: string;
    parentPlan?: string;
    returnLabel?: string;
    children?: { id: string; title: string; href?: string }[];
}

interface PlanHomeDesktopHost {
    workspaceKey: string;
    refreshDocument(): void;
    saveBody: PlanBodyEditorPlan["saveBody"];
    onReturn(): void;
    onSaved: PlanBodyEditorPlan["onSaved"];
    actions: ReactNode;
    projectId: string;
    workflow?: DesktopWorkflowClient;
    workflowVisible: boolean;
    workflowRefreshKey: string;
    onWorkflowResult(result: DesktopWorkflowResults["act"]): void;
    reviewFallback?: ReactNode;
}

export function PlanHomeSurface({
    payload,
    presentation = "standalone",
    desktop,
}: {
    payload: PlanHomePayload;
    presentation?: string;
    desktop?: PlanHomeDesktopHost;
}) {
    const [browserDocument, setDocument] = useState(payload.packageDocument || null);
    const document = desktop ? payload.packageDocument : browserDocument;
    const [fragment, setFragment] = useState("");
    const [linkedFile, setLinkedFile] = useState(null);
    const [documentError, setDocumentError] = useState("");
    const [documentLoading, setDocumentLoading] = useState(false);
    async function selectDocument(name) {
        if (desktop) {
            desktop.refreshDocument();
            return;
        }
        setDocumentLoading(true);
        setDocumentError("");
        try {
            setDocument(await ownerFetch(`${payload.documentUrl}/${encodeURIComponent(name)}`));
        } catch (error) {
            setDocumentError(error.message);
        } finally {
            setDocumentLoading(false);
        }
    }
    useEffect(() => {
        if (desktop) return;
        const url = new URL(globalThis.location.href);
        const resource = url.searchParams.get("document");
        if (payload.documentUrl && resource) void selectDocument(resource);
        setFragment(url.hash.slice(1));
    }, [payload.documentUrl]);
    async function openDocumentLink(target) {
        setDocumentError("");
        setDocumentLoading(true);
        try {
            const base = `docs/plans/${document.planName}.md`.replace(/\/[^/]+$/, "");
            const params = new URLSearchParams({ planId: document.planId, path: target, base });
            const projectUrl = payload.documentUrl.slice(0, payload.documentUrl.lastIndexOf("/plans/"));
            const result = await ownerFetch(`${projectUrl}/files/content?${params}`);
            const hash = target.includes("#") ? target.slice(target.indexOf("#") + 1) : "";
            if (result.planDocument) {
                if (result.planDocument.planId !== document.planId) {
                    const home = projectUrl.replace(/^\/api\/owner/, "");
                    globalThis.location.assign(
                        `${home}/plans/${encodeURIComponent(result.planDocument.planId)}?document=${encodeURIComponent(result.planDocument.resource)}${hash ? `#${hash}` : ""}`,
                    );
                } else {
                    setDocument(result.planDocument);
                    setFragment(hash);
                }
            } else {
                setLinkedFile(result);
            }
        } catch (error) {
            setDocumentError(error.message);
        } finally {
            setDocumentLoading(false);
        }
    }
    const [browserProgress, setProgress] = useState(null);
    const desktopWorkflow = usePlanWorkflow({
        client: desktop?.workflow,
        projectId: desktop?.projectId,
        planId: payload.planId,
        visible: Boolean(desktop?.workflowVisible),
        refreshKey: desktop?.workflowRefreshKey,
    });
    const [lifecycleChoice, chooseLifecycle] = useState<PlanLifecycleChoice | null>(null);
    const progress = desktop ? desktopWorkflow.progress : browserProgress;
    useEffect(() => {
        if (desktop || !payload.progressApiUrl) return;
        let cancelled = false;
        let inFlight = false;
        async function refresh() {
            if (inFlight) return;
            inFlight = true;
            try {
                const next = await ownerFetch(payload.progressApiUrl, { method: "GET" });
                if (!cancelled) setProgress(next);
            } catch (error) {
                if (!cancelled) {
                    setProgress((current) => ({
                        ...current,
                        degraded: { message: error.message || String(error) },
                        refreshFailed: true,
                    }));
                }
            } finally {
                inFlight = false;
            }
        }
        refresh();
        const timer = setInterval(refresh, 5000);
        return () => {
            cancelled = true;
            clearInterval(timer);
        };
    }, [payload.progressApiUrl]);

    const displayedRevision = payload.packageDocument?.revision;
    const draftRevisionBlocker =
        !displayedRevision || !progress?.expectedRevision
            ? "The displayed Plan revision could not be confirmed. Reload this page and try again."
            : displayedRevision !== progress.expectedRevision
              ? "The saved draft changed. Reload this page before starting a draft action."
              : "";

    async function runDesktopAction(action) {
        if (!desktopWorkflow.enabled || !progress) return;
        const live = progress.liveDecision;
        if (live) {
            if (live.kind === "plan_review")
                desktop.onWorkflowResult({
                    kind: "review",
                    planId: payload.planId,
                    sessionId: live.sessionId,
                    operationId: live.operationId,
                    interactionId: live.interactionId,
                });
            else
                desktop.onWorkflowResult({
                    kind: "session",
                    sessionId: live.sessionId,
                    operationId: live.operationId,
                    decision: live,
                });
            return;
        }
        if (action.kind === "open_session") {
            if (progress.navigationSessionId)
                desktop.onWorkflowResult({ kind: "session", sessionId: progress.navigationSessionId });
            return;
        }
        if (draftRevisionBlocker) throw new Error(draftRevisionBlocker);
        if (action.kind === "resume_from_hold") {
            chooseLifecycle("resume_from_hold");
            return;
        }
        const draft = action.kind === "resume_planning" || action.kind === "review_draft";
        const result = await desktopWorkflow.act({
            action: action.kind,
            expectedRevision: displayedRevision,
            sessionId: draft ? progress.draftSessionId : progress.workingSessionId,
        });
        desktop.onWorkflowResult(result);
    }

    async function runAction(action) {
        if (desktop) return runDesktopAction(action);
        const draft = action.kind === "resume_planning" || action.kind === "review_draft";
        if (draft && draftRevisionBlocker) throw new Error(draftRevisionBlocker);
        const actionPayload = {
            requestId: crypto.randomUUID(),
            expectedRevision: draft ? displayedRevision : (progress?.expectedRevision ?? payload.expectedRevision),
            planId: payload.planId,
            action: action.kind,
        };
        const workflowUrl = draft ? payload.draftWorkflowUrl : valueFromProgress(payload, progress, "planWorkflowUrl");
        if (!workflowUrl) throw new Error("This action is unavailable. Refresh the Plan and try again.");
        if (draft && progress?.draftSessionId) actionPayload.runwieldSessionId = progress.draftSessionId;
        const result = await submitWorkflowAction(workflowUrl, actionPayload);
        if (result.canceled) return "Plan remains on hold.";
        if (action.kind === "resume_from_hold") {
            setProgress(await ownerFetch(payload.progressApiUrl, { method: "GET" }));
            return result.result?.message || "Plan resumed from hold.";
        }
        const destination =
            result.reviewUrl || result.sessionUrl || (!draft && action.kind !== "review_plan" && progress?.sessionHref);
        if (!destination) throw new Error("No working Session or review was returned. Refresh the Plan and try again.");
        location.assign(destination);
    }

    const artifactPayload = useMemo(
        () => ({
            markdown: document?.body || payload.markdown || payload.body || "",
            mode: payload.mode || "dev",
            artifactKind: "plan",
            title: payload.title || payload.planName || "Plan",
            artifactPath: payload.artifactPath,
            returnHref: payload.returnHref || "/",
            returnLabel: payload.returnLabel || "Back",
            imageBaseDir: payload.imageBaseDir,
            notices: [
                ...new Set(
                    [
                        ...(payload.notices || []),
                        ...(payload.readAvailability?.kind === "pending" ? [payload.readAvailability.message] : []),
                        progress?.degraded?.message || payload.workflow?.degradedMessage,
                    ].filter(Boolean),
                ),
            ],
        }),
        [payload, progress, document],
    );
    const workflow = useMemo(
        () => buildPresentation(payload, progress, Boolean(desktop)),
        [payload, progress, Boolean(desktop)],
    );
    const status = progress?.plan?.status || payload.status;
    const draft =
        status === PlanStatuses.DRAFT &&
        progress?.draftActions &&
        !draftRevisionBlocker &&
        !progress.degraded &&
        !progress.sessionState &&
        !["answer_agent", "review_plan", "review_code"].includes(workflow.action?.kind);
    const workflowUnavailable = desktop && (!desktop.workflow || desktopWorkflow.state === "unsupported");
    const guidance = workflowUnavailable
        ? "Workflow actions need a newer runtime"
        : desktop && desktopWorkflow.state === "failed"
          ? "Plan progress could not be refreshed. Refresh the Plan and try again."
          : desktop && desktopWorkflow.state === "loading"
            ? "Loading Plan progress…"
            : progress?.refreshFailed
              ? "Plan progress could not be refreshed. Reload this page and try again."
              : progress?.plan &&
                  (payload.status === PlanStatuses.DRAFT || status === PlanStatuses.DRAFT) &&
                  draftRevisionBlocker
                ? draftRevisionBlocker
                : progress?.draftBlocker ||
                  (!draft &&
                      workflow.action?.kind === "open_plan" &&
                      progress?.overall?.state !== "completed" &&
                      ![
                          PlanStatuses.VERIFIED,
                          PlanStatuses.USER_VERIFIED,
                          PlanStatuses.CLOSED_WITHOUT_VERIFICATION,
                      ].includes(status) &&
                      !workflow.blocker &&
                      progress?.plan &&
                      "No working Session is available for this Plan. Refresh to check for changes.");

    return (
        <ArtifactReadSurface
            payload={artifactPayload}
            embedded={presentation === "workspace"}
            showLogo={false}
            contentsInitiallyOpen={false}
            documentContent={
                document && (
                    <section
                        className="rw-plan-documents"
                        aria-label="Plan documents"
                        onClick={(event) => {
                            if (event.defaultPrevented || desktop) return;
                            const target = event.target.closest?.("a")?.getAttribute("href");
                            if (!target || /^(?:#|\/\/|[a-z][a-z0-9+.-]*:)/i.test(target)) return;
                            event.preventDefault();
                            void openDocumentLink(target);
                        }}
                    >
                        <div className="rw-plan-document-controls">
                            {(!desktop || document.documents.length > 1) && (
                                <>
                                    <label htmlFor="plan-document">Document</label>{" "}
                                    <select
                                        id="plan-document"
                                        value={document.resource}
                                        disabled={documentLoading}
                                        onChange={(event) => selectDocument(event.target.value)}
                                    >
                                        {document.documents.map((entry) => (
                                            <option key={entry.name} value={entry.name}>
                                                {entry.role}
                                            </option>
                                        ))}
                                    </select>{" "}
                                </>
                            )}
                            <button
                                type="button"
                                className="rw-button"
                                disabled={documentLoading}
                                onClick={() => selectDocument(document.resource)}
                            >
                                Refresh
                            </button>
                        </div>
                        {desktop?.actions}
                        {workflowUnavailable && desktop.reviewFallback}
                        {documentLoading && <p role="status">Loading document…</p>}
                        {documentError && <p role="alert">{documentError}</p>}
                        {linkedFile && (
                            <CodeFilePopout
                                open
                                onClose={() => setLinkedFile(null)}
                                filepath={linkedFile.filepath}
                                contents={linkedFile.contents}
                            />
                        )}
                        <PlanBodyEditor
                            key={`${document.resource}:${document.revision}`}
                            plan={{
                                planId: `${payload.planId}:${document.resource}`,
                                workspaceKey: desktop?.workspaceKey || payload.documentUrl,
                                body: document.body,
                                bodyHash: document.bodyHash || document.revision,
                                revision: document.revision,
                                capabilities: { bodyEditing: document.writable },
                                documentUrl: desktop
                                    ? undefined
                                    : `${payload.documentUrl}/${encodeURIComponent(document.resource)}`,
                                saveBody: desktop?.saveBody,
                                onSaved: (next) => {
                                    if (desktop) desktop.onSaved?.(next);
                                    else setDocument((prior) => ({ ...prior, ...next }));
                                },
                                resolveImage: desktop
                                    ? () => ({ kind: "unavailable", title: "Image unavailable in Plan Home" })
                                    : undefined,
                                resolveLocalLink: desktop
                                    ? () => ({ kind: "unavailable", title: "File preview unavailable in Plan Home" })
                                    : (target) => ({
                                          kind: "open",
                                          open: () => void openDocumentLink(target),
                                      }),
                                fragment,
                            }}
                        />
                    </section>
                )
            }
            onReturn={desktop?.onReturn}
            scrollKey={
                desktop
                    ? `${desktop.workspaceKey}:${payload.planId}:${document?.resource}:${document?.revision}`
                    : undefined
            }
            workflowSidebar={
                <WorkflowSidebar
                    presentation={
                        desktop && !progress ? { ...workflow, stages: [], action: null, blocker: "" } : workflow
                    }
                    embedded
                    payload={desktop ? {} : { ...payload, ...(progress || {}) }}
                    semanticActions={Boolean(desktop)}
                    loading={desktop && !workflowUnavailable ? desktopWorkflow.state === "loading" : undefined}
                    actionsDisabled={desktop && (!desktopWorkflow.enabled || desktopWorkflow.pending)}
                    onAnswerAgent={
                        desktop && desktopWorkflow.enabled && progress?.liveDecision?.kind === "question"
                            ? () => void runDesktopAction({ kind: "answer_agent" })
                            : undefined
                    }
                    afterAction={
                        desktop && (
                            <>
                                {progress && desktopWorkflow.state !== "unsupported" && (
                                    <PlanLifecycleControls
                                        progress={progress}
                                        expectedRevision={displayedRevision}
                                        busy={desktopWorkflow.pending}
                                        enabled={desktopWorkflow.enabled && !draftRevisionBlocker}
                                        choice={lifecycleChoice}
                                        choose={chooseLifecycle}
                                        submit={async (input) => {
                                            const result = await desktopWorkflow.act(input);
                                            desktop.onWorkflowResult(result);
                                            return result;
                                        }}
                                    />
                                )}
                                {desktopWorkflow.uncertain && (
                                    <p className="session-surface-status" role="alert">
                                        The action outcome is unknown. Refresh the Plan before trying again.
                                    </p>
                                )}
                            </>
                        )
                    }
                    planHome={{
                        status:
                            status === payload.status && payload.statusLabel
                                ? payload.statusLabel
                                : status && status[0].toUpperCase() + status.slice(1).replaceAll("_", " "),
                        guidance,
                        draft:
                            draft && (!desktop || (desktopWorkflow.enabled && !workflowUnavailable))
                                ? {
                                      agent: (payload.type || payload.attrs?.type) === "epic" ? "Architect" : "Planner",
                                      children: payload.children || [],
                                      run: runAction,
                                  }
                                : undefined,
                    }}
                    onAction={!desktop || (desktopWorkflow.enabled && !workflowUnavailable) ? runAction : null}
                />
            }
        />
    );
}
