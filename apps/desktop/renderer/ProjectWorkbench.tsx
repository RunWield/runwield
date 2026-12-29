import type { CodeReviewAddress, DesktopCodeReviewClient } from "../../workspace/client/code-review-client.ts";
import { CodeReviewWorkbench } from "./CodeReviewWorkbench.tsx";
import type { DesktopWorkflowClient } from "../../workspace/client/workflow-client.ts";
import type { DesktopPlanClient, PlanReviewAddress } from "../../workspace/client/plan-client.ts";
import { PlanWorkbench } from "./PlanWorkbench.tsx";
import { PlanReviewWorkbench } from "./PlanReviewWorkbench.tsx";
import type { DesktopNavigation, DesktopWorkbenchClient } from "../../workspace/client/desktop-workbench.ts";
import { useEffect, useRef, useState } from "react";
import type { DesktopProjectClient } from "../../workspace/client/project-client.ts";
import type {
    WorkspaceSessionClient,
    WorkspaceSavedSessionClient,
    SessionClientView,
} from "../../workspace/client/session-client.ts";
import type { WorkspaceProjectView } from "@runwield/acp/workspace-contract";
import { ProjectSidebar, ProjectSessionList } from "../../workspace/react/ProjectSidebar.tsx";
import { RunWieldTabs } from "@runwield/design-system/components/react/RunWieldPrimitives";
import { ProjectRootControls } from "../../workspace/react/ProjectRootControls.tsx";
import { SessionClientSurface } from "../../workspace/react/SessionClientSurface.tsx";
import { RunWieldConfirmationDialog } from "@runwield/design-system/components/react/RunWieldConfirmationDialog";
import "./project-workbench.css";
interface ProjectWorkbenchProps {
    projects: DesktopProjectClient;
    sessions: WorkspaceSessionClient;
    workbench?: DesktopWorkbenchClient;
    plans?: DesktopPlanClient;
    codeReviews?: DesktopCodeReviewClient;
    workflow?: DesktopWorkflowClient;
    initialNavigation?: DesktopNavigation;
}
export function ProjectWorkbench({ projects, sessions, workbench, plans, workflow, codeReviews, initialNavigation }: ProjectWorkbenchProps) {
    const saved = "readProject" in sessions ? (sessions as WorkspaceSavedSessionClient) : null;
    const [collapsed, setCollapsed] = useState(() => {
        if (initialNavigation) return initialNavigation.collapsed;
        try {
            return (
                localStorage.getItem("runwield:owner:sidebar-collapsed") === "true" ||
                Boolean(globalThis.matchMedia?.("(max-width: 860px)").matches)
            );
        } catch {
            return false;
        }
    });
    const desktopCollapsed = useRef(initialNavigation?.collapsed || false);
    const [tab, setTab] = useState("general");
    const [revision, setRevision] = useState(0);
    const [reviewEpoch, setReviewEpoch] = useState(0);
    const [restartingRuntime, setRestartingRuntime] = useState(false);
    const panel = useRef<HTMLElement>(null);
    const toggle = useRef<HTMLButtonElement>(null);
    const lastSession = useRef<{ projectId: string; sessionId: string } | null>(null);
    const selectedProject = useRef(initialNavigation?.selectedProjectId || "");
    const [expandedProjects, setExpandedProjects] = useState(initialNavigation?.expandedProjects || []);
    const [narrow, setNarrow] = useState(() => Boolean(globalThis.matchMedia?.("(max-width: 860px)").matches));
    useEffect(() => {
        const media = globalThis.matchMedia?.("(max-width: 860px)");
        if (!media) return;
        const sync = () => {
            setNarrow(media.matches);
            if (media.matches) setCollapsed(true);
            else if (workbench) setCollapsed(desktopCollapsed.current);
            else {
                try {
                    setCollapsed(localStorage.getItem("runwield:owner:sidebar-collapsed") === "true");
                } catch {
                    setCollapsed(false);
                }
            }
        };
        media.addEventListener("change", sync);
        return () => media.removeEventListener("change", sync);
    }, []);
    const [view, setView] = useState<SessionClientView | null>(null);
    const [rows, setRows] = useState<WorkspaceProjectView[]>([]);
    const [planProject, setPlanProject] = useState("");
    const [codeReview, setCodeReview] = useState<CodeReviewAddress | null>(null);
    const [review, setReview] = useState<PlanReviewAddress | null>(null);
    const [settings, setSettings] = useState<string | null>(null);
    const [selected, setSelected] = useState(initialNavigation?.showSession || false);
    const [linking, setLinking] = useState(false);
    const [candidate, setCandidate] = useState("");
    const [pending, setPending] = useState(false);
    const [initialized, setInitialized] = useState(false);
    const [nativeNewRequested, setNativeNewRequested] = useState(false);
    const [error, setError] = useState("");
    const [status, setStatus] = useState("");
    const [removing, setRemoving] = useState(false);
    const removeButton = useRef<HTMLButtonElement>(null);
    const busy = useRef(false);
    const loaded = useRef(false);
    useEffect(() => sessions.observe(setView), [sessions]);
    useEffect(() => {
        if (!workbench || view?.connection !== "ready") return;
        const bound = view.bindings?.find((item) => item.sessionId === view.sessionId);
        if (bound) selectedProject.current = bound.projectId;
        void workbench
            .write({
                collapsed: narrow ? desktopCollapsed.current : collapsed,
                expandedProjects,
                selectedProjectId: selectedProject.current,
                selectedSessionId: view.durableSessionId || view.sessionId,
                showSession: selected,
            })
            .catch((caught: Error) => setError(caught.message));
    }, [workbench, collapsed, expandedProjects, selected, view?.sessionId, view?.durableSessionId, view?.connection]);
    useEffect(() => workbench?.onNewSession(() => setNativeNewRequested(true)), [workbench]);
    useEffect(() => {
        if (!nativeNewRequested || !initialized || pending || view?.connection !== "ready") return;
        setNativeNewRequested(false);
        void navigate();
    }, [nativeNewRequested, initialized, pending, view?.connection]);
    useEffect(() => {
        if (view?.durableSessionId && selectedProject.current)
            lastSession.current = { projectId: selectedProject.current, sessionId: view.durableSessionId };
    }, [view?.durableSessionId]);
    async function refresh() {
        setRows((await projects.listProjects()).projects);
    }
    async function action(work: () => Promise<void>) {
        if (busy.current) return;
        busy.current = true;
        setPending(true);
        setError("");
        setStatus("");
        try {
            await work();
        } catch (error) {
            setError(error instanceof Error ? error.message : "Project operation failed. Try again.");
        } finally {
            busy.current = false;
            setPending(false);
        }
    }
    useEffect(() => {
        if (view?.connection !== "ready" || loaded.current) return;
        loaded.current = true;
        void action(async () => {
            await refresh();
            const path = await projects.candidate();
            if (path && !initialNavigation?.showSession) {
                setCandidate(path);
                setLinking(true);
            }
        }).finally(() => setInitialized(true));
    }, [view?.connection]);
    function changed() {
        void refresh()
            .then(() => setRevision((old) => old + 1))
            .catch((caught: Error) => setError(caught.message));
    }
    async function navigate(projectId?: string, sessionId?: string) {
        await action(async () => {
            if (projectId) {
                await projects.openProject({ projectId });
                selectedProject.current = projectId;
                if (sessionId) await sessions.load(sessionId);
            } else if (view?.project) await sessions.create();
            else {
                setSelected(false);
                setSettings(null);
                return;
            }
            setSelected(true);
            setSettings(null);
            setPlanProject("");
            if (globalThis.matchMedia?.("(max-width: 860px)").matches) collapse(true);
        });
    }
    function collapse(next: boolean) {
        if (workbench && !globalThis.matchMedia?.("(max-width: 860px)").matches) desktopCollapsed.current = next;
        setCollapsed(next);
        if (!workbench && !globalThis.matchMedia?.("(max-width: 860px)").matches) {
            try {
                localStorage.setItem("runwield:owner:sidebar-collapsed", String(next));
            } catch {
                /* Optional preference. */
            }
        }
        if (next) requestAnimationFrame(() => toggle.current?.focus());
        else requestAnimationFrame(() => panel.current?.querySelector<HTMLButtonElement>("button")?.focus());
    }
    function showPlans(projectId: string) {
        setPlanProject(projectId);
        setSettings(null);
        if (narrow) collapse(true);
    }
    async function openReview(address: PlanReviewAddress) {
        await action(async () => {
            await projects.readProject?.({ projectId: address.projectId });
            setReview(address);
        });
    }
    async function openCodeReview({ projectId, sessionId, operationId, interactionId }: CodeReviewAddress) {
        await action(async () => {
            await projects.readProject?.({ projectId });
            setCodeReview({ projectId, sessionId, operationId, interactionId });
        });
    }
    function returnFromCodeReview() {
        if (!codeReview) return;
        setCodeReview(null);
        setReviewEpoch((epoch) => epoch + 1);
        void navigate(codeReview.projectId, codeReview.sessionId);
    }
    const refreshKey = `${revision}:${view?.durableSessionId || ""}:${view?.generation ?? ""}:${view?.archivedAt || ""}`;
    const project = rows.find((row) => row.projectId === settings);
    const runtimeInterrupted = workbench && view?.connection === "disconnected";
    const connectionStatus =
        !runtimeInterrupted && view?.connection !== "ready" ? view?.error || "Connecting to runtime…" : "";
    return (
        <>
        <div className="project-workbench" inert={!!review || !!codeReview}>
            <ProjectSidebar
                onRefreshProjects={() => void action(refresh)}
                rows={rows}
                client={saved}
                view={view}
                refreshKey={refreshKey}
                onChanged={changed}
                expandedProjects={workbench ? expandedProjects : undefined}
                onExpandedProjects={workbench ? setExpandedProjects : undefined}
                collapsed={collapsed}
                onCollapse={() => collapse(true)}
                panelRef={panel}
                onOpen={(projectId, sessionId) => void navigate(projectId, sessionId)}
                onPlans={plans ? showPlans : undefined}
                onSettings={(projectId) => {
                    setPlanProject("");
                    setSettings(projectId);
                    setTab("general");
                }}
                onNew={() => void navigate()}
                onProjects={() => {
                    setSelected(false);
                    setSettings(null);
                    setPlanProject("");
                }}
                onLogo={() => {
                    setPlanProject("");
                    if (view?.sessionId) {
                        setSettings(null);
                        setSelected(true);
                    } else if (lastSession.current)
                        void navigate(lastSession.current.projectId, lastSession.current.sessionId);
                    else {
                        setSettings(null);
                        setSelected(false);
                    }
                }}
            />
            {!collapsed && (
                <button
                    type="button"
                    className="project-sidebar-backdrop"
                    aria-label="Close navigation"
                    onClick={() => collapse(true)}
                />
            )}
            <div className="project-workbench-main" inert={narrow && !collapsed}>
                <header className="project-workbench-header">
                    <button
                        type="button"
                        className="secondary-action"
                        ref={toggle}
                        aria-expanded={!collapsed}
                        aria-label={collapsed ? "Show sidebar" : "Hide sidebar"}
                        onClick={() => collapse(!collapsed)}
                    >
                        ◧
                    </button>
                    <span>{planProject ? "Plans" : project ? "Project settings" : selected ? "Session" : "Projects"}</span>
                    {!planProject && selected && view?.planReview && plans && (
                        <button type="button" className="primary-action" onClick={() => void openReview(view.planReview!)}>Review Plan</button>
                    )}
                    {!planProject && selected && view?.codeReview && codeReviews && (
                        view.codeReviewAvailable ? <button type="button" className="primary-action" onClick={() => void openCodeReview(view.codeReview!)}>Review Code</button>
                            : <span role="status">Code Review needs a newer runtime</span>
                    )}
                    {view?.sessionId && (
                        <button
                            type="button"
                            className="secondary-action"
                            onClick={() => {
                                setSelected(true);
                                setSettings(null);
                                setPlanProject("");
                            }}
                        >
                            Session
                        </button>
                    )}
                </header>
                {runtimeInterrupted && (
                    <div role="alert" className="session-client-error">
                        <p>Runtime interrupted. Saved work and unsent input were not sent again.</p>
                        <button
                            type="button"
                            className="secondary-action"
                            disabled={pending}
                            onClick={() =>
                                void action(async () => {
                                    setRestartingRuntime(true);
                                    try {
                                        await workbench.restartRuntime();
                                        const navigation = await workbench.read();
                                        selectedProject.current = navigation.selectedProjectId;
                                        setSelected(navigation.showSession);
                                        await refresh();
                                    } finally {
                                        setRestartingRuntime(false);
                                    }
                                })
                            }
                        >
                            Restart runtime
                        </button>
                    </div>
                )}
                {view?.draftNotice && (
                    <p role="alert" className="session-client-error">
                        {view.draftNotice}
                    </p>
                )}
                {error && selected && !settings && <p role="alert">{error}</p>}
                <section className="project-entry" hidden={Boolean(planProject) || (selected && !settings)} aria-label="Projects">
                    <header>
                        <h1>{project ? `${project.displayName || project.rootLabel} settings` : "Projects"}</h1>
                        {!project && (
                            <button
                                type="button"
                                className="primary-action"
                                disabled={pending || view?.connection !== "ready"}
                                onClick={() =>
                                    void action(async () => {
                                        const path = await projects.pickDirectory();
                                        if (path !== null) {
                                            setCandidate(path);
                                            setLinking(true);
                                        }
                                    })
                                }
                            >
                                Open Project
                            </button>
                        )}
                    </header>
                    {error && <p role="alert">{error}</p>}
                    <p role="status">{pending ? "Working…" : status || connectionStatus}</p>
                    <button
                        type="button"
                        className="secondary-action"
                        disabled={pending || view?.connection !== "ready"}
                        onClick={() => void action(refresh)}
                    >
                        Refresh Projects
                    </button>
                    {project ? (
                        <>
                            <RunWieldTabs
                                variant="underline"
                                defaultValue="general"
                                value={tab}
                                onValueChange={setTab}
                                label="Project settings"
                                keepMounted
                                tabs={[
                                    {
                                        value: "general",
                                        label: "General",
                                        children: (
                                            <>
                                                <p>
                                                    {project.rootLabel} · {project.lifecycle} · {project.healthStatus}
                                                </p>
                                                {project.healthEvidence.map((text, index) => (
                                                    <p key={index}>{text}</p>
                                                ))}
                                                <div className="project-actions">
                                                    <button
                                                        type="button"
                                                        className="secondary-action"
                                                        disabled={pending}
                                                        onClick={() =>
                                                            void action(async () => {
                                                                await projects.setProjectEnabled({
                                                                    projectId: project.projectId,
                                                                    enabled: project.lifecycle !== "enabled",
                                                                });
                                                                await refresh();
                                                            })
                                                        }
                                                    >
                                                        {project.lifecycle === "enabled" ? "Disable" : "Enable"}
                                                    </button>
                                                    <button
                                                        type="button"
                                                        className="secondary-action"
                                                        disabled={pending || !project.enabled}
                                                        onClick={() =>
                                                            void action(async () => {
                                                                const result = await projects.rescanProject({
                                                                    projectId: project.projectId,
                                                                });
                                                                setStatus(
                                                                    `${result.cataloged} Sessions cataloged. ${result.diagnostics.join(" ")}`,
                                                                );
                                                            })
                                                        }
                                                    >
                                                        Full Session rescan
                                                    </button>
                                                    <button
                                                        type="button"
                                                        ref={removeButton}
                                                        className="secondary-action"
                                                        disabled={pending}
                                                        onClick={() => setRemoving(true)}
                                                    >
                                                        Remove
                                                    </button>
                                                </div>
                                                <h2>Relink Project</h2>
                                                <ProjectRootControls
                                                    key={project.projectId}
                                                    projectId={project.projectId}
                                                    pickDirectory={() => projects.pickDirectory()}
                                                    submitRoot={(root, _name, confirmation) =>
                                                        projects.relinkProject({
                                                            projectId: project.projectId,
                                                            newRoot: root,
                                                            ...(confirmation
                                                                ? { directoryConfirmation: confirmation }
                                                                : {}),
                                                        })
                                                    }
                                                    onComplete={refresh}
                                                />
                                            </>
                                        ),
                                    },
                                    {
                                        value: "archived",
                                        label: "Archived Sessions",
                                        children: saved && (
                                            <ProjectSessionList
                                                key={project.projectId}
                                                client={saved}
                                                project={project}
                                                view={view}
                                                archived
                                                refreshKey={refreshKey}
                                                onOpen={(projectId, sessionId) => void navigate(projectId, sessionId)}
                                                onChanged={changed}
                                            />
                                        ),
                                    },
                                ]}
                            />
                            {removing && (
                                <RunWieldConfirmationDialog
                                    returnFocus={removeButton}
                                    title="Remove Project?"
                                    detail="Project files and saved Sessions stay intact. Only this registration is removed."
                                    onQuit={() => setRemoving(false)}
                                    onContinue={() => {
                                        setRemoving(false);
                                        void action(async () => {
                                            await projects.removeProject({ projectId: project.projectId });
                                            await refresh();
                                            setSettings(null);
                                        });
                                    }}
                                />
                            )}
                        </>
                    ) : (
                        <>
                            {linking && (
                                <div className="project-link">
                                    <h2>Link Project</h2>
                                    <ProjectRootControls
                                        key={candidate}
                                        initialRoot={candidate}
                                        pickDirectory={() => projects.pickDirectory()}
                                        submitRoot={(root, displayName, confirmation) =>
                                            projects.registerProject({
                                                root,
                                                ...(displayName ? { displayName } : {}),
                                                ...(confirmation ? { directoryConfirmation: confirmation } : {}),
                                            })
                                        }
                                        onComplete={async () => {
                                            await refresh();
                                            setLinking(false);
                                        }}
                                    />
                                </div>
                            )}
                            {!rows.length && <p className="muted">No Projects linked. Open a folder to get started.</p>}
                            <ul className="project-list">
                                {rows.map((row) => (
                                    <li key={row.projectId}>
                                        <div>
                                            <h2>{row.displayName || row.rootLabel}</h2>
                                            <p>
                                                {row.rootLabel} · {row.lifecycle} · {row.healthStatus}
                                            </p>
                                        </div>
                                        <div className="project-actions">
                                            <button
                                                type="button"
                                                className="primary-action"
                                                disabled={pending || !row.enabled}
                                                onClick={() => void navigate(row.projectId)}
                                            >
                                                Open
                                            </button>
                                            {plans && <button type="button" className="secondary-action" disabled={!row.enabled} onClick={() => showPlans(row.projectId)}>Plans</button>}
                                            <button
                                                type="button"
                                                className="secondary-action"
                                                disabled={pending}
                                                onClick={() => setSettings(row.projectId)}
                                            >
                                                Settings
                                            </button>
                                        </div>
                                    </li>
                                ))}
                            </ul>
                        </>
                    )}
                </section>
                {plans && planProject && <PlanWorkbench key={planProject} projectId={planProject}
                    projectLabel={rows.find((row) => row.projectId === planProject)?.displayName || rows.find((row) => row.projectId === planProject)?.rootLabel || "Project"}
                    plans={plans} workflow={workflow} workflowVisible={!review && !codeReview} projects={projects} ready={view?.connection === "ready" && !restartingRuntime} connectionId={view?.connectionId || ""}
                    reviewEpoch={reviewEpoch}
                    openSession={(sessionId) => void navigate(planProject, sessionId)} openReview={(address) => void openReview(address)} openCodeReview={codeReviews ? (address) => void openCodeReview(address) : undefined} />}
                <div className="project-session" hidden={!selected || Boolean(settings) || Boolean(planProject)}>
                    <SessionClientSurface workbench={workbench} client={sessions} projects={projects}
                        reopenPlanReview={plans ? async (sessionId) => {
                            const projectId = view?.bindings?.find((binding) => binding.sessionId === view.sessionId)?.projectId;
                            if (!projectId) throw new Error("Open the saved Session from its Project to review its Plan.");
                            await projects.readProject?.({ projectId });
                            const opened = await plans.reopenReview({ projectId, sessionId, requestId: crypto.randomUUID() });
                            if (opened.kind === "review") {
                                const { planId, sessionId, operationId, interactionId } = opened;
                                setReview({ projectId, planId, sessionId, operationId, interactionId });
                            }
                        } : undefined} />
                </div>
            </div>
        </div>
        {codeReviews && codeReview && <CodeReviewWorkbench client={codeReviews} address={codeReview}
            available={view?.codeReviewAvailable === true} connected={view?.connection === "ready"}
            connectionId={view?.connectionId || ""}
            onReturn={returnFromCodeReview} onFinish={returnFromCodeReview} />}
        {plans && review && <PlanReviewWorkbench plans={plans} address={review} connected={view?.connection === "ready"}
            onReturn={() => {
                setReview(null);
                setReviewEpoch((epoch) => epoch + 1);
            }} onFinish={() => {
                setReview(null);
                void navigate(review.projectId, review.sessionId);
            }} />}
        </>
    );
}
