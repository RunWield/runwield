import { parseProjectId, projects, type ProjectId, type ProjectRegistry } from "@runwield/projects";
import { requestWorkspaceSearchRefresh } from "@runwield/resources/workspace-search-refresh";
import { dirname, join } from "node:path";
import { readLocalHomeStore } from "./local-plan-owner.ts";
import { managedDocumentRoot } from "./managed-plan-client.ts";
import { managedPlanStoreActive } from "./managed-project-connection.ts";
import { createManagedProjectWorkRecord, listManagedWorkRecords } from "./managed-work-records.ts";
import { bindProjectPublicationCopies } from "./publication-input.ts";
import { hasRetainedCheckoutSource, validatedRetainedCheckoutSource } from "./retained-checkout.ts";
import type { ProjectPlanStoreOptions, ProjectWorkRecord, ProjectWorkRecords } from "./store.ts";
import { checkoutPlanIdentity } from "./project-store-binding.ts";
import {
    ownedWorkRecordFiles,
    requireOwnedWorkRecordFiles,
    workRecordFiles,
    workRecordOwnerLayout,
} from "./work-record-files.ts";
import { workRecords } from "./work-records.ts";

/** Open the collection operations and their Project access together. */
export function bindProjectPlanStoreCollections(projectId: ProjectId, options: ProjectPlanStoreOptions) {
    const { run, publicationCopies } = bindProjectPublicationCopies(projectId, options);
    const records: ProjectWorkRecords = {
        create: (input) =>
            run(async (cwd) => {
                if (managedPlanStoreActive()) return await createManagedProjectWorkRecord(cwd, input);
                const record = await requireOwnedWorkRecordFiles().workRecords.create(input);
                await requestWorkspaceSearchRefresh(cwd);
                return record;
            }),
        list: () => run((cwd) => projectWorkRecordReads(cwd).list(), "read"),
        read: (id) => run((cwd) => projectWorkRecordReads(cwd).read(id), "read"),
    };
    return { projectId, run, workRecords: records, publicationCopies };
}

/** Capture the explicit retained source and recheck it on each read. */
function retainedCheckoutWorkRecords(cwd: string): Pick<ProjectWorkRecords, "list" | "read"> | undefined {
    const retained = validatedRetainedCheckoutSource(cwd);
    if (!retained) return undefined;
    const access = () => {
        if (validatedRetainedCheckoutSource(cwd) !== retained)
            throw new Error("Work Record authority changed. Reopen the Project.");
        return projectWorkRecordReads(cwd);
    };
    return { list: () => access().list(), read: async (id) => await access().read(id) };
}

/** Route a passive read to the admitted owner or the explicit retained checkout. */
function projectWorkRecordReads(cwd: string): Pick<ProjectWorkRecords, "list" | "read"> {
    const homeOwner = projects.home.current();
    const retained = !homeOwner && hasRetainedCheckoutSource(cwd);
    if (managedPlanStoreActive()) {
        const list = async () => (await listManagedWorkRecords(cwd)).map(workRecords.documents.toProjectDocument);
        return {
            list,
            read: async (id) => workRecords.documents.findById(await list(), id),
        };
    }
    if (retained) return workRecordFiles.forCheckout(cwd).workRecords;
    if (homeOwner) return (ownedWorkRecordFiles() ?? workRecordFiles.forOwner(homeOwner)).workRecords;
    return requireOwnedWorkRecordFiles().workRecords;
}

function forCheckout(cwd: string): Pick<ProjectWorkRecords, "list" | "read"> {
    const retained = retainedCheckoutWorkRecords(cwd);
    if (retained) return retained;
    const identity = checkoutPlanIdentity(cwd);
    if (identity) return bindProjectPlanStoreCollections(identity.projectId, { admitted: identity }).workRecords;
    return { list: () => Promise.resolve([]), read: () => Promise.resolve(null) };
}

function forRegistration(reference: string, registry: ProjectRegistry): ProjectWorkRecords {
    const projectId = parseProjectId(reference);
    if (!projectId) throw new Error("Project not found.");
    return bindProjectPlanStoreCollections(projectId, { registry }).workRecords;
}

function displayPath(cwd: string, record: ProjectWorkRecord): string {
    if (validatedRetainedCheckoutSource(cwd)) return record.relativePath;
    if (managedPlanStoreActive()) return join(dirname(managedDocumentRoot(cwd)), record.relativePath);
    const owner = workRecordOwnerLayout();
    return owner ? join(owner.root, record.relativePath) : record.relativePath;
}

async function withReadScope<T>(cwd: string, read: () => Promise<T>, empty: () => T | Promise<T>): Promise<T> {
    if (managedPlanStoreActive()) return await read();
    return await readLocalHomeStore(cwd, read, empty);
}

/** Resolve Work Record access at checkout and registration boundaries. */
export const workRecordCollections = {
    /** Open passive reads at a checkout without registering a Project. */
    forCheckout,
    /** Bind the registered Project’s collection to its active owner. */
    forRegistration,
    /** Resolve a display path in the current owner scope. */
    displayPath,
    /** Keep a passive read and path projection under the same owner. */
    withReadScope,
} as const;
