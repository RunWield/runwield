/** Project registration, saved Session files, device access, and request receipts. */

import {
    getOwnerCoordinationDatabaseEpoch,
    getOwnerCoordinationDatabasePath,
    OWNER_COORDINATION_DB_FILENAME,
    OWNER_COORDINATION_SCHEMA_VERSION,
    openOwnerCoordinationDatabase,
    type OpenOwnerDatabaseOptions,
} from "@runwield/resources/owner-database";
import { getHomeDir } from "@runwield/resources/home";
import { isAbsolute } from "node:path";
import { openLocalFileSessionStore, type LocalFileSessionStore } from "@runwield/session-runtime/persistence";
import { getRunWieldSessionsBaseDir } from "@runwield/session-runtime/persistence/host";
import { listDevices, revokeDevice, verifyDeviceCredential, verifyDeviceCsrf } from "./devices.ts";
import { openOwnerProjects, type OwnerProjects } from "./projects.ts";
import {
    approvePairingRequest,
    claimPairingRequest,
    createPairingRequest,
    getPairingRequestByProof,
} from "./pairing.ts";
import {
    createOrGetOperationReceipt,
    findOperationReceiptByRequest,
    getOperationReceipt,
    readOperationReceiptByRequest,
    updateOperationReceipt,
} from "./session-activations.ts";

export { getOwnerCoordinationDatabasePath, OWNER_COORDINATION_DB_FILENAME, OWNER_COORDINATION_SCHEMA_VERSION };
export { OWNER_CSRF_COOKIE, OWNER_DEVICE_COOKIE, OWNER_DEVICE_MAX_AGE_SECONDS } from "./devices.ts";
export {
    DirectoryConfirmationRequired,
    type OwnerProjects,
    type ProjectHealth,
    type ProjectRootEvidence,
    type RegisteredProject,
    type RegisterProjectOptions,
    type RelinkProjectOptions,
} from "./projects.ts";

export interface OpenOwnerCoordinationStoreOptions extends OpenOwnerDatabaseOptions {
    sessionBaseDir?: string;
}

export interface OwnerCoordinationStore extends LocalFileSessionStore {
    sessionStorageDirectory: string;
    projects: OwnerProjects;
    createPairingRequest: (
        options?: Parameters<typeof createPairingRequest>[1],
    ) => ReturnType<typeof createPairingRequest>;
    approvePairingRequest: (
        code: string,
        options?: Parameters<typeof approvePairingRequest>[2],
    ) => ReturnType<typeof approvePairingRequest>;
    getPairingRequestByProof: (
        proof: string,
        options?: Parameters<typeof getPairingRequestByProof>[2],
    ) => ReturnType<typeof getPairingRequestByProof>;
    claimPairingRequest: (
        proof: string,
        options?: Parameters<typeof claimPairingRequest>[2],
    ) => ReturnType<typeof claimPairingRequest>;
    listDevices: () => ReturnType<typeof listDevices>;
    verifyDeviceCredential: (
        credential: string,
        options?: Parameters<typeof verifyDeviceCredential>[2],
    ) => ReturnType<typeof verifyDeviceCredential>;
    verifyDeviceCsrf: (deviceId: string, csrf: string) => ReturnType<typeof verifyDeviceCsrf>;
    revokeDevice: (deviceId: string, options?: Parameters<typeof revokeDevice>[2]) => ReturnType<typeof revokeDevice>;
    getDatabaseEpoch: () => string | null;
    findOperationReceiptByRequest: (
        options: Parameters<typeof findOperationReceiptByRequest>[1],
    ) => ReturnType<typeof findOperationReceiptByRequest>;
    readOperationReceiptByRequest: (
        options: Parameters<typeof readOperationReceiptByRequest>[1],
    ) => ReturnType<typeof readOperationReceiptByRequest>;
    createOrGetOperationReceipt: (
        options: Parameters<typeof createOrGetOperationReceipt>[1],
    ) => ReturnType<typeof createOrGetOperationReceipt>;
    updateOperationReceipt: (
        operationId: string,
        updates: Parameters<typeof updateOperationReceipt>[2],
    ) => ReturnType<typeof updateOperationReceipt>;
    getOperationReceipt: (operationId: string) => ReturnType<typeof getOperationReceipt>;
}

/**
 * Open the public owner coordination store without exposing raw SQLite handles.
 * Internal migration tests and service modules may import database.ts directly;
 * adapters should consume this narrow method surface.
 */
export function openOwnerCoordinationStore(options: OpenOwnerCoordinationStoreOptions = {}): OwnerCoordinationStore {
    const executionAccountHome = getHomeDir();
    if (!isAbsolute(executionAccountHome)) throw new Error("An absolute execution account home is required.");
    const database = openOwnerCoordinationDatabase(options);
    let projects: ReturnType<typeof openOwnerProjects>;
    let sessionStore: LocalFileSessionStore;
    try {
        projects = openOwnerProjects(database);
        sessionStore = openLocalFileSessionStore({
            baseDir: options.sessionBaseDir || getRunWieldSessionsBaseDir(executionAccountHome),
        });
    } catch (error) {
        database.close();
        throw error;
    }
    const resolveSessionProject = (projectId: string) => {
        const direct = sessionStore.getSessionProjectById(projectId);
        if (direct) return direct;
        const workspaceProject = projects.get(projectId);
        if (workspaceProject?.status !== "active" || projects.getHealth(projectId).status !== "available") return null;
        return sessionStore.ensureRuntimeProject({ root: workspaceProject.currentRoot });
    };
    function withCanonicalReceiptProject<Receipt extends { projectId: string }>(
        receipt: Receipt | null,
    ): Receipt | null {
        if (!receipt) return null;
        const projectId = projects.projectIdForRowKey(receipt.projectId);
        return projectId && projectId !== receipt.projectId ? { ...receipt, projectId } : receipt;
    }
    function receiptProjectKeys(options: Parameters<typeof readOperationReceiptByRequest>[1]) {
        return options.projectId && !options.runwieldSessionId ? projects.projectRowKeys(options.projectId) : undefined;
    }
    return {
        path: database.path,
        sessionStorageDirectory: sessionStore.path,
        close: () => {
            try {
                sessionStore.close();
            } finally {
                database.close();
            }
        },
        projects,
        ensureRuntimeProject: (projectOptions) => sessionStore.ensureRuntimeProject(projectOptions),
        listSessionProjects: () => sessionStore.listSessionProjects(),
        getSessionProjectById: (projectId) => sessionStore.getSessionProjectById(projectId),
        listProjectRootEvidence: (projectId) =>
            sessionStore.getSessionProjectById(projectId)
                ? sessionStore.listProjectRootEvidence(projectId)
                : projects.listRootEvidence(projectId),
        requireSessionProjectRoot: (projectId) =>
            sessionStore.getSessionProjectById(projectId)
                ? sessionStore.requireSessionProjectRoot(projectId)
                : projects.requireActiveRoot(projectId),
        ensureSessionCatalogRecord: (locator) => {
            const project = resolveSessionProject(locator.projectId);
            if (!project) throw new Error("Session project is unavailable");
            return sessionStore.ensureSessionCatalogRecord({ ...locator, projectId: project.projectId });
        },
        findSessionByLocator: (locator) => sessionStore.findSessionByLocator(locator),
        getSessionById: (runwieldSessionId, projectId) => sessionStore.getSessionById(runwieldSessionId, projectId),
        readSessionManifest: (runwieldSessionId, projectId) =>
            sessionStore.readSessionManifest(runwieldSessionId, projectId),
        archiveSession: (runwieldSessionId, projectId) => {
            const project = projectId ? resolveSessionProject(projectId) : null;
            if (projectId && !project) throw new Error("Session project is unavailable");
            return sessionStore.archiveSession(runwieldSessionId, project?.projectId);
        },
        unarchiveSession: (runwieldSessionId, projectId) => {
            const project = projectId ? resolveSessionProject(projectId) : null;
            if (projectId && !project) throw new Error("Session project is unavailable");
            return sessionStore.unarchiveSession(runwieldSessionId, project?.projectId);
        },
        listProjectSessions: async (projectId, sessionOptions) => {
            if (sessionOptions?.catalog === false) return sessionStore.listProjectSessions(projectId, sessionOptions);
            const runtimeProject = resolveSessionProject(projectId);
            return runtimeProject
                ? await sessionStore.listProjectSessions(runtimeProject.projectId, sessionOptions)
                : {
                      sessions: [],
                      diagnostics: [],
                      page: 0,
                      pageSize: 30,
                      total: 0,
                      hasNext: false,
                      hasPrevious: false,
                  };
        },
        catalogProjectSessions: async (projectId, sessionOptions) => {
            const runtimeProject = resolveSessionProject(projectId);
            return runtimeProject
                ? await sessionStore.catalogProjectSessions(runtimeProject.projectId, sessionOptions)
                : { cataloged: [], diagnostics: [] };
        },
        listSessionTranscriptSegments: (runwieldSessionId) =>
            sessionStore.listSessionTranscriptSegments(runwieldSessionId),
        listSessionArtifacts: (runwieldSessionId, projectId) =>
            sessionStore.listSessionArtifacts(runwieldSessionId, projectId),
        listSessionPlanAssociations: (runwieldSessionId, projectId) =>
            sessionStore.listSessionPlanAssociations(runwieldSessionId, projectId),
        getLastPlanReview: (runwieldSessionId, projectId) =>
            sessionStore.getLastPlanReview(runwieldSessionId, projectId),
        getCurrentSessionSegment: (runwieldSessionId) => sessionStore.getCurrentSessionSegment(runwieldSessionId),
        appendSessionTranscriptSegment: (segment) => {
            const project = resolveSessionProject(segment.projectId);
            if (!project) throw new Error("Session project is unavailable");
            return sessionStore.appendSessionTranscriptSegment({ ...segment, projectId: project.projectId });
        },
        createPairingRequest: (pairingOptions) => createPairingRequest(database, pairingOptions),
        approvePairingRequest: (code, pairingOptions) => approvePairingRequest(database, code, pairingOptions),
        getPairingRequestByProof: (proof, pairingOptions) => getPairingRequestByProof(database, proof, pairingOptions),
        claimPairingRequest: (proof, pairingOptions) => claimPairingRequest(database, proof, pairingOptions),
        listDevices: () => listDevices(database),
        verifyDeviceCredential: (credential, deviceOptions) =>
            verifyDeviceCredential(database, credential, deviceOptions),
        verifyDeviceCsrf: (deviceId, csrf) => verifyDeviceCsrf(database, deviceId, csrf),
        revokeDevice: (deviceId, deviceOptions) => revokeDevice(database, deviceId, deviceOptions),
        getDatabaseEpoch: () => getOwnerCoordinationDatabaseEpoch(database.handle),
        readSessionTranscript: (transcript) => sessionStore.readSessionTranscript(transcript),
        appendSessionTranscript: (transcript, entries) => sessionStore.appendSessionTranscript(transcript, entries),
        rewriteSessionTranscript: (transcript, contents) => sessionStore.rewriteSessionTranscript(transcript, contents),
        registerSessionArtifact: (transcript, artifactOptions) =>
            sessionStore.registerSessionArtifact(transcript, artifactOptions),
        recordPlanAssociation: (transcript, entry) => sessionStore.recordPlanAssociation(transcript, entry),
        recordLastPlanReview: (transcript, review, previous) =>
            sessionStore.recordLastPlanReview(transcript, review, previous),
        findOperationReceiptByRequest: (operationOptions) => {
            const keys = receiptProjectKeys(operationOptions);
            if (keys?.length === 0) return null;
            return withCanonicalReceiptProject(findOperationReceiptByRequest(database, operationOptions, keys));
        },
        readOperationReceiptByRequest: (operationOptions) => {
            const keys = receiptProjectKeys(operationOptions);
            if (keys?.length === 0) return null;
            const receipt = withCanonicalReceiptProject(
                readOperationReceiptByRequest(database, operationOptions, keys),
            );
            return operationOptions.projectId && receipt?.projectId !== operationOptions.projectId ? null : receipt;
        },
        createOrGetOperationReceipt: (operationOptions) =>
            withCanonicalReceiptProject(createOrGetOperationReceipt(database, operationOptions))!,
        updateOperationReceipt: (operationId, updates) =>
            withCanonicalReceiptProject(updateOperationReceipt(database, operationId, updates)),
        getOperationReceipt: (operationId) => withCanonicalReceiptProject(getOperationReceipt(database, operationId)),
    };
}

export type {
    PairingRequestState,
    PairingRequest,
    PairingRequestClockOptions,
    CreatePairingRequestOptions,
    CreatedPairingRequest,
    ClaimPairingRequestOptions,
    ClaimedPairingRequest,
} from "./pairing.ts";

export type { OwnerCoordinationDatabase, OpenOwnerDatabaseOptions } from "./database.ts";
