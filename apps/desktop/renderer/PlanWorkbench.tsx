import type { CodeReviewAddress } from "../../workspace/client/code-review-client.ts";
import type { DesktopWorkflowClient, DesktopWorkflowResults } from "../../workspace/client/workflow-client.ts";
import "./plan-workbench.css";
import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { RunWieldButton, RunWieldTabs } from "@runwield/design-system/components/react/RunWieldPrimitives";
import type { WorkspacePlanBoardView } from "@runwield/acp/workspace-contract";
import { PlanBoardSurface, buildPlanBoardSearchIndex } from "../../workspace/components/BoardSurface.tsx";
import { matchingPlanIds } from "../../workspace/islands/PlanBoardSearch.tsx";
import { PlanHomeSurface } from "../../workspace/react/PlanHomeSurface.tsx";
import type { DesktopProjectClient } from "../../workspace/client/project-client.ts";
import type {
    DesktopPlanClient,
    PlanBoardResult,
    PlanDetailResult,
    PlanReviewAddress,
} from "../../workspace/client/plan-client.ts";
import type { PlanBodySaveInput } from "../../workspace/islands/PlanBodyEditor.tsx";

const boardViews: { value: WorkspacePlanBoardView; label: string }[] = [
    { value: "active", label: "Plan Board" },
    { value: "closed", label: "Closed" },
    { value: "onHold", label: "On Hold" },
];

interface PlanWorkbenchProps {
    projectId: string;
    projectLabel: string;
    onTitleChange(title: string): void;
    headerTarget: HTMLDivElement | null;
    plans: DesktopPlanClient;
    workflow?: DesktopWorkflowClient;
    workflowVisible: boolean;
    projects: DesktopProjectClient;
    ready: boolean;
    connectionId: string;
    reviewEpoch: number;
    openSession(sessionId: string): void;
    openCodeReview?(address: CodeReviewAddress): void;
    openReview(address: PlanReviewAddress): void;
}

interface LoadedPlanDetail {
    result: PlanDetailResult;
    version: string;
}

function errorText(error: Error | string) {
    return error instanceof Error ? error.message : String(error);
}

export function PlanWorkbench({
    projectId,
    projectLabel,
    onTitleChange,
    headerTarget,
    plans,
    workflow,
    workflowVisible,
    projects,
    ready,
    connectionId,
    reviewEpoch,
    openSession,
    openReview,
    openCodeReview,
}: PlanWorkbenchProps) {
    const [selected, setSelected] = useState("");
    const [view, setView] = useState<WorkspacePlanBoardView>("active");
    const [query, setQuery] = useState("");
    const [board, setBoard] = useState<PlanBoardResult | null>(null);
    const [loadedDetail, setLoadedDetail] = useState<LoadedPlanDetail | null>(null);
    const [error, setError] = useState("");
    const [busy, setBusy] = useState(false);
    const [childrenOpen, setChildrenOpen] = useState(false);
    const [reload, setReload] = useState(0);
    const version = `${connectionId}:${reviewEpoch}:${reload}`;

    const title = selected && loadedDetail?.result.plan.planId === selected ? loadedDetail.result.plan.title : "";
    useEffect(() => onTitleChange(title), [onTitleChange, title]);

    useEffect(() => {
        if (!ready) return;
        let current = true;
        setBusy(true);
        void (async () => {
            try {
                await projects.readProject?.({ projectId });
                if (selected) {
                    const next = await plans.detail({ projectId, planId: selected });
                    if (current) setLoadedDetail({ result: next, version });
                } else {
                    const next = await plans.board(projectId, view);
                    if (current) setBoard(next);
                }
            } catch (error) {
                if (!current) return;
                setError(errorText(error instanceof Error ? error : String(error)));
                if (selected) setSelected("");
            } finally {
                if (current) setBusy(false);
            }
        })();
        return () => {
            current = false;
        };
    }, [projectId, selected, ready, view, version]);

    function choosePlan(planId: string) {
        setError("");
        setChildrenOpen(false);
        setLoadedDetail(null);
        setSelected(planId);
    }

    if (selected && loadedDetail?.result.plan.planId === selected) {
        const { result: detail } = loadedDetail;
        const refreshing = !ready || loadedDetail.version !== version;
        const plan = detail.plan;
        const target = { projectId, planId: selected };
        const { children = [], ...planHome } = plan;
        const displayedRevision = plan.packageDocument?.revision;
        const canReview =
            displayedRevision && plan.status === "draft" && !detail.review && plan.capabilities.bodyEditing;
        const startReview = async () => {
            if (refreshing) return;
            if (detail.review) {
                openReview({ projectId, ...detail.review });
                return;
            }
            if (!displayedRevision) return;
            setBusy(true);
            setError("");
            try {
                const opened = await plans.openDraftReview({
                    ...target,
                    requestId: crypto.randomUUID(),
                    expectedRevision: displayedRevision,
                });
                if (opened.kind === "review")
                    openReview({
                        projectId,
                        planId: opened.planId,
                        sessionId: opened.sessionId,
                        operationId: opened.operationId,
                        interactionId: opened.interactionId,
                    });
                else openSession(opened.sessionId);
            } catch (error) {
                setError(errorText(error instanceof Error ? error : String(error)));
            } finally {
                setBusy(false);
            }
        };
        const saveBody = async (input: PlanBodySaveInput) => {
            const requestId = crypto.randomUUID();
            let result;
            try {
                result = await plans.saveBody({ ...target, ...input, requestId });
            } catch (error) {
                const recorded = await plans.resolveSave({ ...target, requestId });
                if (recorded.kind === "missing") throw error;
                result = recorded;
            }
            if (result.kind === "unknown")
                throw new Error("The save outcome is unknown. Refresh the saved Plan before trying again.");
            if (result.kind === "refused") {
                const errors = {
                    stale_revision: "The saved Plan changed. Refresh before saving.",
                    writer_conflict: "Another Session is working on this Plan.",
                    plan_not_found: "The saved Plan was not found.",
                    plan_unavailable: "The saved Plan cannot be edited in its current status.",
                };
                throw new Error(errors[result.code]);
            }
            return { body: input.body, revision: result.revision, bodyHash: result.bodyHash };
        };
        const onWorkflowResult = (result: DesktopWorkflowResults["act"]) => {
            if (result.kind === "session") {
                if (result.decision?.kind === "code_review" && openCodeReview)
                    openCodeReview({
                        projectId,
                        sessionId: result.sessionId,
                        operationId: result.decision.operationId,
                        interactionId: result.decision.interactionId,
                    });
                else openSession(result.sessionId);
            }
            if (result.kind === "review") {
                const { planId, sessionId, operationId, interactionId } = result;
                openReview({ projectId, planId, sessionId, operationId, interactionId });
            }
            if (result.kind === "progress") {
                const { status } = result.progress.plan;
                setView(
                    status === "on_hold"
                        ? "onHold"
                        : ["verified", "user_verified", "closed_without_verification"].includes(status)
                          ? "closed"
                          : "active",
                );
                setReload((old) => old + 1);
            }
        };
        return (
            <div className="desktop-plan-home">
                {error && <p role="alert">{error}</p>}
                <PlanHomeSurface
                    key={selected}
                    presentation="workspace"
                    payload={{ ...planHome, returnLabel: "Back to Plans" }}
                    desktop={{
                        workspaceKey: projectId,
                        projectId,
                        workflow,
                        workflowVisible: ready && workflowVisible && !refreshing,
                        workflowRefreshKey: version,
                        onWorkflowResult,
                        reviewFallback: (canReview || detail.review) && (
                            <RunWieldButton disabled={refreshing || busy} onClick={() => void startReview()}>
                                {detail.review ? "Open Plan Review" : "Review Plan"}
                            </RunWieldButton>
                        ),
                        onReturn: () => choosePlan(""),
                        saveBody,
                        refreshDocument: () => setReload((old) => old + 1),
                        onSaved: (saved) => {
                            const document = plan.packageDocument;
                            if (document)
                                setLoadedDetail((current) =>
                                    current === loadedDetail
                                        ? {
                                              ...current,
                                              result: {
                                                  ...detail,
                                                  plan: {
                                                      ...plan,
                                                      revision: saved.revision,
                                                      packageDocument: { ...document, ...saved },
                                                  },
                                              },
                                          }
                                        : current,
                                );
                            setReload((old) => old + 1);
                        },
                        actions: (
                            <div className="desktop-plan-actions">
                                {plan.parentPlanId && (
                                    <RunWieldButton onClick={() => choosePlan(plan.parentPlanId)}>
                                        {plan.parentPlan || "Open parent Plan"}
                                    </RunWieldButton>
                                )}
                                {!!children.length && (
                                    <>
                                        <RunWieldButton
                                            aria-expanded={childrenOpen}
                                            onClick={() => setChildrenOpen((old) => !old)}
                                        >
                                            Open a child Plan
                                        </RunWieldButton>
                                        {childrenOpen && (
                                            <div
                                                className="desktop-plan-children"
                                                onKeyDown={(event) => {
                                                    if (event.key === "Escape") setChildrenOpen(false);
                                                }}
                                            >
                                                <ul aria-label="Child Plans">
                                                    {children.map((child) => (
                                                        <li key={child.planId}>
                                                            <RunWieldButton onClick={() => choosePlan(child.planId)}>
                                                                {child.title}
                                                            </RunWieldButton>
                                                        </li>
                                                    ))}
                                                </ul>
                                                <RunWieldButton onClick={() => setChildrenOpen(false)}>
                                                    Cancel
                                                </RunWieldButton>
                                            </div>
                                        )}
                                    </>
                                )}
                                {detail.sessions.map((session) => (
                                    <RunWieldButton
                                        key={session.runwieldSessionId}
                                        onClick={() => openSession(session.runwieldSessionId)}
                                    >
                                        Open Session · {session.displayName}
                                    </RunWieldButton>
                                ))}
                            </div>
                        ),
                    }}
                />
            </div>
        );
    }
    const screen = board?.view === view ? board.board : null;
    const matches = screen && query.trim() ? matchingPlanIds(buildPlanBoardSearchIndex(screen), query) : null;
    const filtered =
        screen && matches
            ? {
                  ...screen,
                  columns: screen.columns.map((column) => {
                      const cards = column.cards.filter(({ planId }) => matches.has(planId));
                      return { ...column, cards, count: cards.length };
                  }),
                  orphanChildren: screen.orphanChildren.filter(({ planId }) => matches.has(planId)),
              }
            : screen;
    return (
        <section className="desktop-plan-board" aria-label={`${projectLabel} Plan Board`}>
            {headerTarget &&
                createPortal(
                    <div className="desktop-plan-board-toolbar">
                        <input
                            type="search"
                            aria-label="Search Plans"
                            placeholder="Filter by title, name, or summary"
                            value={query}
                            onChange={(event) => setQuery(event.target.value)}
                        />
                        <RunWieldButton disabled={busy || !ready} onClick={() => setReload((old) => old + 1)}>
                            Refresh
                        </RunWieldButton>
                    </div>,
                    headerTarget,
                )}
            {error && <p role="alert">{error}</p>}
            {busy && <p role="status">Loading saved Plans…</p>}
            <RunWieldTabs
                label="Plan Board views"
                listTarget={headerTarget}
                listClassName="plan-board-tabs"
                variant="underline"
                defaultValue="active"
                value={view}
                onValueChange={(next) => setView(boardViews.find(({ value }) => value === next)?.value || "active")}
                tabs={boardViews.map(({ value, label }) => ({
                    value,
                    label,
                    children:
                        value === view && filtered && board ? (
                            <PlanBoardSurface
                                board={{
                                    screens: { active: filtered, closed: filtered, onHold: filtered },
                                    diagnostics: board.diagnostics,
                                }}
                                view={view}
                                url={globalThis.location.href}
                                draggableCards={false}
                                onOpenPlan={choosePlan}
                            />
                        ) : null,
                }))}
            />
        </section>
    );
}
