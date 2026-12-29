import type { CodeReviewAddress, DesktopCodeReviewClient } from "../../workspace/client/code-review-client.ts";
import { CodeReviewWorkbench } from "./CodeReviewWorkbench.tsx";
import type { DesktopWorkflowClient } from "../../workspace/client/workflow-client.ts";
import type { DesktopPlanClient, PlanReviewAddress } from "../../workspace/client/plan-client.ts";
import { PlanWorkbench } from "./PlanWorkbench.tsx";
import { PlanReviewWorkbench } from "./PlanReviewWorkbench.tsx";
import type { DesktopNavigation, DesktopWorkbenchClient } from "../../workspace/client/desktop-workbench.ts";
import { useEffect, useRef, useState, type CSSProperties } from "react";
import type { DesktopProjectClient } from "../../workspace/client/project-client.ts";
import type {
    WorkspaceSessionClient,
    WorkspaceSavedSessionClient,
    SessionClientView,
} from "../../workspace/client/session-client.ts";
import type { WorkspaceProjectView } from "@runwield/acp/workspace-contract";
import { ProjectSidebar, ProjectSessionList } from "../../workspace/react/ProjectSidebar.tsx";
import {
    RunWieldPanelIcon,
    RunWieldPanelToggle,
    RunWieldTabs,
} from "@runwield/design-system/components/react/RunWieldPrimitives";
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
function projectStatus(project: WorkspaceProjectView) {
    if (project.lifecycle === "disabled") return "Disabled";
    return project.enabled ? "" : "Unavailable";
}

export function ProjectWorkbench({
    projects,
    sessions,
    workbench,
    plans,
    workflow,
    codeReviews,
    initialNavigation,
}: ProjectWorkbenchProps) {
    const saved = "readProject" in sessions ? (sessions as WorkspaceSavedSessionClient) : null;
    const [collapsed, setCollapsed] = useState(() => {
        if (globalThis.matchMedia?.("(max-width: 860px)").matches) return true;
        if (initialNavigation) return initialNavigation.collapsed;
        try {
            return localStorage.getItem("runwield:owner:sidebar-collapsed") === "true";
        } catch {
            return false;
        }
    });
    const desktopCollapsed = useRef(initialNavigation?.collapsed || false);
    const [sidebarWidth, setSidebarWidth] = useState(() => {
        try {
            return Math.max(220, Math.min(480, Number(localStorage.getItem("runwield:owner:sidebar-width")) || 280));
        } catch {
            return 280;
        }
    });
    function resizeSidebar(width: number) {
        const next = Math.max(220, Math.min(480, width));
        setSidebarWidth(next);
        try {
            localStorage.setItem("runwield:owner:sidebar-width", String(next));
        } catch {
            /* Optional preference. */
        }
    }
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
    const [planTitle, setPlanTitle] = useState("");
    const [planHeaderTarget, setPlanHeaderTarget] = useState<HTMLDivElement | null>(null);
    const [codeReview, setCodeReview] = useState<CodeReviewAddress | null>(null);
    const [review, setReview] = useState<PlanReviewAddress | null>(null);
    const [contextOpen, setContextOpen] = useState(false);
    const [contextTabsTarget, setContextTabsTarget] = useState<HTMLDivElement | null>(null);
    const [contextNarrow, setContextNarrow] = useState(() =>
        Boolean(globalThis.matchMedia?.("(max-width: 900px)").matches),
    );
    useEffect(() => {
        const media = globalThis.matchMedia?.("(max-width: 900px)");
        if (!media) return;
        const sync = () => setContextNarrow(media.matches);
        media.addEventListener("change", sync);
        return () => media.removeEventListener("change", sync);
    }, []);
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
            } else {
                if (!view?.project) {
                    const enabled = rows.filter((row) => row.enabled);
                    const target =
                        enabled.find((row) => row.projectId === (planProject || settings || selectedProject.current)) ||
                        (enabled.length === 1 ? enabled[0] : undefined);
                    if (!target) {
                        setSelected(false);
                        setSettings(null);
                        setPlanProject("");
                        if (narrow) collapse(true);
                        return;
                    }
                    await projects.openProject({ projectId: target.projectId });
                    selectedProject.current = target.projectId;
                    setExpandedProjects((old) => (old.includes(target.projectId) ? old : [...old, target.projectId]));
                }
                await sessions.create();
            }
            const activeProject = selectedProject.current;
            if (activeProject)
                setExpandedProjects((old) => (old.includes(activeProject) ? old : [...old, activeProject]));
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
        if (planProject !== projectId) setPlanTitle("");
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
    const planOwner = rows.find((row) => row.projectId === planProject);
    const planProjectLabel = planOwner?.displayName || planOwner?.rootLabel || "Project";
    const showSession = selected && !settings && !planProject;
    const sessionName = view?.sessionInfo?.name;
    const surfaceTitle = planProject
        ? planTitle || `${planProjectLabel} · Plans`
        : settings
          ? "Project settings"
          : showSession
            ? view?.title || (typeof sessionName === "string" ? sessionName : "") || "New Session"
            : "Projects";
    const runtimeInterrupted = workbench && view?.connection === "disconnected";
    const connectionStatus =
        !runtimeInterrupted && view?.connection !== "ready" ? view?.error || "Connecting to runtime…" : "";
    return (
        <>
            <div
                className={`project-workbench workspace-shell workspace-shell-with-sidebar${collapsed ? " workspace-sidebar-collapsed" : narrow ? " workspace-sidebar-overlay-open" : ""}`}
                style={{ "--rw-workspace-sidebar-width": `${sidebarWidth}px` } as CSSProperties}
                inert={!!review || !!codeReview}
            >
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
                    width={sidebarWidth}
                    onResize={resizeSidebar}
                    onCollapse={() => collapse(true)}
                    panelRef={panel}
                    onOpen={(projectId, sessionId) => void navigate(projectId, sessionId)}
                    onPlans={plans ? showPlans : undefined}
                    onSettings={(projectId) => {
                        setPlanProject("");
                        setSettings(projectId);
                        setTab("general");
                        if (narrow) collapse(true);
                    }}
                    onNew={() => void navigate()}
                    onProjects={() => {
                        setSelected(false);
                        setSettings(null);
                        setPlanProject("");
                        if (narrow) collapse(true);
                    }}
                    onLogo={() => {
                        if (narrow) collapse(true);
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
                <div
                    className="workspace-main-shell"
                    inert={narrow && !collapsed}
                    onKeyDown={(event) => {
                        if (event.key !== "Escape" || !showSession || !contextOpen || !contextNarrow) return;
                        event.stopPropagation();
                        setContextOpen(false);
                        contextTabsTarget?.querySelector("button")?.focus();
                    }}
                >
                    <header className="workspace-main-header workspace-main-surface-header">
                        <div className="workspace-main-header-left">
                            {collapsed && (
                                <button
                                    type="button"
                                    className="rw-icon-button workspace-sidebar-restore"
                                    ref={toggle}
                                    aria-expanded={false}
                                    aria-controls="workspace-sidebar"
                                    aria-label="Show sidebar"
                                    onClick={() => collapse(false)}
                                >
                                    <RunWieldPanelIcon side="left" />
                                </button>
                            )}
                            {settings && (
                                <button
                                    type="button"
                                    className="secondary-action workspace-settings-back"
                                    onClick={() => {
                                        setSettings(null);
                                        setSelected(false);
                                    }}
                                >
                                    Back to Projects
                                </button>
                            )}
                            <strong className="workspace-main-session-name" title={surfaceTitle}>
                                {surfaceTitle}
                            </strong>
                        </div>
                        {planProject && !planTitle && (
                            <div className="desktop-plan-board-header" ref={setPlanHeaderTarget} />
                        )}
                        {/* Code Review puts its actions in its own header while it is open. */}
                        <div
                            className="workspace-main-header-actions"
                            data-workspace-header-actions={codeReview ? undefined : ""}
                        >
                            {showSession && view?.planReview && plans && (
                                <button
                                    type="button"
                                    className="primary-action"
                                    onClick={() => void openReview(view.planReview!)}
                                >
                                    Review Plan
                                </button>
                            )}
                            {showSession &&
                                view?.codeReview &&
                                codeReviews &&
                                (view.codeReviewAvailable ? (
                                    <button
                                        type="button"
                                        className="primary-action"
                                        onClick={() => void openCodeReview(view.codeReview!)}
                                    >
                                        Review Code
                                    </button>
                                ) : (
                                    <span role="status">Code Review needs a newer runtime</span>
                                ))}
                            {!showSession && !planProject && (
                                <button
                                    type="button"
                                    className="secondary-action"
                                    disabled={pending || view?.connection !== "ready"}
                                    onClick={() => void action(refresh)}
                                >
                                    Refresh Projects
                                </button>
                            )}
                            {showSession && (
                                <div
                                    className="session-context-header"
                                    data-expanded={contextOpen}
                                    ref={setContextTabsTarget}
                                >
                                    <RunWieldPanelToggle
                                        side="right"
                                        label="Session sidebar"
                                        controls="session-context-sidebar"
                                        collapsed={!contextOpen}
                                        onClick={() => setContextOpen(!contextOpen)}
                                    />
                                </div>
                            )}
                        </div>
                    </header>
                    {runtimeInterrupted && (
                        <div role="alert" className="session-client-error runtime-interruption">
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
                    <section
                        className="workspace-settings-content"
                        hidden={Boolean(planProject) || (selected && !settings)}
                        aria-label={project ? "Project settings" : "Projects"}
                    >
                        <header className="workspace-settings-intro">
                            <h1>{project ? project.displayName || project.rootLabel : "Projects"}</h1>
                            <p>{project ? project.rootLabel : "Link a Project or manage an existing one."}</p>
                            {project && projectStatus(project) && (
                                <span className="badge">{projectStatus(project)}</span>
                            )}
                        </header>
                        {error && <p role="alert">{error}</p>}
                        {(pending || status || connectionStatus) && (
                            <p role="status">{pending ? "Working…" : status || connectionStatus}</p>
                        )}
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
                                                    <section className="owner-card project-settings-card">
                                                        <h2>Project root</h2>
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
                                                    </section>
                                                    <section className="owner-card project-settings-card">
                                                        <h2>Maintenance</h2>
                                                        <div className="workspace-settings-actions">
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
                                                                className="danger-action"
                                                                disabled={pending}
                                                                onClick={() => setRemoving(true)}
                                                            >
                                                                Remove
                                                            </button>
                                                        </div>
                                                        {!project.enabled &&
                                                            project.healthEvidence.map((text) => (
                                                                <p key={text}>{text}</p>
                                                            ))}
                                                    </section>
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
                                                    onOpen={(projectId, sessionId) =>
                                                        void navigate(projectId, sessionId)
                                                    }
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
                                <section className="owner-card project-link-card">
                                    <h2>Link a Project</h2>
                                    {!linking && (
                                        <div className="workspace-settings-actions">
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
                                        </div>
                                    )}
                                    {linking && (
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
                                    )}
                                </section>
                                {!rows.length && (
                                    <p className="muted">No Projects linked. Open a folder to get started.</p>
                                )}
                                <ul className="project-list project-list-panel" aria-label="Linked Projects">
                                    {rows.map((row) => (
                                        <li className="project-list-row" key={row.projectId}>
                                            <span>
                                                <strong>{row.displayName || row.rootLabel}</strong>
                                                <small>{row.rootLabel}</small>
                                                {projectStatus(row) && (
                                                    <small className="badge">{projectStatus(row)}</small>
                                                )}
                                            </span>
                                            <div className="workspace-settings-actions">
                                                <button
                                                    type="button"
                                                    className="primary-action"
                                                    disabled={pending || !row.enabled}
                                                    onClick={() => void navigate(row.projectId)}
                                                >
                                                    Open
                                                </button>
                                                {plans && (
                                                    <button
                                                        type="button"
                                                        className="secondary-action"
                                                        disabled={!row.enabled}
                                                        onClick={() => showPlans(row.projectId)}
                                                    >
                                                        Plans
                                                    </button>
                                                )}
                                                <button
                                                    type="button"
                                                    className="secondary-action"
                                                    disabled={pending}
                                                    onClick={() => {
                                                        setTab("general");
                                                        setSettings(row.projectId);
                                                    }}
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
                    {plans && planProject && (
                        <PlanWorkbench
                            key={planProject}
                            projectId={planProject}
                            projectLabel={planProjectLabel}
                            onTitleChange={setPlanTitle}
                            headerTarget={planHeaderTarget}
                            plans={plans}
                            workflow={workflow}
                            workflowVisible={!review && !codeReview}
                            projects={projects}
                            ready={view?.connection === "ready" && !restartingRuntime}
                            connectionId={view?.connectionId || ""}
                            reviewEpoch={reviewEpoch}
                            openSession={(sessionId) => void navigate(planProject, sessionId)}
                            openReview={(address) => void openReview(address)}
                            openCodeReview={codeReviews ? (address) => void openCodeReview(address) : undefined}
                        />
                    )}
                    <div className="project-session" hidden={!selected || Boolean(settings) || Boolean(planProject)}>
                        <SessionClientSurface
                            workbench={workbench}
                            client={sessions}
                            projects={projects}
                            visible={showSession}
                            contextOpen={contextOpen}
                            contextOverlay={contextOpen && contextNarrow}
                            contextTabsTarget={contextTabsTarget}
                            onReviewPlan={
                                view?.planReview && plans ? () => void openReview(view.planReview!) : undefined
                            }
                            reopenPlanReview={
                                plans
                                    ? async (sessionId) => {
                                          const projectId = view?.bindings?.find(
                                              (binding) => binding.sessionId === view.sessionId,
                                          )?.projectId;
                                          if (!projectId)
                                              throw new Error(
                                                  "Open the saved Session from its Project to review its Plan.",
                                              );
                                          await projects.readProject?.({ projectId });
                                          const opened = await plans.reopenReview({
                                              projectId,
                                              sessionId,
                                              requestId: crypto.randomUUID(),
                                          });
                                          if (opened.kind === "review") {
                                              const { planId, sessionId, operationId, interactionId } = opened;
                                              setReview({ projectId, planId, sessionId, operationId, interactionId });
                                          }
                                      }
                                    : undefined
                            }
                        />
                    </div>
                </div>
            </div>
            {codeReviews && codeReview && (
                <CodeReviewWorkbench
                    client={codeReviews}
                    address={codeReview}
                    available={view?.codeReviewAvailable === true}
                    connected={view?.connection === "ready"}
                    connectionId={view?.connectionId || ""}
                    onReturn={returnFromCodeReview}
                    onFinish={returnFromCodeReview}
                />
            )}
            {plans && review && (
                <PlanReviewWorkbench
                    plans={plans}
                    address={review}
                    connected={view?.connection === "ready"}
                    onReturn={() => {
                        setReview(null);
                        setReviewEpoch((epoch) => epoch + 1);
                    }}
                    onFinish={() => {
                        setReview(null);
                        void navigate(review.projectId, review.sessionId);
                    }}
                />
            )}
        </>
    );
}
