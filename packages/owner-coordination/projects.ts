import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { statSync } from "node:fs";
import { basename, isAbsolute } from "node:path";
import { projects, type OpenProjectOptions, type ProjectId } from "@runwield/projects";
import type { SqliteRow } from "@runwield/resources/sqlite";
import type { OwnerCoordinationDatabase } from "./database.ts";

export interface RegisterProjectOptions extends OpenProjectOptions {
    root: string;
    displayName?: string;
    directoryConfirmation?: string;
}

export interface RelinkProjectOptions {
    displayName?: string;
    projectId: ProjectId;
    newRoot: string;
    directoryConfirmation?: string;
}

export interface RegisteredProject {
    projectId: ProjectId;
    displayName: string;
    registeredRoot: string;
    currentRoot: string;
    status: "active" | "inactive";
    createdAt: string;
    updatedAt: string;
    inactiveAt: string | null;
    restoredAt: string | null;
    relinkedAt: string | null;
}

export interface ProjectRootEvidence {
    enteredRoot: string;
    canonicalRoot: string;
    rootState: "current" | "historical";
    displayName: string;
}

export interface ProjectHealth {
    status: "available" | "missing" | "mismatch" | "unavailable";
    projectStatus: RegisteredProject["status"] | null;
    evidence: string[];
}

interface RegistrationRow extends SqliteRow {
    id: string;
    canonical_project_id: ProjectId | null;
    display_name: string;
    registered_root: string;
    current_root: string;
    lifecycle: "enabled" | "disabled" | "removed";
    created_at: string;
    updated_at: string;
    disabled_at: string | null;
    restored_at: string | null;
    relinked_at: string | null;
}

interface RootRow extends SqliteRow {
    entered_root: string;
    canonical_root: string;
    root_state: ProjectRootEvidence["rootState"];
    display_name: string;
}

const directoryConfirmationKey = randomBytes(32);

export class DirectoryConfirmationRequired extends Error {
    readonly code = "directory_confirmation_required";

    constructor(readonly confirmation: string) {
        super(projects.directory.warning);
        this.name = "DirectoryConfirmationRequired";
    }
}

function inspectDirectory(root: string, operation: string, confirmation: string | undefined) {
    if (!root.trim()) throw new Error("Project root is required.");
    if (!isAbsolute(root)) throw new Error("Project root must be an absolute path.");
    const inspection = projects.directory.inspect(root);
    const projectRoot = projects.primaryRoot(inspection.canonicalRoot);
    if (
        inspection.classified ||
        (projectRoot !== inspection.canonicalRoot && projects.directory.inspect(projectRoot).classified)
    ) {
        const token = createHmac("sha256", directoryConfirmationKey)
            .update(JSON.stringify([operation, inspection.enteredRoot, inspection.canonicalRoot, projectRoot]))
            .digest("base64url");
        if (token !== confirmation) throw new DirectoryConfirmationRequired(token);
    }
    return inspection;
}

function projectIdFromRow(row: RegistrationRow) {
    return row.canonical_project_id ?? row.id;
}

function registeredProject(row: RegistrationRow): RegisteredProject {
    return {
        projectId: projectIdFromRow(row),
        displayName: row.display_name,
        registeredRoot: row.registered_root,
        currentRoot: row.current_root,
        status: row.lifecycle === "enabled" ? "active" : "inactive",
        createdAt: row.created_at,
        updatedAt: row.updated_at,
        inactiveAt: row.disabled_at,
        restoredAt: row.restored_at,
        relinkedAt: row.relinked_at,
    };
}

export function openOwnerProjects(database: OwnerCoordinationDatabase) {
    const db = database.handle;
    const rowsForProject = db.prepare(`SELECT * FROM projects
        WHERE COALESCE(canonical_project_id, id) = ? ORDER BY lifecycle = 'removed', created_at, id`);
    const rowByKey = db.prepare("SELECT * FROM projects WHERE id = ?");

    function rows(projectId: ProjectId) {
        return rowsForProject.all(projectId) as RegistrationRow[];
    }

    function get(projectId: ProjectId) {
        const row = rows(projectId)[0];
        return row && row.lifecycle !== "removed" ? registeredProject(row) : null;
    }

    function requireRegistration(projectId: ProjectId) {
        const row = rows(projectId)[0];
        if (!row || row.lifecycle === "removed") throw new Error("Project not found.");
        return row;
    }

    function saveRoot(rowKey: string, enteredRoot: string, root: string, displayName: string, now: string) {
        db.prepare(
            `UPDATE project_roots SET root_state = 'historical', ended_at = ?
            WHERE project_id = ? AND root_state = 'current' AND entered_root != ?`,
        ).run(now, rowKey, enteredRoot);
        db.prepare(
            `INSERT INTO project_roots(id, project_id, entered_root, canonical_root, root_state, created_at, display_name)
            VALUES (?, ?, ?, ?, 'current', ?, ?)
            ON CONFLICT(project_id, entered_root) DO UPDATE SET canonical_root = excluded.canonical_root,
                root_state = 'current', ended_at = NULL, display_name = excluded.display_name`,
        ).run(randomUUID(), rowKey, enteredRoot, root, now, displayName);
    }

    function getHealth(projectId: ProjectId): ProjectHealth {
        const registered = get(projectId);
        if (!registered)
            return { status: "unavailable", projectStatus: null, evidence: ["Project is no longer registered."] };
        const projectStatus = registered.status;
        try {
            if (!statSync(registered.registeredRoot).isDirectory()) {
                return { status: "missing", projectStatus, evidence: ["Registered root is no longer a folder."] };
            }
            const project = projects.inspect(registered.registeredRoot);
            if (project?.id !== projectId || project.root !== registered.currentRoot) {
                return {
                    status: "mismatch",
                    projectStatus,
                    evidence: ["Registered root no longer links to this Project. Relink the Project root."],
                };
            }
            return { status: "available", projectStatus, evidence: [] };
        } catch (error) {
            if (error instanceof Error && "code" in error && (error.code === "ENOENT" || error.code === "ENOTDIR")) {
                return {
                    status: "missing",
                    projectStatus,
                    evidence: ["Registered root is missing. Relink the Project root."],
                };
            }
            return { status: "unavailable", projectStatus, evidence: ["Registered root could not be checked."] };
        }
    }

    return {
        get,
        getHealth,
        list(): RegisteredProject[] {
            const registrations = new Map<ProjectId, RegisteredProject>();
            const activeRows = db
                .prepare(
                    `SELECT * FROM projects WHERE lifecycle != 'removed'
                ORDER BY created_at, id`,
                )
                .all() as RegistrationRow[];
            for (const row of activeRows) {
                const project = registeredProject(row);
                if (!registrations.has(project.projectId)) registrations.set(project.projectId, project);
            }
            return [...registrations.values()];
        },
        requireActiveRoot(projectId: ProjectId) {
            const row = requireRegistration(projectId);
            if (row.lifecycle !== "enabled") throw new Error("Project is inactive.");
            const health = getHealth(projectId);
            if (health.status !== "available") throw new Error(health.evidence[0]);
            return row.current_root;
        },
        listRootEvidence(projectId: ProjectId): ProjectRootEvidence[] {
            if (!get(projectId)) return [];
            const evidence = db
                .prepare(
                    `SELECT entered_root, canonical_root, root_state,
                    COALESCE(project_roots.display_name, projects.display_name) AS display_name
                FROM project_roots JOIN projects ON projects.id = project_roots.project_id
                WHERE COALESCE(projects.canonical_project_id, projects.id) = ?
                ORDER BY root_state, project_roots.created_at, project_roots.id`,
                )
                .all(projectId) as RootRow[];
            return evidence.map((row) => ({
                enteredRoot: row.entered_root,
                canonicalRoot: row.canonical_root,
                rootState: row.root_state,
                displayName: row.display_name,
            }));
        },
        register(options: RegisterProjectOptions) {
            const { enteredRoot } = inspectDirectory(options.root, "register", options.directoryConfirmation);
            const requestedName = options.displayName?.trim();
            return database.transaction(() => {
                const project = projects.openSync(enteredRoot, options);
                const previous = rows(project.id)[0];
                const now = new Date().toISOString();
                const displayName = requestedName || previous?.display_name || basename(project.root) || "Project";
                if (!previous) {
                    db.prepare(
                        `INSERT INTO projects(id, display_name, registered_root, current_root, lifecycle, created_at, updated_at)
                        VALUES (?, ?, ?, ?, 'enabled', ?, ?)`,
                    ).run(project.id, displayName, enteredRoot, project.root, now, now);
                } else if (
                    previous.lifecycle === "removed" ||
                    previous.registered_root !== enteredRoot ||
                    previous.current_root !== project.root ||
                    previous.display_name !== displayName
                ) {
                    db.prepare(
                        `UPDATE projects SET display_name = ?, registered_root = ?, current_root = ?, updated_at = ?,
                            lifecycle = CASE WHEN lifecycle = 'removed' THEN 'enabled' ELSE lifecycle END,
                            restored_at = CASE WHEN lifecycle = 'removed' THEN ? ELSE restored_at END,
                            disabled_at = CASE WHEN lifecycle = 'removed' THEN NULL ELSE disabled_at END,
                            removed_at = NULL WHERE id = ?`,
                    ).run(displayName, enteredRoot, project.root, now, now, previous.id);
                }
                saveRoot(previous?.id ?? project.id, enteredRoot, project.root, displayName, now);
                return get(project.id)!;
            });
        },
        relink({ projectId, newRoot, directoryConfirmation, displayName }: RelinkProjectOptions) {
            const { enteredRoot } = inspectDirectory(newRoot, `relink:${projectId}`, directoryConfirmation);
            return database.transaction(() => {
                const row = requireRegistration(projectId);
                const project = projects.relinkSync(projectId, enteredRoot);
                const name = displayName?.trim() || row.display_name;
                if (
                    row.registered_root === enteredRoot &&
                    row.current_root === project.root &&
                    name === row.display_name
                )
                    return registeredProject(row);
                const now = new Date().toISOString();
                db.prepare(
                    `UPDATE projects SET registered_root = ?, current_root = ?, display_name=?, updated_at = ?, relinked_at = ?
                    WHERE id = ?`,
                ).run(enteredRoot, project.root, name, now, now, row.id);
                saveRoot(row.id, enteredRoot, project.root, name, now);
                return get(projectId)!;
            });
        },
        setStatus(projectId: ProjectId, status: RegisteredProject["status"]) {
            if (status !== "active" && status !== "inactive") throw new Error("Invalid Project status.");
            return database.transaction(() => {
                const row = requireRegistration(projectId);
                const lifecycle = status === "active" ? "enabled" : "disabled";
                if (row.lifecycle === lifecycle) return registeredProject(row);
                const now = new Date().toISOString();
                db.prepare(
                    `UPDATE projects SET lifecycle = ?, updated_at = ?, disabled_at = ?,
                    restored_at = CASE WHEN ? = 'enabled' THEN ? ELSE restored_at END
                    WHERE COALESCE(canonical_project_id, id) = ? AND lifecycle != 'removed'`,
                ).run(lifecycle, now, status === "inactive" ? now : null, lifecycle, now, projectId);
                return get(projectId)!;
            });
        },
        remove(projectId: ProjectId) {
            const now = new Date().toISOString();
            db.prepare(
                `UPDATE projects SET lifecycle = 'removed', updated_at = ?, removed_at = ?
                WHERE COALESCE(canonical_project_id, id) = ? AND lifecycle != 'removed'`,
            ).run(now, now, projectId);
        },
        projectRowKeys(projectId: ProjectId) {
            return rows(projectId)
                .filter((row) => row.lifecycle !== "removed")
                .map((row) => row.id);
        },
        projectIdForRowKey(rowKey: string) {
            const row = rowByKey.get(rowKey) as RegistrationRow | undefined;
            return row && projectIdFromRow(row);
        },
    };
}

export type OwnerProjects = Omit<ReturnType<typeof openOwnerProjects>, "projectRowKeys" | "projectIdForRowKey">;
