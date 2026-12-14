import { checkoutPlanArchive } from "@runwield/plans/checkout-archive";
import { checkoutPlanStore } from "./checkout-plan-store.ts";
import { checkoutPlanLocations, type CheckoutPlanObservation } from "./checkout-plan-locations.ts";
import { checkoutPlanReview } from "./checkout-plan-review.ts";
import type { PlanFrontMatter } from "./document.ts";
import { normalizePlanId, type PlanId } from "@runwield/plan-storage-format";
import type {
    ApplyBasicProjectPlanEvent,
    ApplyProjectPlanReviewEvent,
    BasicPlanEvent,
    PlanEvent,
    PlanEventDetails,
    PlanStatus,
    ProjectPlanLifecycle,
    ProjectPlanLifecycleResult,
    ProjectPlanReviewEventResult,
} from "./lifecycle.ts";
import type { ProjectPlanStoreOptions } from "./store.ts";
import type { ProjectId } from "@runwield/projects";
import { checkoutPlanAccess } from "./checkout-access.ts";
import { observeCatalogPlan } from "./catalog-lifecycle.ts";
import { bindCheckoutPlanLifecycle, bindProjectPlanStore, planStorePreconditions } from "./project-store-binding.ts";
import { recordPlanEvent, recordProjectPlanEvent } from "./checkout-lifecycle-events.ts";

type ReviewEvent = ApplyProjectPlanReviewEvent["event"];
export interface WorkflowPlanEvent {
    cwd: string;
    planName: string;
    event: BasicPlanEvent;
    currentStatus?: PlanStatus;
    details?: PlanEventDetails;
    expectedRevision?: string;
    expectedPlanId?: string;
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
async function applyWorkflowPlanEvent({
    cwd,
    planName,
    event,
    currentStatus,
    details,
    expectedRevision,
    expectedPlanId,
}: WorkflowPlanEvent): Promise<PlanFrontMatter> {
    if (isReviewEvent(event)) throw new Error("A review decision requires its displayed Plan version.");
    return await recordPlanEvent({ cwd, planName, event, currentStatus, details, expectedRevision, expectedPlanId });
}

export interface ObservedCheckoutPlan extends CheckoutPlanObservation {
    status: PlanFrontMatter["status"];
}
export interface CheckoutPlanObservationInput {
    planName: string;
    attrs: Pick<PlanFrontMatter, "status" | "planId">;
    revision?: string;
}

/** Take the version used by the action before opening its confirmation. */
async function observeCheckoutPlan(cwd: string, plan: CheckoutPlanObservationInput): Promise<ObservedCheckoutPlan> {
    let revision = plan.revision;
    let planId = plan.attrs.planId;
    if (!revision) {
        const { plan: current } = await checkoutPlanLocations.inspect(cwd, plan.planName);
        if (!current || current.attrs.status !== plan.attrs.status || (planId && current.attrs.planId !== planId))
            throw new Error("The selected Plan changed. Reload it before applying this action.");
        revision = current.revision;
        planId = current.attrs.planId;
    }
    planStorePreconditions.requireRevision(revision);
    return { planName: plan.planName, planId, revision, status: plan.attrs.status };
}

/** Check the user's observed revision in its original canonical or retained source. */
async function applyObservedPlanEvent(
    cwd: string,
    observed: ObservedCheckoutPlan,
    event: BasicPlanEvent,
    details?: PlanEventDetails,
): Promise<void> {
    await applyCheckoutPlanEvent(cwd, observed, event, details);
}

/** Return the generation committed by readiness in the selected checkout. */
async function applyObservedPlanEventCommit(
    cwd: string,
    observed: ObservedCheckoutPlan,
    event: BasicPlanEvent,
): Promise<ProjectPlanLifecycleResult> {
    const result = await applyCheckoutPlanEvent(
        cwd,
        observed,
        event,
        undefined,
        planStorePreconditions.requireId(observed.planId ?? ""),
    );
    if (result.kind === "retained") throw new Error("Plan event did not return its committed generation.");
    return result.committed;
}

/** Use the committed attributes for a checkout workflow that consumes them immediately. */
async function applyObservedPlanEventAndRead(
    cwd: string,
    observed: ObservedCheckoutPlan,
    event: BasicPlanEvent,
    details?: PlanEventDetails,
): Promise<PlanFrontMatter> {
    const result = await applyCheckoutPlanEvent(cwd, observed, event, details);
    if (result.kind === "retained") return result.attrs;
    const store = checkoutPlanStore.open(cwd);
    if (!store) throw new Error("The selected Plan Store is no longer available.");
    const current = await store.read(result.committed.planId);
    planStorePreconditions.checkRevision(result.committed.revision, current.revision);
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
    planStorePreconditions.requireRevision(observed.revision);
    const planId = normalizePlanId(observed.planId);
    const apply = async (): Promise<CheckoutPlanEventOutcome> => {
        const lifecycle = checkoutPlanAccess.hasCanonicalAccess() && open(cwd);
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
    if (checkoutPlanAccess.hasCanonicalAccess()) return await apply();
    const access = planId && (await checkoutPlanAccess.select(cwd, observed.planName, planId));
    return access ? await checkoutPlanAccess.withAccess(cwd, access, apply, observed.planName) : await apply();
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
            return await run(
                (cwd) => checkoutPlanReview.applyProject(projectId, cwd, planStorePreconditions.requireId(id), request),
                "retained",
            );
        }
        const planId = planStorePreconditions.requireId(id);
        return await run(async (cwd) => {
            planStorePreconditions.requireRevision(request.expectedRevision);

            const { owner, name, retained } = await observeCatalogPlan(planId, request.expectedRevision);
            return await recordProjectPlanEvent(
                {
                    cwd,
                    planName: name,
                    expectedPlanId: planId,
                    event: request.event,
                    expectedRevision: retained?.revision ?? request.expectedRevision,
                    details: basicEventDetails(request.details),
                },
                retained && { owner, document: retained },
            );
        });
    }
    return {
        projectId,
        applyEvent,
        archive: (id, options) =>
            run(async (cwd) => {
                const planId = planStorePreconditions.requireId(id);
                planStorePreconditions.requireRevision(options.expectedRevision);

                return await checkoutPlanArchive.archiveCatalog(cwd, planId, options);
            }),
        restore: (id, expectedRevision) =>
            run(async (cwd) => {
                const planId = planStorePreconditions.requireId(id);
                planStorePreconditions.requireRevision(expectedRevision);

                return await checkoutPlanArchive.restoreCatalog(cwd, planId, expectedRevision);
            }),
    };
}

/** Use the checkout's existing admission without creating a Project. */
function open(cwd: string): ProjectPlanLifecycle | undefined {
    const binding = bindCheckoutPlanLifecycle(cwd);
    return binding && projectPlanLifecycle(binding.projectId, binding.run);
}

/** Lifecycle operations for an already selected or observed checkout Plan. */
export const checkoutPlanLifecycle = {
    open,
    observe: observeCheckoutPlan,
    applyObservedEvent: applyObservedPlanEvent,
    commitObservedEvent: applyObservedPlanEventCommit,
    applyObservedEventAndRead: applyObservedPlanEventAndRead,
    applyWorkflowEvent: applyWorkflowPlanEvent,
} as const;
