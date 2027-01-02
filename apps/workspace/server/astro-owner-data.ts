import { devDeliveryArtifact } from "./dev-delivery-fixture.ts";
/** @module ui/workspace/server/astro-owner-data */

import {
    DEV_OWNER_PROJECT,
    DEV_OWNER_WORKFLOW_PLAN,
    devOwnerPlanProgress,
    devOwnerProjects,
    devPlanCatalogVariant,
} from "./dev-owner-fixtures.ts";
import { currentWorkspaceCwd } from "./cwd.ts";
import {
    listOwnerProjects,
    requireOwnerProjectRoot,
    sessionBelongsToOwnerProject,
    type OwnerProjectView,
} from "./owner-projects.ts";
import {
    loadCanonicalBoard,
    loadCanonicalRegisteredProjectBoard,
    loadCanonicalRegisteredWorkspaceDetail,
    loadCanonicalWorkspaceDetail,
    loadDevPlanCatalogBoard,
} from "./astro-canonical-data.ts";
import { isAstroDevelopmentMode } from "@runwield/browser-review/server/astro-dev-mode";

import type { OwnerCoordinationStore } from "@runwield/owner-coordination";
import type { LoadedSessionArtifact } from "@runwield/session-runtime/read-session-artifact";
import type { createWorkspaceSessionContinuationService } from "./session-continuation.ts";
import type { WorkspacePlanDetailOptions } from "./plan-adapter.ts";

type OwnerPlanProgressLoader = (
    store: OwnerCoordinationStore,
    options: Parameters<typeof import("./owner-plan-progress.ts").loadOwnerPlanProgress>[1],
) => ReturnType<typeof import("./owner-plan-progress.ts").loadOwnerPlanProgress>;

type SessionContinuation = ReturnType<typeof createWorkspaceSessionContinuationService>;
type ProjectArtifactsModule = typeof import("./project-artifacts.ts");
type ProjectArtifactsImporter = (specifier: string) => Promise<ProjectArtifactsModule>;

interface WorkspaceArtifactModules {
    project: Promise<ProjectArtifactsModule>;
    session: Promise<typeof import("@runwield/session-runtime/read-session-artifact")>;
}

interface OwnerWorkspaceGlobals {
    [OWNER_WORKSPACE_STORE_KEY]?: OwnerCoordinationStore | null;
    [OWNER_WORKSPACE_SESSION_CONTINUATION_KEY]?: SessionContinuation | null;
    [PROJECT_ARTIFACTS_MODULE_KEY]?: WorkspaceArtifactModules;
}

type OwnerWorkspaceRuntime = typeof globalThis & OwnerWorkspaceGlobals;

const BUNDLED_PLAN_ADAPTER_KEY = Symbol.for("runwield.workspace.plan-adapter-module");
const PROJECT_ARTIFACTS_MODULE_KEY = Symbol.for("runwield.workspace.project-artifacts-module");
// Production needs the bundled adapter; dev uses the canonical loader's direct
// TypeScript import so Vite bundles stay decoupled from runtime-only modules.
let bundledProjectArtifacts: Promise<ProjectArtifactsModule> | undefined;
if (!isAstroDevelopmentMode()) {
    if (!Reflect.has(globalThis, BUNDLED_PLAN_ADAPTER_KEY))
        Reflect.set(globalThis, BUNDLED_PLAN_ADAPTER_KEY, import("./plan-adapter.ts"));
}

export const OWNER_WORKSPACE_STORE_KEY = Symbol.for("runwield.workspace.owner-store");
export const OWNER_WORKSPACE_SESSION_CONTINUATION_KEY = Symbol.for("runwield.workspace.session-continuation");

export function setAstroOwnerWorkspaceStore(store: OwnerCoordinationStore | null) {
    (globalThis as OwnerWorkspaceRuntime)[OWNER_WORKSPACE_STORE_KEY] = store;
}

export function setAstroOwnerWorkspaceArtifactModules(modules: WorkspaceArtifactModules) {
    (globalThis as OwnerWorkspaceRuntime)[PROJECT_ARTIFACTS_MODULE_KEY] = modules;
}

export function setAstroOwnerWorkspaceSessionContinuation(sessionContinuation: SessionContinuation | null) {
    (globalThis as OwnerWorkspaceRuntime)[OWNER_WORKSPACE_SESSION_CONTINUATION_KEY] = sessionContinuation;
}

export function getAstroOwnerWorkspaceStore() {
    return (globalThis as OwnerWorkspaceRuntime)[OWNER_WORKSPACE_STORE_KEY] || null;
}

export function getAstroOwnerWorkspaceSessionContinuation() {
    return (globalThis as OwnerWorkspaceRuntime)[OWNER_WORKSPACE_SESSION_CONTINUATION_KEY] || null;
}

export async function loadOwnerProjects(): Promise<OwnerProjectView[]> {
    const store = getAstroOwnerWorkspaceStore();
    if (!store && isAstroDevelopmentMode()) return devOwnerProjects();
    if (!store) throw new Error("Owner Workspace store is not available.");
    return await listOwnerProjects(store);
}

export async function loadOwnerProjectBoard(projectId: string, cookie: string | null = null) {
    const store = getAstroOwnerWorkspaceStore();
    if (!store && isAstroDevelopmentMode()) {
        const variant = devPlanCatalogVariant(cookie);
        if (variant && projectId === DEV_OWNER_PROJECT.projectId) return await loadDevPlanCatalogBoard(variant);
        return await loadCanonicalBoard(currentWorkspaceCwd());
    }
    if (!store) throw new Error("Owner Workspace store is not available.");
    return await loadCanonicalRegisteredProjectBoard(projectId, store.projects);
}

export async function loadOwnerProjectPlanDetail(
    projectId: string,
    planId: string,
    options: WorkspacePlanDetailOptions = {},
) {
    const store = getAstroOwnerWorkspaceStore();
    if (!store && isAstroDevelopmentMode()) {
        return await loadCanonicalWorkspaceDetail(currentWorkspaceCwd(), planId, options);
    }
    if (!store) throw new Error("Owner Workspace store is not available.");
    return await loadCanonicalRegisteredWorkspaceDetail(projectId, store.projects, planId, options);
}

export async function loadOwnerProjectPlanProgress(
    projectId: string,
    planId: string,
    runwieldSessionId: string | null = null,
) {
    const store = getAstroOwnerWorkspaceStore();
    if (
        !store &&
        isAstroDevelopmentMode() &&
        projectId === DEV_OWNER_PROJECT.projectId &&
        planId === DEV_OWNER_WORKFLOW_PLAN.planId
    ) {
        return devOwnerPlanProgress();
    }
    if (!store) throw new Error("Owner Workspace store is not available.");
    const { loadOwnerPlanProgress } = await import("./owner-plan-progress.ts");
    return await (loadOwnerPlanProgress as OwnerPlanProgressLoader)(store, { projectId, planId, runwieldSessionId });
}

async function workspaceProjectArtifacts(): Promise<ProjectArtifactsModule> {
    if (isAstroDevelopmentMode())
        return await (Function("specifier", "return import(specifier)") as ProjectArtifactsImporter)(
            new URL("./project-artifacts.ts", import.meta.url).href,
        );
    const hostModules = (globalThis as OwnerWorkspaceRuntime)[PROJECT_ARTIFACTS_MODULE_KEY];
    return await (hostModules?.project ?? (bundledProjectArtifacts ??= import("./project-artifacts.ts")));
}

export async function loadOwnerProjectArtifact(projectId: string, artifactType: string, sourceId: string) {
    const store = getAstroOwnerWorkspaceStore();
    if (!store) throw new Error("Owner Workspace store is not available.");
    const root = requireOwnerProjectRoot(store, projectId);
    const module = await workspaceProjectArtifacts();
    return await module.readProjectArtifact(root, artifactType, sourceId, { projectId, registry: store.projects });
}

export async function loadOwnerSessionArtifact(
    projectId: string,
    runwieldSessionId: string,
    artifactId: string,
): Promise<LoadedSessionArtifact | (ReturnType<typeof devDeliveryArtifact> & { prototype?: undefined })> {
    const store = getAstroOwnerWorkspaceStore();
    if (
        !store &&
        isAstroDevelopmentMode() &&
        projectId === "dev-project" &&
        runwieldSessionId === "fix-plan-evidence"
    ) {
        return devDeliveryArtifact(artifactId);
    }
    if (!store) throw new Error("Owner Workspace store is not available.");
    const root = requireOwnerProjectRoot(store, projectId);
    const session = store.getSessionById(runwieldSessionId);
    if (!session || !sessionBelongsToOwnerProject(store, session, projectId)) throw new Error("Session not found.");
    const artifact = store
        .listSessionArtifacts(runwieldSessionId)
        .find((candidate) => candidate.artifactId === artifactId);
    if (!artifact) throw new Error("Session artifact not found.");
    const hostModules = (globalThis as OwnerWorkspaceRuntime)[PROJECT_ARTIFACTS_MODULE_KEY];
    const { readSessionArtifact } = await (hostModules?.session ??
        import("@runwield/session-runtime/read-session-artifact"));
    return await readSessionArtifact(root, artifact, { projectId, runwieldSessionId });
}
