import { useEffect, useRef, useState } from "react";
import type { RefObject } from "react";
import type { WorkspaceSavedSessionClient, SessionClientView } from "../client/session-client.ts";
import type {
    WorkspaceProjectView,
    WorkspaceProjectContext,
    WorkspaceSavedSession,
} from "@runwield/acp/workspace-contract";
import { RunWieldButton, RunWieldPanelToggle } from "@runwield/design-system/components/react/RunWieldPrimitives";
import { SavedSessionRows } from "../components/SavedSessionRows.tsx";

const liveStatus: Partial<Record<SessionClientView["phase"], string>> = {
    streaming: "Working",
    awaiting_answer: "Answer needed",
    canceling: "Stopping…",
    interrupted: "Interrupted",
};

export interface ProjectSessionListProps {
    client: WorkspaceSavedSessionClient;
    project: WorkspaceProjectView;
    view: SessionClientView | null;
    archived?: boolean;
    refreshKey: string;
    onOpen: (projectId: string, sessionId: string) => void;
    onChanged: () => void;
    onRefreshProjects?: () => void;
}
/** Each list owns its read context, request lifecycle and cursor. Reading never selects a Project. */
export function ProjectSessionList({
    client,
    project,
    view,
    archived = false,
    refreshKey,
    onOpen,
    onChanged,
    onRefreshProjects,
}: ProjectSessionListProps) {
    const [rows, setRows] = useState<WorkspaceSavedSession[]>([]);
    const [context, setContext] = useState<WorkspaceProjectContext | null>(null);
    const [cursor, setCursor] = useState<string | null>(null);
    const [pages, setPages] = useState<(string | undefined)[]>([undefined]);
    const [page, setPage] = useState(0);
    const [pending, setPending] = useState(false);
    const [error, setError] = useState("");
    const [actionErrors, setActionErrors] = useState<Record<string, string>>({});
    const [acting, setActing] = useState<string[]>([]);
    const sequence = useRef(0);
    const busy = useRef(new Set<string>());
    async function load(nextCursor?: string, append = false) {
        const request = ++sequence.current;
        setPending(true);
        setError("");
        try {
            const admitted = await client.readProject({ projectId: project.projectId });
            const result = await client.listSessions({
                context: admitted.context,
                archiveState: archived ? "archived" : "active",
                limit: 5,
                ...(nextCursor ? { cursor: nextCursor } : {}),
            });
            if (request !== sequence.current) return;
            setContext(admitted.context);
            setRows((old) => [
                ...new Map([...(append ? old : []), ...result.sessions].map((row) => [row.sessionId, row])).values(),
            ]);
            setCursor(result.nextCursor);
        } catch (caught) {
            if (request === sequence.current)
                setError(caught instanceof Error ? caught.message : "Sessions failed to load.");
        } finally {
            if (request === sequence.current) setPending(false);
        }
    }
    useEffect(() => {
        setPage(0);
        setPages([undefined]);
        if (project.enabled) void load();
        else {
            setRows([]);
            setError("");
        }
        return () => {
            sequence.current++;
        };
    }, [project.projectId, project.enabled, project.healthStatus, archived, refreshKey]);
    async function changeArchive(row: WorkspaceSavedSession) {
        if (!context || busy.current.has(row.sessionId)) return;
        busy.current.add(row.sessionId);
        setActing([...busy.current]);
        setActionErrors((old) => ({ ...old, [row.sessionId]: "" }));
        try {
            const request = { context, sessionId: row.sessionId };
            if (row.archivedAt) await client.unarchive(request);
            else await client.archive(request);
            onChanged();
        } catch (caught) {
            setActionErrors((old) => ({
                ...old,
                [row.sessionId]: `${caught instanceof Error ? caught.message : "Archive action failed."} Try again.`,
            }));
        } finally {
            busy.current.delete(row.sessionId);
            setActing([...busy.current]);
        }
    }
    const bindings = new Map(
        view?.bindings
            ?.filter((binding) => binding.projectId === project.projectId)
            .map((binding) => [binding.durableSessionId, binding]),
    );
    const unsavedBindings = view?.bindings?.filter(
        (binding) =>
            binding.projectId === project.projectId && !binding.durableSessionId && binding.phase !== "loading",
    );
    const unsaved =
        unsavedBindings?.find((binding) => binding.sessionId === view?.sessionId) || unsavedBindings?.at(-1);
    const unsavedSelected = Boolean(unsaved && unsaved.sessionId === view?.sessionId);
    return (
        <section
            className="project-recent"
            aria-label={`${project.displayName || project.rootLabel} ${archived ? "archived" : "recent"} Sessions`}
            aria-busy={pending}
        >
            {!project.enabled ? (
                <p className="muted">
                    Project unavailable <RunWieldButton onClick={onRefreshProjects || onChanged}>Retry</RunWieldButton>
                </p>
            ) : (
                <>
                    {!archived && unsaved && (
                        <button
                            type="button"
                            className={`workspace-sidebar-session${unsavedSelected ? " active" : ""}`}
                            aria-current={unsavedSelected ? "page" : undefined}
                            onClick={() => onOpen(project.projectId, unsaved.sessionId)}
                        >
                            <span>New Session</span>
                        </button>
                    )}
                    <SavedSessionRows
                        sidebar={!archived}
                        rows={rows.map((row) => ({
                            id: row.sessionId,
                            title: row.title,
                            archived: Boolean(row.archivedAt),
                            pending: acting.includes(row.sessionId),
                            error: actionErrors[row.sessionId] || "",
                            state: liveStatus[bindings.get(row.sessionId)?.phase || "idle"],
                        }))}
                        selectedId={view?.project === context?.canonicalRoot ? view?.durableSessionId : ""}
                        onOpen={(id) => onOpen(project.projectId, id)}
                        onArchive={(id) => {
                            const row = rows.find((item) => item.sessionId === id);
                            if (row) void changeArchive(row);
                        }}
                    />
                    {error && (
                        <p role="alert">
                            {error}{" "}
                            <RunWieldButton
                                disabled={pending}
                                onClick={() => void load(archived ? pages[page] : undefined)}
                            >
                                Retry
                            </RunWieldButton>
                        </p>
                    )}
                    {!error && pending && <p role="status">Loading Sessions…</p>}
                    {!error && !pending && !rows.length && (archived || !unsaved) && (
                        <p className={archived ? "muted" : "workspace-sidebar-empty"}>
                            {archived ? "No archived Sessions" : "No saved Sessions"}
                        </p>
                    )}
                    {archived ? (
                        <div className="project-session-pages">
                            <RunWieldButton
                                disabled={pending || page === 0}
                                onClick={() => {
                                    setPage(page - 1);
                                    void load(pages[page - 1]);
                                }}
                            >
                                Previous
                            </RunWieldButton>
                            <RunWieldButton
                                disabled={pending || !cursor}
                                onClick={() => {
                                    setPages((old) => [...old.slice(0, page + 1), cursor!]);
                                    setPage(page + 1);
                                    void load(cursor!);
                                }}
                            >
                                Next 5
                            </RunWieldButton>
                        </div>
                    ) : (
                        cursor && (
                            <button
                                type="button"
                                className="workspace-sidebar-show-more"
                                disabled={pending}
                                onClick={() => void load(cursor!, true)}
                            >
                                Show more…
                            </button>
                        )
                    )}
                </>
            )}
        </section>
    );
}
interface ProjectSidebarProps {
    rows: WorkspaceProjectView[];
    client: WorkspaceSavedSessionClient | null;
    view: SessionClientView | null;
    refreshKey: string;
    onChanged: () => void;
    onRefreshProjects?: () => void;
    onOpen: (projectId: string, sessionId: string) => void;
    onPlans?: (projectId: string) => void;
    onSettings: (projectId: string) => void;
    onProjects: () => void;
    onNew: () => void;
    onLogo: () => void;
    expandedProjects?: string[];
    onExpandedProjects?: (projects: string[]) => void;
    collapsed: boolean;
    width?: number;
    onResize?: (width: number) => void;
    onCollapse: () => void;
    panelRef: RefObject<HTMLElement | null>;
}
function preference(key: string, fallback: string): string {
    try {
        return localStorage.getItem(key) || fallback;
    } catch {
        return fallback;
    }
}
export function ProjectSidebar({
    rows,
    client,
    view,
    refreshKey,
    onChanged,
    onOpen,
    onPlans,
    onSettings,
    onProjects,
    onNew,
    onLogo,
    collapsed,
    width = 280,
    onResize,
    expandedProjects,
    onExpandedProjects,
    onCollapse,
    panelRef,
    onRefreshProjects,
}: ProjectSidebarProps) {
    const [localExpanded, setLocalExpanded] = useState<string[]>(() => {
        if (expandedProjects) return expandedProjects;
        try {
            return JSON.parse(preference("runwield:desktop:expanded-projects", "[]")) as string[];
        } catch {
            return [];
        }
    });
    const expanded = expandedProjects || localExpanded;
    function setExpanded(update: (old: string[]) => string[]) {
        const next = update(expanded);
        if (onExpandedProjects) onExpandedProjects(next);
        else setLocalExpanded(next);
    }
    const drag = useRef<{ x: number; width: number } | null>(null);
    useEffect(() => {
        if (onExpandedProjects) return;
        try {
            localStorage.setItem("runwield:desktop:expanded-projects", JSON.stringify(expanded));
        } catch {
            /* Optional preference. */
        }
    }, [expanded]);
    return (
        <>
            <aside
                id="workspace-sidebar"
                className="workspace-sidebar"
                hidden={collapsed}
                ref={panelRef}
                aria-label="Workspace navigation"
                tabIndex={-1}
                onKeyDown={(event) => {
                    if ((event.target as HTMLElement).closest("dialog")) return;
                    if (event.key === "Escape") onCollapse();
                    if (event.key === "Tab" && globalThis.matchMedia?.("(max-width: 860px)").matches) {
                        const targets = [
                            ...event.currentTarget.querySelectorAll<HTMLElement>(
                                'button:not(:disabled), [tabindex="0"]',
                            ),
                        ].filter((target) => !target.closest("[hidden]"));
                        const first = targets[0],
                            last = targets.at(-1);
                        if (event.shiftKey && document.activeElement === first) {
                            event.preventDefault();
                            last?.focus();
                        } else if (!event.shiftKey && document.activeElement === last) {
                            event.preventDefault();
                            first?.focus();
                        }
                    }
                }}
            >
                <div className="workspace-sidebar-brand">
                    <button type="button" className="workspace-sidebar-brand-button" onClick={onLogo}>
                        <img src="./brand/logo.svg" alt="" />
                        <span>RunWield</span>
                    </button>
                    <RunWieldPanelToggle
                        side="left"
                        collapsed={false}
                        label="sidebar"
                        controls="workspace-sidebar"
                        onClick={onCollapse}
                    />
                </div>
                <button type="button" className="workspace-sidebar-new" onClick={onNew} aria-label="+ New Session">
                    <span className="workspace-sidebar-plus" aria-hidden="true">
                        +
                    </span>
                    <span>New Session</span>
                </button>
                <button
                    type="button"
                    className="workspace-sidebar-section-title"
                    aria-label="Projects"
                    onClick={onProjects}
                >
                    Projects
                </button>
                <nav className="workspace-sidebar-project-list" aria-label="Projects and Sessions">
                    {rows.map((project) => (
                        <section className="workspace-sidebar-project" key={project.projectId}>
                            <div className="workspace-sidebar-project-heading">
                                <button
                                    type="button"
                                    className="workspace-sidebar-project-toggle"
                                    aria-expanded={expanded.includes(project.projectId)}
                                    title={project.displayName || project.rootLabel}
                                    onClick={() =>
                                        setExpanded((old) =>
                                            old.includes(project.projectId)
                                                ? old.filter((id) => id !== project.projectId)
                                                : [...old, project.projectId],
                                        )
                                    }
                                >
                                    <svg
                                        className="workspace-sidebar-folder"
                                        aria-hidden="true"
                                        viewBox="0 0 16 16"
                                        fill="currentColor"
                                    >
                                        <path d="M5 2l7 6-7 6z" />
                                    </svg>
                                    <span className="workspace-sidebar-project-name">
                                        {project.displayName || project.rootLabel}
                                    </span>
                                </button>
                                <button
                                    type="button"
                                    className="workspace-sidebar-gear"
                                    aria-label={`${project.displayName || project.rootLabel} settings`}
                                    onClick={() => onSettings(project.projectId)}
                                >
                                    <svg
                                        aria-hidden="true"
                                        viewBox="0 0 24 24"
                                        width="16"
                                        height="16"
                                        fill="none"
                                        stroke="currentColor"
                                        strokeWidth="2"
                                        strokeLinecap="round"
                                        strokeLinejoin="round"
                                    >
                                        <path d="M10.325 4.317c.426-1.756 2.924-1.756 3.35 0a1.724 1.724 0 0 0 2.573 1.066c1.543-.94 3.31.826 2.37 2.37a1.724 1.724 0 0 0 1.065 2.572c1.756.426 1.756 2.924 0 3.35a1.724 1.724 0 0 0-1.066 2.573c.94 1.543-.826 3.31-2.37 2.37a1.724 1.724 0 0 0-2.572 1.065c-.426 1.756-2.924 1.756-3.35 0a1.724 1.724 0 0 0-2.573-1.066c-1.543.94-3.31-.826-2.37-2.37a1.724 1.724 0 0 0-1.065-2.572c-1.756-.426-1.756-2.924 0-3.35a1.724 1.724 0 0 0 1.066-2.573c-.94-1.543.826-3.31 2.37-2.37.996.608 2.296.07 2.572-1.065z" />
                                        <circle cx="12" cy="12" r="3" />
                                    </svg>
                                </button>
                            </div>
                            <div hidden={!expanded.includes(project.projectId)}>
                                {onPlans && project.enabled && (
                                    <div className="workspace-sidebar-project-links">
                                        <button type="button" onClick={() => onPlans(project.projectId)}>
                                            All Plans
                                        </button>
                                    </div>
                                )}
                                {client && (
                                    <ProjectSessionList
                                        client={client}
                                        project={project}
                                        view={view}
                                        refreshKey={refreshKey}
                                        onOpen={onOpen}
                                        onChanged={onChanged}
                                        onRefreshProjects={onRefreshProjects}
                                    />
                                )}
                            </div>
                        </section>
                    ))}
                </nav>
            </aside>
            {!collapsed && onResize && (
                <div
                    className="rw-panel-resize-handle workspace-sidebar-resizer"
                    role="separator"
                    aria-label="Sidebar width"
                    aria-orientation="vertical"
                    aria-valuemin={220}
                    aria-valuemax={480}
                    aria-valuenow={width}
                    tabIndex={0}
                    onKeyDown={(event) => {
                        if (["ArrowLeft", "ArrowRight"].includes(event.key)) {
                            event.preventDefault();
                            onResize(width + (event.key === "ArrowLeft" ? -20 : 20));
                        }
                    }}
                    onDoubleClick={() => onResize(280)}
                    onPointerDown={(event) => {
                        drag.current = { x: event.clientX, width };
                        event.currentTarget.setPointerCapture(event.pointerId);
                    }}
                    onPointerMove={(event) => {
                        if (drag.current) onResize(drag.current.width + event.clientX - drag.current.x);
                    }}
                    onPointerUp={() => {
                        drag.current = null;
                    }}
                    onPointerCancel={() => {
                        drag.current = null;
                    }}
                />
            )}
        </>
    );
}
