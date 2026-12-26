import "./plan-workbench.css";
import { useEffect, useState } from "react";
import { RunWieldButton, RunWieldTabs } from "@runwield/design-system/components/react/RunWieldPrimitives";
import type { WorkspacePlanBoardView } from "@runwield/acp/workspace-contract";
import { PlanBoardSurface, buildPlanBoardSearchIndex } from "../../workspace/components/BoardSurface.tsx";
import { matchingPlanIds } from "../../workspace/islands/PlanBoardSearch.tsx";
import { PlanHomeSurface } from "../../workspace/react/PlanHomeSurface.tsx";
import type { DesktopProjectClient } from "../../workspace/client/project-client.ts";
import type { DesktopPlanClient, PlanBoardResult, PlanDetailResult, PlanReviewAddress } from "../../workspace/client/plan-client.ts";
import type { PlanBodySaveInput } from "../../workspace/islands/PlanBodyEditor.tsx";

const boardViews: { value: WorkspacePlanBoardView; label: string }[] = [
    { value: "active", label: "Active" },
    { value: "closed", label: "Closed" },
    { value: "onHold", label: "On hold" },
];

interface PlanWorkbenchProps {
    projectId: string;
    projectLabel: string;
    plans: DesktopPlanClient;
    projects: DesktopProjectClient;
    ready: boolean;
    connectionId: string;
    openSession(sessionId: string): void;
    openReview(address: PlanReviewAddress): void;
}

function errorText(error: Error | string) {
    return error instanceof Error ? error.message : String(error);
}

export function PlanWorkbench({ projectId, projectLabel, plans, projects, ready, connectionId, openSession, openReview }: PlanWorkbenchProps) {
    const [selected, setSelected] = useState("");
    const [view, setView] = useState<WorkspacePlanBoardView>("active");
    const [query, setQuery] = useState("");
    const [board, setBoard] = useState<PlanBoardResult | null>(null);
    const [detail, setDetail] = useState<PlanDetailResult | null>(null);
    const [error, setError] = useState("");
    const [busy, setBusy] = useState(false);
    const [childrenOpen, setChildrenOpen] = useState(false);
    const [reload, setReload] = useState(0);

    useEffect(() => {
        if (!ready) return;
        let current = true;
        setBusy(true);
        void (async () => {
            try {
                await projects.readProject?.({ projectId });
                if (selected) {
                    const next = await plans.detail({ projectId, planId: selected });
                    if (current) setDetail(next);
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
        return () => { current = false; };
    }, [projectId, selected, ready, connectionId, view, reload]);

    function choosePlan(planId: string) {
        setError("");
        setChildrenOpen(false);
        setSelected(planId);
    }

    if (selected && detail?.plan.planId === selected) {
        const plan = detail.plan;
        const target = { projectId, planId: selected };
        const children = "children" in plan ? plan.children : [];
        const canReview = plan.status === "draft" && !detail.review && plan.capabilities.bodyEditing;
        async function startReview() {
            if (detail?.review) {
                openReview({ projectId, ...detail.review });
                return;
            }
            setBusy(true);
            setError("");
            try {
                const opened = await plans.openDraftReview({ ...target, requestId: crypto.randomUUID(), expectedRevision: plan.revision });
                if (opened.kind === "review") openReview({ projectId, planId: opened.planId, sessionId: opened.sessionId,
                    operationId: opened.operationId, interactionId: opened.interactionId });
                else openSession(opened.sessionId);
            } catch (error) {
                setError(errorText(error instanceof Error ? error : String(error)));
            } finally {
                setBusy(false);
            }
        }
        async function saveBody(input: PlanBodySaveInput) {
            const requestId = crypto.randomUUID();
            let result;
            try {
                result = await plans.saveBody({ ...target, ...input, requestId });
            } catch (error) {
                const recorded = await plans.resolveSave({ ...target, requestId });
                if (recorded.kind === "missing") throw error;
                result = recorded;
            }
            if (result.kind === "unknown") throw new Error("The save outcome is unknown. Refresh the saved Plan before trying again.");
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
        }
        return <div className="desktop-plan-home">
            {error && <p role="alert">{error}</p>}
            <PlanHomeSurface key={selected} payload={{ ...plan, returnLabel: "Back to Plans" }} desktop={{
                workspaceKey: projectId,
                onReturn: () => choosePlan(""),
                saveBody,
                readDocument: async () => {
                    const next = await plans.detail(target);
                    setDetail(next);
                    return next.plan.packageDocument;
                },
                onSaved: () => setReload((old) => old + 1),
                actions: <div className="desktop-plan-actions">
                    <span>{plan.statusLabel}</span>
                    {(canReview || detail.review) && <RunWieldButton disabled={!ready || busy} onClick={() => void startReview()}>
                        {detail.review ? "Open Plan Review" : "Review Plan"}
                    </RunWieldButton>}
                    {plan.parentPlanId && <RunWieldButton onClick={() => choosePlan(plan.parentPlanId)}>{plan.parentPlan || "Open parent Plan"}</RunWieldButton>}
                    {!!children?.length && <>
                        <RunWieldButton aria-expanded={childrenOpen} onClick={() => setChildrenOpen((old) => !old)}>Open a child Plan</RunWieldButton>
                        {childrenOpen && <div className="desktop-plan-children" onKeyDown={(event) => {
                            if (event.key === "Escape") setChildrenOpen(false);
                        }}>
                            <ul aria-label="Child Plans">{children.map((child) => <li key={child.planId}>
                                <RunWieldButton onClick={() => choosePlan(child.planId)}>{child.title}</RunWieldButton>
                            </li>)}</ul>
                            <RunWieldButton onClick={() => setChildrenOpen(false)}>Cancel</RunWieldButton>
                        </div>}
                    </>}
                    {detail.sessions.map((session) => <RunWieldButton key={session.runwieldSessionId} onClick={() => openSession(session.runwieldSessionId)}>
                        Open Session · {session.displayName}
                    </RunWieldButton>)}
                </div>,
            }} />
        </div>;
    }
    const screen = board?.view === view ? board.board : null;
    const matches = screen && query.trim() ? matchingPlanIds(buildPlanBoardSearchIndex(screen), query) : null;
    const filtered = screen && matches ? { ...screen,
        columns: screen.columns.map((column) => {
            const cards = column.cards.filter(({ planId }) => matches.has(planId));
            return { ...column, cards, count: cards.length };
        }),
        orphanChildren: screen.orphanChildren.filter(({ planId }) => matches.has(planId)),
    } : screen;
    return <section className="desktop-plan-board" aria-label="Plan Board">
        <header className="desktop-plan-board-toolbar">
            <h1>{projectLabel} Plans</h1>
            <label>Search Plans <input type="search" value={query} onChange={(event) => setQuery(event.target.value)} /></label>
            <RunWieldButton disabled={busy || !ready} onClick={() => setReload((old) => old + 1)}>Refresh</RunWieldButton>
        </header>
        {error && <p role="alert">{error}</p>}
        {busy && <p role="status">Loading saved Plans…</p>}
        <RunWieldTabs label="Plan Board views" variant="underline" defaultValue="active" value={view}
            onValueChange={(next) => setView(boardViews.find(({ value }) => value === next)?.value || "active")}
            tabs={boardViews.map(({ value, label }) => ({ value, label, children: value === view && filtered && board
                ? <PlanBoardSurface board={{ screens: { active: filtered, closed: filtered, onHold: filtered }, diagnostics: board.diagnostics }}
                    view={view} url={globalThis.location.href} draggableCards={false} onOpenPlan={choosePlan} />
                : null }))} />
    </section>;
}
