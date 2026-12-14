import type { HostRecorderState } from "./validation-checkpoint.ts";
import { projects, type ProjectStoreIdentity } from "@runwield/projects";
import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomUUID } from "node:crypto";
import { basename, join } from "node:path";
import type { CreateProjectWorkRecord, ProjectWorkRecords } from "./store.ts";
import {
    canonicalFiles,
    canonicalFileName,
    type ListWorkRecordsOptions,
    type WriteWorkRecordOptions,
    CHECKOUT_RECORD_DIRECTORY,
} from "./work-records/canonical-files.ts";
import { creationReceipts, type WorkRecordCreationOperation } from "./work-records/creation-receipts.ts";
import {
    documents,
    isWorkRecordId,
    type ProjectWorkRecord,
    type GeneratedWorkRecordSections,
    type WorkRecordFrontMatter,
    type WorkRecordResource,
} from "./work-records/documents.ts";
import { validateWorkRecordCreation } from "./work-records/creation-input.ts";
import { retainedFiles, type PreparedRecordCopy, type RecordingPreparation } from "./work-records/retained-files.ts";

export { WorkRecordReadError } from "./work-records/canonical-files.ts";
export type { ListWorkRecordsOptions, WriteWorkRecordOptions } from "./work-records/canonical-files.ts";
export type { WorkRecordCreationOperation } from "./work-records/creation-receipts.ts";
export type { RecordingPreparation, WorkRecordLocation, WorkRecordLocations } from "./work-records/retained-files.ts";

type WorkRecordCreationFields = Omit<WorkRecordFrontMatter, "recordId">;

interface RecordingPublication {
    record: WorkRecordResource;
    disposition: "created" | "existing";
}

export interface WorkRecordCreation {
    readonly recordId: string;
    readonly preparation: RecordingPreparation;
    acceptSections(sections: GeneratedWorkRecordSections, record: PreparedRecordCopy): Promise<RecordingPreparation>;
    create(
        attrs: WorkRecordCreationFields,
        body: string,
        options?: WriteWorkRecordOptions,
    ): Promise<RecordingPublication>;
}

/** Filesystem Work Record collection for an admitted personal owner. */
export interface OwnedProjectWorkRecords extends ProjectWorkRecords {
    /** Create once for a retained request and return its saved document on retry. */
    createOperationRecord(
        input: CreateProjectWorkRecord,
        operation: WorkRecordCreationOperation,
    ): Promise<ProjectWorkRecord>;
    /** Read the original creation result from its completed receipt, even after changes to the record. */
    readOperationRecord(operation: WorkRecordCreationOperation): Promise<ProjectWorkRecord | null>;
}

function recordingCreation(
    preparation: RecordingPreparation,
    accept: WorkRecordCreation["acceptSections"],
    publish: (...args: Parameters<ReturnType<typeof canonicalFiles>["restoreRecord"]>) => Promise<RecordingPublication>,
): WorkRecordCreation {
    const { recordId } = preparation;
    if (!isWorkRecordId(recordId)) throw new Error("Invalid Work Record identity.");
    return {
        recordId,
        preparation,
        acceptSections: accept,
        async create(attrs, body, options) {
            return await publish({ ...attrs, recordId }, body, options);
        },
    };
}

async function existingRecording(canonical: ReturnType<typeof canonicalFiles>, attrs: WorkRecordFrontMatter) {
    const sameId = (await canonical.list({ createDir: false })).filter(
        (record) => record.attrs.recordId.toLowerCase() === attrs.recordId.toLowerCase(),
    );
    const record = sameId[0];
    if (!record) return undefined;
    const sourcePlans = attrs.provenance?.sourcePlans ?? [];
    const retainedPlans = record.attrs.provenance?.sourcePlans ?? [];
    if (
        sameId.length > 1 ||
        record.attrs.origin !== "internal" ||
        (record.attrs.status !== "approved" &&
            !(attrs.status === "pending_verification" && record.attrs.status === "pending_verification")) ||
        record.attrs.scope !== attrs.scope ||
        record.attrs.completionMode !== attrs.completionMode ||
        record.attrs.archivedAt ||
        record.attrs.supersededBy ||
        !sourcePlans.length ||
        sourcePlans.length !== retainedPlans.length ||
        sourcePlans.some((id) => !retainedPlans.includes(id))
    )
        throw new Error("Reserved Work Record identity belongs to a different recording.");
    return record;
}

function authoredRecord(input: CreateProjectWorkRecord) {
    validateWorkRecordCreation(input);
    const { body, createdAt, ...metadata } = input;
    const date = createdAt === undefined ? new Date() : new Date(createdAt);
    const attrs: WorkRecordFrontMatter = {
        ...metadata,
        kind: "work_record",
        recordId: randomUUID(),
        createdAt: date.toISOString(),
    };
    const title = body.trimStart().match(/^#\s+(.+)$/m)?.[1] || attrs.recordId;
    return { attrs, body, fileName: canonicalFileName(title, date) };
}

async function listDocuments(canonical: ReturnType<typeof canonicalFiles>): Promise<ProjectWorkRecord[]> {
    return (await canonical.list({ createDir: false })).map(documents.toProjectDocument);
}

/** Open the filesystem driver for an admitted personal Project owner. */
function forOwner(owner: ProjectStoreIdentity) {
    if (!projects.home.canAccessPersonalFiles(owner))
        throw new Error("Work Records require an accessible personal owner.");
    const identity = structuredClone(owner);
    const home = projects.home.personalRoot(identity);
    const root = join(home, "projects", identity.projectId);
    const records = join(root, "work-records");
    const internal = join(root, "internal", "work-records");
    const retained = retainedFiles(identity, internal);
    const canonical = canonicalFiles(root, records, home);
    const receipts = creationReceipts(home, internal);

    async function recoverCreation() {
        const pending = await receipts.readPending();
        if (!pending) return;
        if (!(await receipts.readCompleted(pending))) {
            const intended = await canonical.decode(pending.fileName, pending.markdown);
            const existing = (await canonical.list({ createDir: false })).filter(
                (record) => record.attrs.recordId.toLowerCase() === intended.attrs.recordId.toLowerCase(),
            );
            if (existing.length > 1 || (existing[0] && existing[0].markdown !== intended.markdown))
                throw new Error("Canonical Work Record conflicts with retained creation evidence.");
            const record = existing[0] ?? (await publishRestored(intended.attrs, intended.body, pending));
            await receipts.settle(pending, basename(record.path));
        }
        await receipts.clearPending();
    }

    async function mutateCanonical<Result>(action: () => Promise<Result>): Promise<Result> {
        return await retained.mutate(async () => {
            // Settle a published creation before another writer can change or delete its file.
            await recoverCreation();
            return await action();
        });
    }

    async function publishRestored(attrs: WorkRecordFrontMatter, body: string, options?: WriteWorkRecordOptions) {
        const pending = await canonical.prepareCreation(attrs, body, options);
        await retained.forgetLocations(pending.recordId);
        return await pending.publish();
    }

    async function restoreRecord(attrs: WorkRecordFrontMatter, body: string, options?: WriteWorkRecordOptions) {
        return await mutateCanonical(() => publishRestored(attrs, body, options));
    }

    async function publishRecording(
        attrs: WorkRecordFrontMatter,
        body: string,
        options?: WriteWorkRecordOptions,
    ): Promise<RecordingPublication> {
        return await mutateCanonical(async () => {
            const existing = await existingRecording(canonical, attrs);
            return existing
                ? { record: existing, disposition: "existing" }
                : { record: await publishRestored(attrs, body, options), disposition: "created" };
        });
    }

    async function readOperationRecord(operation: WorkRecordCreationOperation): Promise<ProjectWorkRecord | null> {
        projects.home.assertStoreIdentity(identity);
        const receipt = await receipts.readCompleted(operation);
        return receipt && documents.toProjectDocument(await canonical.decode(receipt.fileName, receipt.markdown));
    }

    async function listProjectDocuments(): Promise<ProjectWorkRecord[]> {
        projects.home.assertStoreIdentity(identity);
        return await listDocuments(canonical);
    }

    const workRecords: OwnedProjectWorkRecords = {
        list: listProjectDocuments,
        async read(recordId) {
            return documents.findById(await listProjectDocuments(), recordId);
        },
        async create(input) {
            const { attrs, body, fileName } = authoredRecord(input);
            const record = await mutateCanonical(() => publishRestored(attrs, body, { fileName }));
            return documents.toProjectDocument(record);
        },
        async createOperationRecord(input, operation) {
            return await mutateCanonical(async () => {
                const prior = await readOperationRecord(operation);
                if (prior) return prior;
                const { attrs, body, fileName } = authoredRecord(input);
                const pending = await canonical.prepareCreation(attrs, body, { fileName });
                const receipt = await receipts.retainPending(operation, fileName, pending.record.markdown);
                await retained.forgetLocations(pending.recordId);
                const record = await pending.publish();
                await receipts.settle(receipt, basename(record.path));
                await receipts.clearPending();
                return documents.toProjectDocument(record);
            });
        },
        readOperationRecord,
    };

    return {
        workRecords,
        get layout() {
            projects.home.assertStoreIdentity(identity);
            return { root, records, internal };
        },
        async read(fileName: string) {
            projects.home.assertStoreIdentity(identity);
            return await canonical.read(fileName);
        },
        async list(options?: ListWorkRecordsOptions) {
            projects.home.assertStoreIdentity(identity);
            return await canonical.list(options);
        },
        async readRecordingCreation(attemptId: string) {
            return (await retained.readRecordingCreation(attemptId))?.recordId ?? null;
        },
        reserveRecordingIdentity(attemptId: string, recordId: string) {
            return retained.reserveRecordingCreation(attemptId, recordId);
        },
        async beginRecordingCreation(attemptId: string) {
            const preparation = await retained.reserveRecordingCreation(attemptId);
            return recordingCreation(
                preparation,
                (sections, record) =>
                    retained.acceptRecordingSections(attemptId, preparation.recordId, sections, record),
                publishRecording,
            );
        },
        async resumePreparedRecordingCreation(attemptId: string) {
            const preparation = await retained.readPreparation(attemptId);
            if (!preparation) throw new Error("Recording preparation is missing.");
            return recordingCreation(
                preparation,
                (sections, record) =>
                    retained.acceptPreparedSections(attemptId, preparation.recordId, sections, record),
                publishRecording,
            );
        },
        reservePreparation(attemptId: string) {
            return retained.reservePreparation(attemptId);
        },
        restorePreparationCheckpoint(attemptId: string, checkpoint: HostRecorderState) {
            return retained.reservePreparation(attemptId, checkpoint.recordId);
        },
        restoreRecord,
        async replace(current: WorkRecordResource, markdown: string) {
            return await mutateCanonical(() => canonical.replace(current, markdown));
        },
        async delete(current: WorkRecordResource) {
            return await mutateCanonical(() => canonical.delete(current));
        },
        mutate: mutateCanonical,
        readLocations: retained.readLocations,
        retainLocation: retained.retainLocation,
        forgetLocations: retained.forgetLocations,
        readPreparation: retained.readPreparation,
        writePreparation: retained.writePreparation,
        listPreparationAttempts: retained.listPreparationAttempts,
    };
}

/** Open checkout files for the host's retained checkout routes. */
function forCheckout(cwd: string) {
    const directory = join(cwd, CHECKOUT_RECORD_DIRECTORY);
    const canonical = canonicalFiles(cwd, directory);

    function checkoutRetainedFiles() {
        const inspected = projects.checkout.inspect(cwd);
        if (inspected.kind !== "existing") throw new Error("Work Record creation requires an admitted checkout.");
        const identity = inspected.identity;
        const internal = join(
            projects.home.personalRoot(identity),
            "projects",
            identity.projectId,
            "internal",
            "work-records",
            "retained-checkouts",
            identity.checkoutId,
        );
        return retainedFiles(identity, internal);
    }

    function mutate<Result>(run: () => Promise<Result>): Promise<Result> {
        return checkoutRetainedFiles().mutate(run);
    }

    const workRecords: Pick<ProjectWorkRecords, "list" | "read"> = {
        list: () => listDocuments(canonical),
        async read(recordId) {
            return documents.findById(await listDocuments(canonical), recordId);
        },
    };

    return {
        workRecords,
        read: canonical.read,
        list: canonical.list,
        async readRecordingCreation(attemptId: string) {
            return (await checkoutRetainedFiles().readRecordingCreation(attemptId))?.recordId ?? null;
        },
        reserveRecordingIdentity(attemptId: string, recordId: string) {
            return checkoutRetainedFiles().reserveRecordingCreation(attemptId, recordId);
        },
        async beginRecordingCreation(attemptId: string) {
            const retained = checkoutRetainedFiles();
            const preparation = await retained.reserveRecordingCreation(attemptId);
            return recordingCreation(
                preparation,
                (sections, record) =>
                    retained.acceptRecordingSections(attemptId, preparation.recordId, sections, record),
                (attrs, body, options) =>
                    retained.mutate(async () => {
                        const existing = await existingRecording(canonical, attrs);
                        return existing
                            ? { record: existing, disposition: "existing" }
                            : { record: await canonical.restoreRecord(attrs, body, options), disposition: "created" };
                    }),
            );
        },
        mutate,
        restoreRecord: (...args: Parameters<typeof canonical.restoreRecord>) =>
            mutate(() => canonical.restoreRecord(...args)),
        replace: (...args: Parameters<typeof canonical.replace>) => mutate(() => canonical.replace(...args)),
        delete: (current: WorkRecordResource) => mutate(() => canonical.delete(current)),
    };
}

/** Open Work Record storage or derive a canonical Markdown filename. */
export const workRecordFiles = { forOwner, forCheckout, fileName: canonicalFileName };

/** Explicit personal Work Record authority; discovery alone never selects it. */
const owners = new AsyncLocalStorage<ProjectStoreIdentity>();

export function currentWorkRecordOwner(): ProjectStoreIdentity | undefined {
    return owners.getStore();
}

export function ownedWorkRecordFiles() {
    const identity = currentWorkRecordOwner();
    return identity ? workRecordFiles.forOwner(identity) : undefined;
}

export function requireOwnedWorkRecordFiles() {
    const files = ownedWorkRecordFiles();
    if (!files) throw new Error("Work Records require explicit personal-store admission.");
    return files;
}

export function workRecordOwnerLayout() {
    const identity = currentWorkRecordOwner();
    if (!identity) return undefined;
    const layout = workRecordFiles.forOwner(identity).layout;
    const key = createHash("sha256").update(identity.personalOwner.identity).digest("hex");
    return {
        ...layout,
        identity,
        // SQLite needs the execution account's filesystem even when canonical records are mounted.
        database: join(
            identity.executionAccountHome,
            ".wld",
            "projects",
            identity.projectId,
            "internal",
            "work-records",
            "index.sqlite3",
        ),
        collection: `${identity.projectId}:${key}:work-records`,
    };
}

export async function withWorkRecordOwner<T>(
    cwd: string,
    identity: ProjectStoreIdentity,
    run: () => Promise<T>,
): Promise<T> {
    if (projects.home.isOwner(identity)) {
        projects.home.assertStoreIdentity(identity);
        return await owners.run(identity, run);
    }
    const inspected = projects.checkout.inspect(cwd);
    if (
        !projects.home.canAccessPersonalFiles(identity) ||
        inspected.kind !== "existing" ||
        inspected.identity.projectId !== identity.projectId ||
        inspected.identity.repositoryId !== identity.repositoryId ||
        inspected.identity.personalOwner.identity !== identity.personalOwner.identity ||
        inspected.identity.executionAccountHome !== identity.executionAccountHome
    )
        throw new Error("Work Record admission does not belong to this Project and personal owner.");
    return await owners.run(identity, run);
}

/** All admitted record mutations, including multi-record supersession, share one native lock. */
export async function withWorkRecordMutation<T>(run: () => Promise<T>): Promise<T> {
    const files = ownedWorkRecordFiles();
    return files ? await files.mutate(run) : await run();
}

/** A registered legacy Project must not inherit another Project's personal authority. */
export function withoutWorkRecordOwner<T>(run: () => Promise<T>): Promise<T> {
    return owners.exit(run);
}
