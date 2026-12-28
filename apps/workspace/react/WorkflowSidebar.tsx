import { Fragment, useRef, useState, type ReactNode } from "react";

import type { WorkflowPresentation, WorkflowPresentationAction } from "@runwield/workflow-presentation";

interface WorkflowSidebarLinks {
    sessionHref?: string;
    interactionHref?: string;
    reviewHref?: string;
    planHref?: string;
}

type DraftActionKind = "resume_planning" | "review_draft";
type DraftAction = { kind: DraftActionKind; label: string };

interface DraftChild {
    id: string;
    title: string;
    href?: string;
}

interface WorkflowSidebarProps {
    presentation: WorkflowPresentation;
    payload?: WorkflowSidebarLinks;
    title?: string;
    embedded?: boolean;
    planHome?: {
        status: string;
        guidance?: string;
        draft?: {
            agent: string;
            children: DraftChild[];
            run: (action: DraftAction) => Promise<string | undefined>;
        };
    };
    semanticActions?: boolean;
    actionsDisabled?: boolean;
    afterAction?: ReactNode;
    onOpenChild?(planId: string): void;
    onAction?: ((action: WorkflowPresentationAction) => string | undefined | Promise<string | undefined>) | null;
    onOpenSession?: (() => void) | null;
    onAnswerAgent?: (() => void) | null;
}

interface WorkflowSidebarFeedback {
    message: string;
    error: boolean;
}

export function workflowActionHref(
    payload: WorkflowSidebarLinks,
    action: WorkflowPresentationAction | null,
    fallback = true,
) {
    if (!action) return "";
    if (
        (action.kind === "open_session" ||
            action.kind === "resume" ||
            action.kind === "recover" ||
            action.kind === "answer_agent") &&
        payload.sessionHref
    ) {
        return action.kind === "answer_agent" && payload.interactionHref
            ? payload.interactionHref
            : payload.sessionHref;
    }
    if ((action.kind === "review_plan" || action.kind === "review_code") && payload.reviewHref) {
        return payload.reviewHref;
    }
    return fallback || action.kind === "open_plan" ? payload.planHref || "" : "";
}

export function WorkflowSidebar({
    presentation,
    payload = {},
    title = "Plan workflow",
    embedded = false,
    planHome,
    onAction = null,
    semanticActions = false,
    actionsDisabled = false,
    afterAction,
    onOpenChild,
    onOpenSession = null,
    onAnswerAgent = null,
}: WorkflowSidebarProps) {
    const actionInFlight = useRef(false);
    const [pending, setPending] = useState(false);
    const [feedback, setFeedback] = useState<WorkflowSidebarFeedback | null>(null);
    const [childrenOpen, setChildrenOpen] = useState(false);
    const childToggle = useRef<HTMLButtonElement>(null);
    async function runAction(label: string, submit: () => string | undefined | Promise<string | undefined>) {
        if (actionInFlight.current) return;
        actionInFlight.current = true;
        setPending(true);
        setFeedback({ message: `${label} in progress…`, error: false });
        try {
            const message = await submit();
            setFeedback(message ? { message, error: false } : null);
        } catch (error) {
            setFeedback({ message: error instanceof Error ? error.message : String(error), error: true });
        } finally {
            actionInFlight.current = false;
            setPending(false);
        }
    }
    const action = planHome && presentation.action?.kind === "open_plan" ? null : presentation.action;
    const actionHref = workflowActionHref(payload, action, !planHome);
    const actionButton =
        onAction &&
        action &&
        (semanticActions || ["run", "resume", "recover", "resume_from_hold"].includes(action.kind) ||
            (action.kind === "review_plan" && !payload.reviewHref));
    const draft = planHome?.draft;
    function draftButton(kind: DraftActionKind, label: string) {
        return (
            <button
                className="rw-toolbar-button"
                type="button"
                aria-disabled={pending || actionsDisabled}
                disabled={actionsDisabled}
                aria-busy={pending}
                onClick={() => runAction(label, () => draft!.run({ kind, label }))}
            >
                {label}
            </button>
        );
    }
    const stageLabels = new Map(presentation.stages.map((stage) => [stage.id, stage.label]));
    const repairReturns = new Map(
        presentation.connections
            ?.filter((connection) => connection.kind === "repair_return")
            .map((connection) => [connection.from, connection.to]) || [],
    );
    return (
        <aside
            className={`rw-plan-home-workflow${embedded ? " rw-plan-home-workflow-embedded" : ""}`}
            aria-label={title}
        >
            {!embedded && (
                <header>
                    <h2>{title}</h2>
                    {presentation.epic ? <p>{presentation.epic}</p> : null}
                </header>
            )}
            {planHome?.status && !draft && <p className="session-context-empty">Status: {planHome.status}</p>}
            {embedded && presentation.epic ? <p className="session-context-empty">{presentation.epic}</p> : null}
            <ol
                className="session-workflow-stage-list workflow-diagram workflow-diagram-connected"
                aria-label="Workflow stages"
            >
                {presentation.stages.map((stage) => {
                    const returnTarget = repairReturns.get(stage.id);
                    return (
                        <Fragment key={stage.id}>
                            <li data-state={stage.state} aria-current={stage.current ? "step" : undefined}>
                                <span>{stage.label}</span>
                                {!["current", "upcoming"].includes(stage.state) && <strong>{stage.state}</strong>}
                                {stage.detail && <p>{stage.detail}</p>}
                            </li>
                            {returnTarget ? (
                                <li
                                    className="workflow-repair-return"
                                    key={`${stage.id}-${returnTarget}`}
                                    data-state="repair-return"
                                >
                                    <span>
                                        {stageLabels.get(stage.id)} returns to{" "}
                                        {stageLabels.get(returnTarget) || returnTarget}
                                    </span>
                                    <strong>repair path</strong>
                                    <p>After repair, continue the failed check.</p>
                                </li>
                            ) : null}
                        </Fragment>
                    );
                })}
            </ol>
            {presentation.blocker && presentation.blocker !== presentation.currentStage?.detail ? (
                <section className="workflow-next-card" aria-label="Workflow blocker">
                    <h3>Blocked by</h3>
                    <p>{presentation.blocker}</p>
                </section>
            ) : null}
            {draft ? (
                <section className="workflow-next-card" aria-label="Workflow action">
                    <h3>Next action · {planHome?.status}</h3>
                    {draftButton("resume_planning", "Resume planning")}
                    <p>Start a conversation with {draft.agent} about the draft.</p>
                    {draft.children.length > 0 && (
                        <>
                            <button
                                className="rw-toolbar-button"
                                type="button"
                                ref={childToggle}
                                aria-expanded={childrenOpen}
                                disabled={pending}
                                onClick={() => setChildrenOpen(!childrenOpen)}
                            >
                                Open a child Plan <span aria-hidden="true">▾</span>
                            </button>
                            {childrenOpen && (
                                <div
                                    onKeyDown={(event) => {
                                        if (event.key === "Escape") {
                                            event.stopPropagation();
                                            setChildrenOpen(false);
                                            childToggle.current?.focus();
                                        }
                                    }}
                                >
                                    <ul aria-label="Child Plans">
                                        {draft.children.map((child) => (
                                            <li key={child.id}>
                                                {onOpenChild ? <button type="button" className="rw-toolbar-button" onClick={() => onOpenChild(child.id)}>{child.title}</button>
                                                    : <a href={child.href}>{child.title}</a>}
                                            </li>
                                        ))}
                                    </ul>
                                    <button
                                        className="rw-toolbar-button"
                                        type="button"
                                        onClick={() => {
                                            setChildrenOpen(false);
                                            childToggle.current?.focus();
                                        }}
                                    >
                                        Cancel
                                    </button>
                                </div>
                            )}
                        </>
                    )}
                    {draftButton("review_draft", "Review Plan")}
                    <p>Open the saved text for review and approval.</p>
                    {payload.sessionHref && (
                        <a className="rw-toolbar-button" href={payload.sessionHref}>
                            Open Session
                        </a>
                    )}
                </section>
            ) : action && (actionButton || actionHref || !planHome) ? (
                <section className="workflow-next-card" aria-label="Workflow action">
                    <h3>Next action</h3>
                    <p>{action.detail}</p>
                    {onAnswerAgent && action.kind === "answer_agent" ? (
                        <button className="rw-toolbar-button" type="button" onClick={onAnswerAgent}>
                            Answer agent
                        </button>
                    ) : onOpenSession && action.kind === "open_session" ? (
                        <button className="rw-toolbar-button" type="button" onClick={onOpenSession}>
                            Open Session
                        </button>
                    ) : actionButton ? (
                        <button
                            className="rw-toolbar-button"
                            type="button"
                            disabled={pending || actionsDisabled}
                            aria-busy={pending}
                            onClick={() => runAction(action.label, () => onAction!(action))}
                        >
                            {action.label}
                        </button>
                    ) : actionHref ? (
                        <a className="rw-toolbar-button" href={actionHref}>
                            {action.label}
                        </a>
                    ) : null}
                </section>
            ) : null}
            {afterAction}
            {planHome?.guidance && (
                <p className="session-surface-status" role="status">
                    {planHome.guidance}
                </p>
            )}
            {feedback && (
                <p className="session-surface-status" role={feedback.error ? "alert" : "status"}>
                    {feedback.message}
                </p>
            )}
        </aside>
    );
}
