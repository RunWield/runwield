import { createHash } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { ProjectStoreIdentity } from "@runwield/projects";
import { assertContainedPath } from "@runwield/resources/fs";
import { syncDirectory, writeAtomic } from "@runwield/resources/runtime-recovery-files";
import type { PublicationAttempt } from "@runwield/workflow-publication-format";
import { publicationConfirmedEventId } from "@runwield/workflow-publication-format/observation-id";
import type { PublicationObservation } from "./controller-state.ts";
import { localPackageLayout, readPackageFile, statPackagePath } from "./file-snapshots.ts";
import type { PackageDeliveryReceipt } from "./package-storage.ts";

type ObservationIdentity = Pick<PublicationObservation, "eventId" | "historyEpoch">;
type ObservationSettlement = Omit<PublicationObservation, "attemptId" | "coverage"> & {
    coverage: "complete" | "incomplete";
};

const coverageReasons = new Set([
    "recording_unconfirmed",
    "recording_failed",
    "disabled",
    "invalid_record",
    "storage_failure",
    "lock_timeout",
    "lock_compromised",
    "collection_boundary",
    "history_boundary",
    "legacy_shared_journal",
    "recovery_pending",
]);

function validHistoryEpoch(epoch: string | undefined): boolean {
    return (
        epoch === undefined ||
        epoch === "initial" ||
        epoch === "unavailable" ||
        (typeof epoch === "string" && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(epoch))
    );
}

function receivedDelivery(attempt: PublicationAttempt): PackageDeliveryReceipt | undefined {
    if (!attempt.packageInput || !attempt.verifiedAt || !attempt.publishedCommit || !attempt.publicationMode)
        return undefined;
    return {
        source: attempt.packageInput,
        verifiedAt: attempt.verifiedAt,
        validatedCommit: attempt.validatedCommit,
        publishedCommit: attempt.publishedCommit,
        targetBranch: attempt.targetBranch,
        mode: attempt.publicationMode,
    };
}

function coverageLocation(identity: ProjectStoreIdentity, receipt: PackageDeliveryReceipt) {
    const { home, internal } = localPackageLayout(identity);
    const { source, verifiedAt, validatedCommit, publishedCommit, targetBranch, mode } = receipt;
    const key = createHash("sha256")
        .update(
            JSON.stringify([
                source.projectId,
                source.personalOwner,
                source.repositoryId,
                source.planId,
                source.attemptId,
                source.inputId,
                source.digest,
                verifiedAt,
                validatedCommit,
                publishedCommit,
                targetBranch,
                mode,
            ]),
        )
        .digest("hex");
    const directory = join(internal, "publication-coverage", key);
    return { home, directory, claim: join(directory, "pending.json"), terminal: join(directory, "terminal.json") };
}

function observationBytes(row: PublicationObservation): Uint8Array {
    return new TextEncoder().encode(`${JSON.stringify(row, null, 2)}\n`);
}

async function readObservation(home: string, path: string, attemptId: string) {
    const bytes = await readPackageFile(home, path);
    if (!bytes) return undefined;
    try {
        const row: PublicationObservation | null = JSON.parse(new TextDecoder().decode(bytes));
        if (
            row?.eventId === publicationConfirmedEventId(attemptId) &&
            row.attemptId === attemptId &&
            validHistoryEpoch(row.historyEpoch) &&
            ((row.coverage === "complete" && row.reason === undefined) ||
                (row.coverage === "incomplete" && row.reason && coverageReasons.has(row.reason)))
        )
            return {
                attemptId: row.attemptId,
                eventId: row.eventId,
                coverage: row.coverage,
                ...(row.historyEpoch ? { historyEpoch: row.historyEpoch } : {}),
                ...(row.reason ? { reason: row.reason } : {}),
            };
    } catch {
        // Either kind of malformed file remains claimed. Report only content-free coverage facts.
    }
    return null;
}

async function readClaim(location: ReturnType<typeof coverageLocation>, attemptId: string) {
    const pending = await readObservation(location.home, location.claim, attemptId);
    if (pending !== undefined) return pending;
    return (await statPackagePath(location.directory)) ? null : undefined;
}

async function read(
    identity: ProjectStoreIdentity,
    receipt: PackageDeliveryReceipt,
): Promise<PublicationObservation | undefined> {
    const location = coverageLocation(identity, receipt);
    const attemptId = receipt.source.attemptId;
    const pending = await readClaim(location, attemptId);
    if (pending === undefined) return undefined;
    if (!pending || pending.coverage !== "incomplete" || pending.reason !== "recording_unconfirmed")
        return {
            attemptId,
            eventId: publicationConfirmedEventId(attemptId),
            coverage: "incomplete",
            reason: "recording_unconfirmed",
        };
    return (await readObservation(location.home, location.terminal, attemptId)) || pending;
}

/** An exclusive directory create claims this receipt, even if the claimant cannot finish writing the pending record. */
async function claimObservation(
    { home, directory, claim }: ReturnType<typeof coverageLocation>,
    row: PublicationObservation,
    deadline: number,
): Promise<boolean> {
    const parent = dirname(directory);
    await assertContainedPath(home, directory);
    await mkdir(parent, { recursive: true, mode: 0o700 });
    const bytes = observationBytes(row);
    if (Date.now() >= deadline) return false;
    try {
        await mkdir(directory, { mode: 0o700 });
    } catch (error) {
        if (error instanceof Error && "code" in error && error.code === "EEXIST") return false;
        throw error;
    }
    await writeAtomic(claim, bytes, false, deadline);
    if (Date.now() >= deadline) return false;
    await syncDirectory(parent);
    if (Date.now() >= deadline) return false;
    await syncDirectory(dirname(parent));
    return Date.now() < deadline;
}

export const packagePublicationCoverage = {
    read,
    async open(identity: ProjectStoreIdentity, attempt: PublicationAttempt) {
        const receipt = receivedDelivery(attempt);
        if (!receipt) return null;
        const location = coverageLocation(identity, receipt);
        const existing = await readClaim(location, attempt.attemptId);
        return {
            historyEpoch: existing?.historyEpoch,
            async retain(pending: ObservationIdentity, deadline = Infinity) {
                if (existing !== undefined) return { historyEpoch: pending.historyEpoch, shouldObserve: false };
                const row: PublicationObservation = {
                    ...pending,
                    attemptId: attempt.attemptId,
                    coverage: "incomplete",
                    reason: "recording_unconfirmed",
                };
                if (!(await claimObservation(location, row, deadline)))
                    return { historyEpoch: pending.historyEpoch, shouldObserve: false };
                let settlementStarted = false;
                return {
                    historyEpoch: pending.historyEpoch,
                    shouldObserve: true,
                    async settle(observation: ObservationSettlement, deadline: number) {
                        if (settlementStarted) return;
                        settlementStarted = true;
                        if (Date.now() >= deadline) return;
                        await assertContainedPath(location.home, location.terminal);
                        const reason =
                            observation.reason && coverageReasons.has(observation.reason)
                                ? observation.reason
                                : "recording_failed";
                        await writeAtomic(
                            location.terminal,
                            observationBytes({
                                attemptId: row.attemptId,
                                eventId: row.eventId,
                                historyEpoch: validHistoryEpoch(observation.historyEpoch)
                                    ? observation.historyEpoch
                                    : row.historyEpoch,
                                coverage: observation.coverage,
                                ...(observation.coverage === "incomplete" ? { reason } : {}),
                            }),
                            false,
                            deadline,
                        );
                    },
                };
            },
        };
    },
} as const;
