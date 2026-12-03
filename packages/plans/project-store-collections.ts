import { projects, type ProjectId } from "@runwield/projects";
import { requestWorkspaceSearchRefresh } from "@runwield/resources/workspace-search-refresh";
import { managedPlanStoreActive } from "./managed-project-connection.ts";
import { readManagedPublication } from "./managed-publication.ts";
import { createManagedProjectWorkRecord, listManagedWorkRecords } from "./managed-work-records.ts";
import { readPlanPackagePublicationForCheckout } from "./package-storage.ts";
import { bindProjectPlanStore } from "./project-store-binding.ts";
import type { ProjectPublicationCopies } from "./publication-copies.ts";
import { hasRetainedCheckoutSource, validatedRetainedCheckoutSource } from "./retained-checkout.ts";
import type { ProjectPlanStoreOptions, ProjectWorkRecords } from "./store.ts";
import { ownedWorkRecordFiles, requireOwnedWorkRecordFiles, workRecordFiles } from "./work-record-files.ts";
import { workRecords } from "./work-records.ts";

/** Open the collection operations and their Project access together. */
export function bindProjectPlanStoreCollections(projectId: ProjectId, options: ProjectPlanStoreOptions) {
    const run = bindProjectPlanStore(projectId, options);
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
    const publicationCopies: ProjectPublicationCopies = {
        read: (reference) =>
            run(async (cwd) => {
                if (reference.projectId !== projectId)
                    throw new Error("Publication reference belongs to another Project.");
                const manifest = managedPlanStoreActive()
                    ? await readManagedPublication(cwd, reference)
                    : await readPlanPackagePublicationForCheckout(cwd, reference);
                return manifest.copies;
            }, "workflow-read"),
    };
    return { projectId, run, workRecords: records, publicationCopies };
}

/** Capture the explicit retained source and recheck it on each read. */
export function retainedCheckoutWorkRecords(cwd: string): Pick<ProjectWorkRecords, "list" | "read"> | undefined {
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
