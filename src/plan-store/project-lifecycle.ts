import { checkoutPlanLocations } from "@runwield/plans/checkout-plan-locations";
import { managedPlanStoreActive } from "@runwield/plans/managed-project-connection";
import type { SequenceReviewDecision } from "@runwield/plans/lifecycle";
import { currentPackageProject } from "@runwield/plans/project-workflow-scope";
import { plans, type PlanEvent, type PlanEventDetails, type PlanFrontMatter, type PlanId } from "@runwield/plans";
import type {
    ApplyBasicProjectPlanEvent,
    ArchiveProjectPlan,
    ApplyProjectPlanReviewEvent,
    BasicPlanEvent,
    ProjectPlanLifecycle,
    ProjectPlanLifecycleResult,
    ProjectPlanReviewEventResult,
    PlanReviewVersion,
} from "@runwield/plans/lifecycle";
import type { ProjectPlanStoreOptions } from "@runwield/plans/store";
import { projects, type ProjectId } from "@runwield/projects";
import { checkoutPlanAccess } from "@runwield/plans/checkout-access";
import { catalogPlanLifecycle } from "@runwield/plans/catalog-lifecycle";
import { packageWorkflowRevision } from "@runwield/plans/package-storage";
import { projectPlanFiles } from "@runwield/plans/project-plan-files";
import { isRecoverableWorktreeStatus } from "@runwield/plans/format";
import { PlanNotFoundError } from "@runwield/plans/store";
import { runArchiveTransition } from "./transitions.ts";
import { archiveProjectCatalogPlan, committedArchive } from "./archiving.ts";
import { bindCheckoutPlanLifecycle, bindProjectPlanStore } from "@runwield/plans/project-store-binding";
import {
    applyManagedProjectLifecycleEvent,
    recordPlanEvent,
    recordProjectPlanEvent,
    type RecordPlanEventRequest,
} from "./events.ts";
import { archiveManagedProjectPlan, restoreManagedProjectPlan } from "./managed.ts";
import {
    applyProjectPlanReviewEvent,
    applyRetainedPlanReviewConversation,
    completeSequenceReviewForWorkflow,
    presentPlanReviewResult,
    recoverRefreshedSequenceReview,
} from "./lifecycle-review.ts";
import { planReviewDocumentRevision, refreshPlanReviewVersion } from "@runwield/plans/retained-plan-review";
import { type InternalProjectPlanReviewEventResult } from "@runwield/plans/retained-plan-review";
import { checkRevision, openPlanStoreForCheckout, requirePlanId, requireRevision } from "./project-plans.ts";

type ReviewEvent = ApplyProjectPlanReviewEvent["event"];
export interface WorkflowPlanEvent extends Omit<RecordPlanEventRequest, "event" | "packageSelection"> {
    event: BasicPlanEvent;
}

function isReviewEvent(event: PlanEvent): event is ReviewEvent {
    return event === "review_approved" || event === "review_feedback";
}

function isReviewRequest(
    request: ApplyBasicProjectPlanEvent | ApplyProjectPlanReviewEvent,
): request is ApplyProjectPlanReviewEvent {
    return isReviewEvent(request.event);
}

function basicEventDetails(details: PlanEventDetails = {}): PlanEventDetails {
    const { triageMeta: _metadata, now: _clock, ...input } = details;
    return input;
}

/** Apply a named transition inside the Workflow's selected execution or retained checkout. */
export async function applyWorkflowPlanEvent({
    cwd,
    planName,
    event,
    currentStatus,
    details,
    expectedRevision,
    expectedPlanId,
}: WorkflowPlanEvent) {
    if (isReviewEvent(event)) throw new Error("A review decision requires its displayed Plan version.");
    return await recordPlanEvent({ cwd, planName, event, currentStatus, details, expectedRevision, expectedPlanId });
}

export interface ObservedCheckoutPlan {
    planName: string;
    planId?: string;
    revision: string;
    status: PlanFrontMatter["status"];
}
interface LoadedCheckoutPlan {
    planName: string;
    attrs: Pick<PlanFrontMatter, "status" | "planId">;
    revision?: string;
}

/** Take the version used by the action before opening its confirmation. */
export async function observeCheckoutPlan(cwd: string, plan: LoadedCheckoutPlan): Promise<ObservedCheckoutPlan> {
    let revision = plan.revision;
    let planId = plan.attrs.planId;
    if (!revision) {
        const { plan: current } = await checkoutPlanLocations.inspect(cwd, plan.planName);
        if (!current || current.attrs.status !== plan.attrs.status || (planId && current.attrs.planId !== planId))
            throw new Error("The selected Plan changed. Reload it before applying this action.");
        revision = current.revision;
        planId = current.attrs.planId;
    }
    requireRevision(revision);
    return { planName: plan.planName, planId, revision, status: plan.attrs.status };
}

/** Check the user's observed revision in its original canonical or retained source. */
export async function applyObservedPlanEvent(
    cwd: string,
    observed: ObservedCheckoutPlan,
    event: BasicPlanEvent,
    details?: PlanEventDetails,
): Promise<void> {
    await applyCheckoutPlanEvent(cwd, observed, event, details);
}

/** Return the generation committed by readiness in the selected checkout. */
export async function applyObservedPlanEventCommit(
    cwd: string,
    observed: ObservedCheckoutPlan,
    event: BasicPlanEvent,
): Promise<ProjectPlanLifecycleResult> {
    const result = await applyCheckoutPlanEvent(cwd, observed, event, undefined, requirePlanId(observed.planId ?? ""));
    if (result.kind === "retained") throw new Error("Plan event did not return its committed generation.");
    return result.committed;
}

/** Use the committed attributes for a checkout workflow that consumes them immediately. */
export async function applyObservedPlanEventAndRead(
    cwd: string,
    observed: ObservedCheckoutPlan,
    event: BasicPlanEvent,
    details?: PlanEventDetails,
): Promise<PlanFrontMatter> {
    const result = await applyCheckoutPlanEvent(cwd, observed, event, details);
    if (result.kind === "retained") return result.attrs;
    const store = openPlanStoreForCheckout(cwd);
    if (!store) throw new Error("The selected Plan Store is no longer available.");
    const current = await store.read(result.committed.planId);
    checkRevision(result.committed.revision, current.revision);
    return current.attrs;
}

type CheckoutPlanEventOutcome =
    { kind: "canonical"; committed: ProjectPlanLifecycleResult } | { kind: "retained"; attrs: PlanFrontMatter };

async function applyCheckoutPlanEvent(
    cwd: string,
    observed: ObservedCheckoutPlan,
    event: BasicPlanEvent,
    details: PlanEventDetails | undefined,
    resultPlanId?: PlanId,
): Promise<CheckoutPlanEventOutcome> {
    requireRevision(observed.revision);
    const planId = plans.identity.parse(observed.planId);
    const apply = async (): Promise<CheckoutPlanEventOutcome> => {
        const lifecycle =
            (checkoutPlanAccess.hasCanonicalAccess() || managedPlanStoreActive()) && openPlanLifecycleForCheckout(cwd);
        if (planId && lifecycle) {
            const committed = await lifecycle.applyEvent(planId, {
                event,
                expectedRevision: observed.revision,
                details,
            });
            return { kind: "canonical", committed };
        }
        const request = {
            cwd,
            planName: observed.planName,
            currentStatus: observed.status,
            expectedPlanId: observed.planId,
            expectedRevision: observed.revision,
            event,
            details,
        };
        if (resultPlanId) {
            const committed = await recordProjectPlanEvent({ ...request, expectedPlanId: resultPlanId });
            return { kind: "canonical", committed };
        }
        return { kind: "retained", attrs: await applyWorkflowPlanEvent(request) };
    };
    if (checkoutPlanAccess.hasCanonicalAccess() || managedPlanStoreActive()) return await apply();
    const access = planId && (await checkoutPlanAccess.select(cwd, observed.planName, planId));
    return access ? await checkoutPlanAccess.withAccess(cwd, access, apply, observed.planName) : await apply();
}

function applyBoundReviewEvent(
    projectId: ProjectId,
    run: ReturnType<typeof bindProjectPlanStore>,
    planId: PlanId,
    request: ApplyProjectPlanReviewEvent,
    disposition?: "prepare_execution",
) {
    return run(
        (cwd) => applyProjectPlanReviewEvent(projectId, cwd, requirePlanId(planId), request, disposition),
        "retained",
    );
}

/** Apply the bound decision and retain the controller revision needed by the current Attached round. */
export async function applyAttachedPlanReview(cwd: string, planId: PlanId, request: ApplyProjectPlanReviewEvent) {
    const binding = bindCheckoutPlanLifecycle(cwd);
    if (!binding) throw new Error("The review Project is no longer available.");
    return await applyBoundReviewEvent(binding.projectId, binding.run, planId, request, "prepare_execution");
}

/** A Sequence handoff uses the Plan attributes retained with the committed group decision. */
export async function applySequencePlanReviewForWorkflow(
    cwd: string,
    displayedVersion: PlanReviewVersion,
    decision: SequenceReviewDecision,
    documentRevision?: string,
): Promise<InternalProjectPlanReviewEventResult> {
    const binding = bindCheckoutPlanLifecycle(cwd);
    if (!binding) throw new Error("The review Project is no longer available.");
    if (documentRevision && documentRevision !== planReviewDocumentRevision(displayedVersion)) {
        const recovered = await recoverRefreshedSequenceReview(cwd, displayedVersion, documentRevision, decision);
        if (recovered) return await completeSequenceReviewForWorkflow(cwd, recovered);
        const refreshed = await refreshPlanReviewVersion(cwd, displayedVersion);
        if (documentRevision !== refreshed.documentRevision) {
            return {
                approved: false,
                cancellationReason: "stale_plan_review",
                feedback: "Plan documents changed. Refresh the review; your draft was kept.",
            };
        }
        displayedVersion = refreshed.displayedVersion;
    }
    return await binding.run(async (root) => {
        const result = decision.conversationTurn
            ? await applyRetainedPlanReviewConversation(root, displayedVersion, decision)
            : await applyProjectPlanReviewEvent(binding.projectId, root, displayedVersion.planId, {
                  ...decision,
                  event: decision.approved === true ? "review_approved" : "review_feedback",
                  displayedVersion,
              });
        return await completeSequenceReviewForWorkflow(root, result);
    }, "retained");
}

async function observeLocalCatalogPlan(planId: PlanId, expectedRevision: string, archived = false) {
    const owner = currentPackageProject();
    if (!owner) throw new Error("Plan lifecycle requires its canonical Project owner.");
    const { selected: plan, retained } = await projectPlanFiles.forOwner(owner).selectLifecycleSource(planId);
    const activeArchive = Boolean(plan.metadata.archive && !plan.metadata.archive.restoredAt);
    if (activeArchive !== archived) throw new PlanNotFoundError(planId);
    // Workflow observations still carry the legacy document byte revision.
    if (expectedRevision !== retained?.revision)
        checkRevision(expectedRevision, retained?.projectRevision ?? packageWorkflowRevision(plan));
    return { owner, name: plan.metadata.name, retained };
}

async function moveLocalCatalogPlan(
    cwd: string,
    planId: PlanId,
    action: "archive" | "restore",
    options: ArchiveProjectPlan,
): Promise<ProjectPlanLifecycleResult> {
    const { expectedRevision } = options;
    const { owner, name, retained } = await observeLocalCatalogPlan(planId, expectedRevision, action === "restore");
    if (retained) {
        if (isRecoverableWorktreeStatus(retained.attrs.worktreeStatus))
            throw new Error(`Cannot archive ${name}: worktreeStatus ${retained.attrs.worktreeStatus} is recoverable.`);
        throw new Error(`Cannot archive ${name} before its original execution is settled.`);
    }
    const move = () =>
        action === "archive"
            ? archiveProjectCatalogPlan(owner, planId, options)
            : catalogPlanLifecycle.restore(owner, planId, { expectedRevision });
    if (projects.home.isOwner(owner)) return await move();
    const result = await runArchiveTransition({
        projectRoot: cwd,
        planName: name,
        action,
        expectedRevision: action === "archive" ? expectedRevision : undefined,
        move,
    });
    return committedArchive<ProjectPlanLifecycleResult>(result);
}

/** Open without admitting a new Project or changing its Plan owner. */
export function openProjectPlanLifecycle(
    projectId: ProjectId,
    options: ProjectPlanStoreOptions = {},
): ProjectPlanLifecycle {
    return projectPlanLifecycle(projectId, bindProjectPlanStore(projectId, options));
}

function projectPlanLifecycle(
    projectId: ProjectId,
    run: ReturnType<typeof bindProjectPlanStore>,
): ProjectPlanLifecycle {
    function applyEvent(planId: PlanId, request: ApplyBasicProjectPlanEvent): Promise<ProjectPlanLifecycleResult>;
    function applyEvent(planId: PlanId, request: ApplyProjectPlanReviewEvent): Promise<ProjectPlanReviewEventResult>;
    async function applyEvent(id: PlanId, request: ApplyBasicProjectPlanEvent | ApplyProjectPlanReviewEvent) {
        if (isReviewRequest(request)) {
            return presentPlanReviewResult(await applyBoundReviewEvent(projectId, run, id, request));
        }
        const planId = requirePlanId(id);
        return await run(async (cwd) => {
            requireRevision(request.expectedRevision);
            if (managedPlanStoreActive())
                return await applyManagedProjectLifecycleEvent(cwd, planId, {
                    ...request,
                    details: basicEventDetails(request.details),
                });
            const { owner, name, retained } = await observeLocalCatalogPlan(planId, request.expectedRevision);
            const committed = await recordProjectPlanEvent({
                cwd,
                planName: name,
                expectedPlanId: planId,
                event: request.event,
                expectedRevision: retained?.revision ?? request.expectedRevision,
                details: basicEventDetails(request.details),
            });
            if (!retained) return committed;
            const { revision } = await projectPlanFiles.forOwner(owner).read(planId);
            return { ...committed, revision };
        });
    }
    return {
        projectId,
        applyEvent,
        archive: (id, options) =>
            run(async (cwd) => {
                const planId = requirePlanId(id);
                requireRevision(options.expectedRevision);
                if (managedPlanStoreActive()) return await archiveManagedProjectPlan(cwd, planId, options);
                return await moveLocalCatalogPlan(cwd, planId, "archive", options);
            }),
        restore: (id, expectedRevision) =>
            run(async (cwd) => {
                const planId = requirePlanId(id);
                requireRevision(expectedRevision);
                if (managedPlanStoreActive()) return await restoreManagedProjectPlan(cwd, planId, expectedRevision);
                return await moveLocalCatalogPlan(cwd, planId, "restore", { expectedRevision });
            }),
    };
}

/** Use the checkout's existing admission without creating a Project. */
export function openPlanLifecycleForCheckout(cwd: string): ProjectPlanLifecycle | undefined {
    const binding = bindCheckoutPlanLifecycle(cwd);
    return binding && projectPlanLifecycle(binding.projectId, binding.run);
}
