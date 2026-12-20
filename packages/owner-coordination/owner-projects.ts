import { parseProjectId, projects } from "@runwield/projects";
import type { OwnerProjects, ProjectHealth, RegisteredProject } from "./index.ts";
import { realpathSync } from "node:fs";
/** @module ui/workspace/server/owner-projects */

import { basename, resolve } from "node:path";

export interface OwnerProjectStore {
    projects: Pick<OwnerProjects, "list" | "getHealth" | "requireActiveRoot" | "get">;
}

export interface OwnerProjectSession {
    projectId?: string;
    transcriptCwd: string;
}

export type OwnerProjectView = Omit<ReturnType<typeof serializeOwnerProject>, "projectId"> & { projectId: string };

export function sanitizeRootLabel(root: string | undefined) {
    const base = basename(String(root || ""));
    return base || "registered Project";
}

function sanitizeHealthEvidence(evidence: string) {
    const text = String(evidence || "");
    if (/resolves to .*expected /.test(text)) {
        return "Registered root resolves somewhere unexpected; relink this Project root.";
    }
    if (/[/\\]|[A-Za-z]:/.test(text)) return "Project health check reported a local filesystem issue.";
    return text;
}

export function serializeOwnerProject(project: RegisteredProject, health: ProjectHealth) {
    return {
        projectId: project.projectId,
        displayName: project.displayName,
        rootLabel: sanitizeRootLabel(project.registeredRoot || project.currentRoot),
        status: project.status,
        healthStatus: health.status,
        healthEvidence: health.evidence.map(sanitizeHealthEvidence),
    };
}

export function listOwnerProjects(store: { projects: Pick<OwnerProjects, "list" | "getHealth"> }) {
    return store.projects
        .list()
        .map((project) => serializeOwnerProject(project, store.projects.getHealth(project.projectId)));
}

export function requireOwnerProjectRoot(
    store: { projects: Pick<OwnerProjects, "requireActiveRoot"> },
    projectId: string,
) {
    return store.projects.requireActiveRoot(projectId);
}

/**
 * Some Session records only have the transcript's checkout path.
 */
export function sessionBelongsToOwnerProject(
    store: { projects: Pick<OwnerProjects, "get"> },
    session: OwnerProjectSession,
    projectId: string,
) {
    const project = store.projects.get(projectId);
    if (!project) return false;
    if (session.projectId) return session.projectId === project.projectId;
    try {
        return (
            resolve(realpathSync.native(session.transcriptCwd)) === resolve(realpathSync.native(project.currentRoot))
        );
    } catch {
        return resolve(session.transcriptCwd) === resolve(project.currentRoot);
    }
}

export function openWorkspaceProject(cwd: string) {
    const project = projects.inspect(cwd);
    if (!project) throw new Error("Project not found.");
    return project;
}

export function openRegisteredWorkspaceProject(projectId: string, registry: Pick<OwnerProjects, "requireActiveRoot">) {
    const id = parseProjectId(projectId);
    if (!id) throw new Error("Project not found.");
    const project = openWorkspaceProject(registry.requireActiveRoot(id));
    if (project.id !== id) throw new Error("Project not found.");
    return project;
}
