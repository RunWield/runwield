import { enter } from "@runwield/project-runtime/layout";
import { checkoutPlanAccess } from "./checkout-access.ts";
import { recordPlanEvent, type RecordPlanEventRequest } from "./checkout-lifecycle-events.ts";
import { withPlanCatalogLock, withPlanLock } from "./checkout-locks.ts";
import { checkoutPlanDocuments } from "./checkout-plan-documents.ts";
import { assignRetainedSubmissionIdentity, ensurePlanIdentity } from "./checkout-plan-identity.ts";
import { checkoutPlanLocations } from "./checkout-plan-locations.ts";
import { checkoutPlanStore } from "./checkout-plan-store.ts";
import { saveCheckoutSubmissionDefinition } from "./checkout-plan-writes.ts";
import { canonicalizeStoredPlanName, type PlanDefinitionChanges, type PlanFrontMatter } from "./format.ts";
import type { SequenceChildInput, SequenceReviewPresentation } from "./lifecycle.ts";
import { prepareSequenceReviewPresentation } from "./native-review-display.ts";
import type { LoadedPlan } from "./project-plan-catalog.ts";
import {
    requireRetainedCheckout,
    retainedCheckoutIdentity,
    withoutRetainedCheckoutSource,
    type RetainedCheckoutWriteSource,
} from "./retained-checkout.ts";
import type { PlanAuthoringInput, ProjectPlanDocument } from "./store.ts";
import { StalePlanWriteError } from "./store-errors.ts";

/** The Plan observation with which to compare a definition edit. */
export type DefinitionSnapshot = Pick<LoadedPlan, "attrs" | "revision">;
/** The named review member and version observed before reopening its review. */
export type ReviewSnapshot = Pick<RecordPlanEventRequest, "planName" | "currentStatus"> &
    Required<Pick<RecordPlanEventRequest, "expectedPlanId" | "expectedRevision">>;

export interface PlanSubmissionOptions {
    /** Bind the request to this Plan even when another document has the same name. */
    expectedPlanId?: string;
    /** Require the selected owner to match the Session's Project. */
    expectedProjectId?: string;
    /** Check that a target-backed Plan already has its planning checkout. */
    requirePlanningStarted?: boolean;
    /** Prepare optional canonical prose after the Project and planning checks. */
    prepareAuthor?: () => Omit<PlanAuthoringInput, "planName">;
}

/** The precise version recorded by a successful submission write. */
export interface SubmittedPlanVersion {
    planId: string;
    revision: string;
    controllerRevision: number;
}

/** Operations bound to the selected workflow and its active document. */
export interface PlanSubmissionDocument {
    /** The admitted workflow directory for host operations. */
    cwd: string;
    /** The selected document's checkout or logical directory for review presentation. */
    documentRoot: string;
    plan: LoadedPlan;
    planId?: string;
    /** Read the admitted identity or the last verified anonymous revision. */
    readPlan(): Promise<LoadedPlan | null>;
    /** Ensure a durable identity and return the front matter used for review association. */
    identifyForReview(): Promise<PlanFrontMatter>;
    /** Prepare and present the complete Sequence rooted at the admitted Plan. */
    prepareSequenceReview(inputs?: SequenceChildInput[]): Promise<SequenceReviewPresentation[]>;
    /** Save definition fields against the initial or explicitly observed revision. */
    saveDefinition(changes: PlanDefinitionChanges, before?: DefinitionSnapshot): Promise<void>;
    /** Save submitted definition fields and return the durable Plan and controller revisions. */
    submitDefinition(changes: PlanDefinitionChanges): Promise<SubmittedPlanVersion>;
    /** Reopen review for a selected Plan or Sequence member at its observed version. */
    reopenReview(snapshot: ReviewSnapshot): Promise<void>;
}

/** Read the saved authored prose and write token without entering the Plan workflow. */
export async function readPlanSubmissionRevision(
    cwd: string,
    name: string,
    { expectedPlanId, expectedProjectId }: Pick<PlanSubmissionOptions, "expectedPlanId" | "expectedProjectId">,
): Promise<Pick<ProjectPlanDocument, "name" | "revision" | "body"> | undefined> {
    // Check the Session directory before leaving the attempt scope. The store resolves the
    // active document by Plan identity, including any original checkout that still owns it.
    retainedCheckoutIdentity(cwd);
    return await withoutRetainedCheckoutSource(async () => {
        const store = checkoutPlanStore.open(cwd);
        if (expectedProjectId && store?.projectId !== expectedProjectId)
            throw new Error("Plan authoring belongs to another Session Project.");
        const saved = await store?.resolveAuthoredPlan(name, expectedPlanId);
        if (saved) return { name: saved.name, revision: saved.revision, body: saved.body };
    });
}

/** Author through the canonical owner, then review or submit in the selected Plan's workflow when it exists. */
export async function withPlanSubmission<Result>(
    cwd: string,
    reference: string,
    options: PlanSubmissionOptions,
    run: (document: PlanSubmissionDocument) => Promise<Result>,
): Promise<Result | undefined> {
    const { name } = canonicalizeStoredPlanName(reference);
    const retained = retainedCheckoutIdentity(cwd);
    let store = retained ? undefined : checkoutPlanStore.open(cwd);
    const { expectedPlanId, expectedProjectId } = options;
    if (expectedProjectId && expectedProjectId !== (retained?.projectId ?? store?.projectId))
        throw new Error("Plan authoring belongs to another Session Project.");

    let current: ProjectPlanDocument | undefined;
    if (options.requirePlanningStarted) {
        const checkPlanning = async (root: string) => {
            const planning = await checkoutPlanLocations.inspect(root, name, { loadFromTarget: true });
            if (planning.planningNotStarted) throw new Error(`Start planning ${name} first. Nothing was changed.`);
        };
        if (store) current = await store.resolveAuthoredPlan(name, expectedPlanId);
        if (store && current) await store.withWorkflow(current.planId, name, checkPlanning);
        else if (retained && (await checkoutPlanDocuments.open(cwd).load(name))) await checkPlanning(cwd);
        else if (expectedPlanId && !retained)
            throw new Error("The bound Plan identity changed. Nothing was submitted.");
    }

    if (options.prepareAuthor) {
        const input = options.prepareAuthor();
        if (retained) throw new Error("Plan authoring requires the canonical Project owner.");
        store ??= await checkoutPlanStore.admit(cwd);
        current = await store.author({ ...input, planName: name }, current?.planId ?? expectedPlanId);
    } else if (!options.requirePlanningStarted) {
        current = await store?.resolveAuthoredPlan(name, expectedPlanId);
    }

    const useDocument = async (root: string) => {
        const { documentRoot, plan } = await checkoutPlanLocations.resolve(root, name);
        if (!plan) return undefined;
        const boundPlanId = current?.planId ?? expectedPlanId;
        if (boundPlanId && plan.attrs.planId !== boundPlanId) throw new Error("The bound Plan identity changed.");
        let selectedPlanId = boundPlanId ?? plan.attrs.planId;
        let anonymousRevision = plan.revision;
        const retainedDocument = retainedCheckoutIdentity(documentRoot);
        const retainedOrigin = retained ?? (retainedDocument && retainedCheckoutIdentity(cwd));
        const retainedWrite: RetainedCheckoutWriteSource | undefined =
            retainedOrigin && retainedDocument
                ? { originPath: cwd, origin: retainedOrigin, document: retainedDocument }
                : undefined;
        const documents = checkoutPlanDocuments.open(documentRoot);
        const checkRetainedOwner = () => {
            if (retainedOrigin) requireRetainedCheckout(cwd, retainedOrigin);
            if (retainedDocument) requireRetainedCheckout(documentRoot, retainedDocument);
        };
        const checkObservation = (before: DefinitionSnapshot) => {
            if (before.attrs.planId !== selectedPlanId) throw new Error("The bound Plan identity changed.");
            if (!selectedPlanId && before.revision !== anonymousRevision)
                throw new StalePlanWriteError(anonymousRevision, before.revision);
        };
        const prepareDefinition = async (before: DefinitionSnapshot) => {
            checkObservation(before);
            checkRetainedOwner();
            if (retainedOrigin) await enter(retainedOrigin);
        };
        const saveDefinitionVersion = async (changes: PlanDefinitionChanges, before: DefinitionSnapshot) => {
            const committed = await saveCheckoutSubmissionDefinition(
                documentRoot,
                name,
                changes,
                before.revision,
                before.attrs.planId,
                retainedWrite,
            );
            if (!selectedPlanId) anonymousRevision = committed.revision;
            return committed;
        };
        return await run({
            cwd: root,
            documentRoot,
            plan,
            planId: selectedPlanId,
            async readPlan() {
                checkRetainedOwner();
                const loaded = await documents.load(name);
                if (loaded) checkObservation(loaded);
                return loaded;
            },
            async identifyForReview() {
                checkRetainedOwner();
                const identified = await ensurePlanIdentity(documentRoot, name, {
                    onboardExternal: true,
                    expectedPlanId: selectedPlanId,
                    expectedAnonymousRevision: selectedPlanId ? undefined : anonymousRevision,
                    retainedCheckout: retainedDocument,
                });
                if (identified.planId) selectedPlanId = identified.planId;
                return identified.attrs;
            },
            async prepareSequenceReview(inputs) {
                checkRetainedOwner();
                const members = await prepareSequenceReviewPresentation(documentRoot, name, inputs, {
                    expectedPlanId: selectedPlanId,
                    expectedAnonymousRevision: selectedPlanId ? undefined : anonymousRevision,
                });
                selectedPlanId = members[0].planId;
                return members;
            },
            async saveDefinition(changes, before = plan) {
                await prepareDefinition(before);
                await saveDefinitionVersion(changes, before);
            },
            async submitDefinition(changes) {
                await prepareDefinition(plan);
                if (selectedPlanId) {
                    const { planId, revision, controllerRevision } = await saveDefinitionVersion(changes, plan);
                    if (planId === undefined) throw new Error(`Plan identity changed: ${name}`);
                    return { planId, revision, controllerRevision };
                }
                if (!retainedDocument) throw new Error("Plan submission requires its admitted Plan identity.");
                return await withPlanCatalogLock(
                    documentRoot,
                    () =>
                        withPlanLock(
                            documentRoot,
                            name,
                            async () => {
                                const saved = await saveDefinitionVersion(changes, plan);
                                checkRetainedOwner();
                                const { planId, revision, controllerRevision } = await assignRetainedSubmissionIdentity(
                                    documentRoot,
                                    name,
                                    saved.revision,
                                    retainedDocument,
                                );
                                if (!planId) throw new Error(`Plan identity changed: ${name}`);
                                selectedPlanId = planId;
                                return { planId, revision, controllerRevision };
                            },
                            retainedDocument,
                        ),
                    retainedDocument,
                );
            },
            async reopenReview(snapshot) {
                checkRetainedOwner();
                const { name: reviewName } = canonicalizeStoredPlanName(snapshot.planName);
                if (reviewName === name && snapshot.expectedPlanId !== selectedPlanId)
                    throw new Error("The bound Plan identity changed.");
                const reopen = () =>
                    recordPlanEvent({ ...snapshot, cwd: documentRoot, event: "review_reopened", planName: reviewName });
                if (retainedDocument || reviewName === name) await reopen();
                else await checkoutPlanAccess.withWorkflow(documentRoot, reviewName, reopen, snapshot.expectedPlanId);
            },
        });
    };
    if (store && current) return await store.withWorkflow(current.planId, name, useDocument);
    return retained ? await useDocument(cwd) : undefined;
}
