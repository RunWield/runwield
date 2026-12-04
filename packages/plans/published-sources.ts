import { join } from "node:path";
import { projects, type ProjectStoreIdentity } from "@runwield/projects";
import type { PublicationAttempt } from "@runwield/workflow-publication-format";
import {
    canonicalizeStoredPlanName,
    decodePackageMarkdown,
    isChildFeaturePlan,
    parsePlanFrontMatter,
    type PlanFrontMatter,
} from "./format.ts";
import { managedPlanStoreActive } from "./managed-project-connection.ts";
import { readManagedDeliverySources, readManagedDeliveredPublication } from "./managed-publication.ts";
import { readPlanPackageInput, readPlanPackagePublication } from "./package-storage.ts";
import { currentPackageProject } from "./project-workflow-scope.ts";
import { publicationCopiesForCheckout, type PackagePublicationReference } from "./publication-copies.ts";
import { packageRecordingReceiptForOwner } from "./publication-retry.ts";
import {
    confirmedPublication,
    publicationReference,
    readGit,
    readSource,
    type DeliverySourceAttempt,
} from "./published-source-evidence.ts";
import { attachEpicChildren, buildActiveWorkRecordSource, isTerminalWorkRecordParent } from "./work-records/sources.ts";
import { workRecords, type PublishedDeliverySources, type WorkRecordSource } from "./work-records.ts";
import { readReservedPackageRecordId } from "./prepared-work-record.ts";
import { inspectControllerView } from "./workflow-controller.ts";

function isDeliveredParent(attempt: DeliverySourceAttempt, name: string, attrs: PlanFrontMatter): boolean {
    return (
        isTerminalWorkRecordParent(attrs) ||
        (confirmedPublication(attempt.phase) &&
            ["reviewed", "validated"].includes(attrs.status) &&
            attrs.epicCompletionMode === "done_enough" &&
            Boolean(attempt.planPaths?.includes(`docs/plans/${name}.md`)))
    );
}

/** Read-only delivery facts: keep child identity distinct from the Epic recording owner. */
export async function readPublishedDeliverySources(
    root: string,
    attempt: DeliverySourceAttempt,
): Promise<PublishedDeliverySources> {
    const reference = publicationReference(attempt);
    if (reference) {
        const confirmed = confirmedPublication(attempt.phase);
        return managedPlanStoreActive()
            ? await readManagedDeliverySources(root, reference, confirmed)
            : await readOwnerDeliverySources(recordingOwner(root), reference, confirmed);
    }
    if (!attempt.artifactCommit) throw new Error("The delivered Plan artifact commit is missing.");
    const delivered = await readSource(root, attempt.artifactCommit, attempt.planName);
    if (delivered.planId !== attempt.planId) throw new Error("The delivered Plan identity changed.");
    const controller = await inspectControllerView(root, { planName: attempt.planName, planId: attempt.planId }, {});
    delivered.attrs = {
        ...delivered.attrs,
        humanReviewMode: controller.state.humanReviewMode,
        humanReviewDecision: controller.state.humanReviewDecision,
        humanReviewedAt: controller.state.humanReviewedAt,
    };
    if (!isChildFeaturePlan(delivered)) return { delivered, workRecordOwner: delivered };
    // Child branches can contain only child Plans; the Epic document remains in the primary checkout.
    // Its absent recording evidence must not interrupt a confirmed child delivery.
    const parent = await readSource(root, attempt.artifactCommit, delivered.attrs.parentPlan || "").catch(() => null);
    return {
        delivered,
        workRecordOwner: parent && isDeliveredParent(attempt, parent.name, parent.attrs) ? parent : undefined,
    };
}

/** The primary checkout may not contain a record created inside the delivered worktree. */
export async function readPublishedRecordMarkdown(
    root: string,
    attempt: DeliverySourceAttempt & Pick<PublicationAttempt, "publishedCommit">,
    path: string,
): Promise<string | null> {
    if (
        !confirmedPublication(attempt.phase) ||
        !attempt.publishedCommit ||
        !/^docs\/work-records\/[^/]+\.md$/.test(path)
    )
        return null;

    const reference = publicationReference(attempt);
    if (reference) {
        const manifest = managedPlanStoreActive()
            ? await readManagedDeliveredPublication(root, reference)
            : await readOwnerDeliveredPublication(recordingOwner(root), reference);
        return manifest.preparedRecord?.path === path
            ? manifest.preparedRecord.text
            : manifest.copies.find((copy) => copy.kind === "work-record" && copy.path === path)?.text || null;
    }
    // A historical attachment is optional even when the original checkout no longer exists.
    return await readGit(root, ["show", `${attempt.publishedCommit}:${path}`]).catch(() => null);
}

async function readOwnerDeliveredPublication(owner: ProjectStoreIdentity, reference: PackagePublicationReference) {
    const { manifest } = await readPackageDelivery(owner, reference, true);
    return manifest;
}

function recordingOwner(root: string): ProjectStoreIdentity {
    const selected = currentPackageProject();
    if (selected) return selected;
    const inspected = projects.checkout.inspect(root);
    if (inspected.kind !== "existing") throw new Error("Recording owner is unavailable.");
    return inspected.identity;
}

async function readPackageDelivery(
    owner: ProjectStoreIdentity,
    reference: PackagePublicationReference,
    confirmed: boolean,
) {
    const manifest = await readPlanPackagePublication(owner, reference);
    const proved = await packageRecordingReceiptForOwner(owner, reference, manifest);
    if (confirmed && !proved) throw new Error("Retained source has no matching delivery receipt.");
    return { manifest, proved };
}

/** Retained source is addressable without execution/Git copies and never materializes a Plan. */
export async function readOwnerDeliverySources(
    owner: ProjectStoreIdentity,
    reference: PackagePublicationReference,
    confirmed: boolean,
): Promise<PublishedDeliverySources> {
    const { manifest, proved } = await readPackageDelivery(owner, reference, confirmed);
    const sources: WorkRecordSource[] = [];
    const deliveredMember = manifest.members.find((member) => member.metadata.planId === manifest.planId)!;
    const recordingOwnerId = deliveredMember.metadata.parentPlanId || manifest.planId;
    const name = (id: string) => manifest.members.find((member) => member.metadata.planId === id)?.metadata.name || id;
    for (const member of manifest.members) {
        const retained = await readPlanPackageInput(owner, member.input);
        const markdown = decodePackageMarkdown(retained.documents.find((doc) => doc.name === "context.md")!.bytes);
        const metadata = member.metadata;
        const delivered = metadata.planId === reference.planId;
        const completedParent =
            metadata.planId === deliveredMember.metadata.parentPlanId &&
            metadata.definition.type === "sequence" &&
            metadata.definition.status === "reviewed" &&
            metadata.definition.epicCompletionMode === "done_enough";
        const source = buildActiveWorkRecordSource(metadata.name, {
            path: join(retained.path, "context.md"),
            markdown,
            body: markdown,
            attrs: {
                ...metadata.definition,
                ...member.controller,
                ...metadata.controller,
                planId: metadata.planId,
                createdAt: metadata.createdAt,
                parentPlan: metadata.parentPlanId ? name(metadata.parentPlanId) : undefined,
                dependencies: metadata.dependencyPlanIds.map(name),
                status: (delivered || completedParent) && proved ? "verified" : metadata.definition.status,
            } as PlanFrontMatter,
        });
        if (manifest.recordingOutcome && metadata.planId === recordingOwnerId) {
            source.attrs.workRecord = manifest.recordingOutcome;
            if (proved && manifest.recordingOutcome.status === "failed")
                source.reservedRecordId = await readReservedPackageRecordId(owner, reference.attemptId);
        }
        if (manifest.preparedRecord) {
            const record = workRecords.documents.parse(manifest.preparedRecord.text);
            if (record.attrs.provenance?.sourcePlans?.includes(metadata.planId))
                source.attrs.workRecord = {
                    status: "generated",
                    recordId: record.attrs.recordId,
                    path: manifest.preparedRecord.path,
                };
        }
        source.pendingPublication = (delivered || completedParent) && !proved;
        source.relativePath = source.path;
        source.recordingAttemptId = reference.attemptId;
        sources.push(source);
    }
    const family = attachEpicChildren(sources);
    const delivered = family.find((source) => source.planId === reference.planId)!;
    const recordingOwner = isChildFeaturePlan(delivered)
        ? family.find((source) => source.name === delivered.attrs.parentPlan)
        : delivered;
    return {
        delivered,
        workRecordOwner:
            recordingOwner &&
            (!isChildFeaturePlan(delivered) ||
                isTerminalWorkRecordParent(recordingOwner.attrs) ||
                (!confirmed &&
                    recordingOwner.pendingPublication &&
                    recordingOwner.attrs.epicCompletionMode === "done_enough"))
                ? recordingOwner
                : undefined,
    };
}

/** Read recording outcome from the sealed delivery, even after its worktree is removed. */
export async function publishedWorkRecordFailed(projectRoot: string, attempt: DeliverySourceAttempt): Promise<boolean> {
    const reference = publicationReference(attempt);
    if (reference) {
        await publicationCopiesForCheckout(projectRoot).read(reference);
        return false;
    }
    if (!attempt.artifactCommit) throw new Error("Published Plan artifact commit is missing.");
    for (const path of attempt.planPaths || []) {
        const markdown = await readGit(projectRoot, ["show", `${attempt.artifactCommit}:${path}`]);
        if (markdown === null) continue;
        const { attrs } = parsePlanFrontMatter(markdown.trim());
        if (attrs.planId !== attempt.planId) continue;
        if (!isChildFeaturePlan({ attrs })) return attrs.workRecord?.status === "failed";
        // Child completion records the terminal parent, which need not be listed
        // among the child's lifecycle paths. Read it from the same sealed tree.
        const parentName = canonicalizeStoredPlanName(attrs.parentPlan || "").name;
        const parent = await readGit(projectRoot, ["show", `${attempt.artifactCommit}:docs/plans/${parentName}.md`]);
        if (parent === null) return false;
        const parentAttrs = parsePlanFrontMatter(parent.trim()).attrs;
        return isDeliveredParent(attempt, parentName, parentAttrs) && parentAttrs.workRecord?.status === "failed";
    }
    throw new Error(`Published Plan ${attempt.planName} was not found in its artifact commit.`);
}
