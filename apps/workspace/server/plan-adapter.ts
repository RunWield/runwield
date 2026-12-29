import { planTriage } from "@runwield/workflow/state";
import { createHash } from "node:crypto";
import type { OwnerProjects } from "@runwield/owner-coordination";
import {
    PlanStatuses,
    canTransition,
    initialState,
    isComplete,
    transition,
    type PlanState,
    type PlanStatus,
} from "@runwield/plan-lifecycle";
import {
    openPlanStore,
    PlanInUse,
    planBodyHash,
    planRevision,
    type Entry,
    type Plan,
    type ProgressEvent,
} from "@runwield/plan-store";
import { parseProjectId, projects, type Project } from "@runwield/projects";
import {
    checkPlanResume,
    executePlanAction,
    loadPlanActionEvidence,
    type PlanActionName,
} from "@runwield/workflow/plan-actions";
import { PLAN_LIFECYCLE_ACTIONS } from "../constants.ts";

export type WorkspacePlanDetailOptions = { reviewOnly?: boolean; documentName?: string };

interface StatusMetadata {
    status: string;
    label: string;
    description: string;
}

export const STATUS_META: Record<string, StatusMetadata> = {
    [PlanStatuses.DRAFT]: {
        status: PlanStatuses.DRAFT,
        label: "Draft",
        description: "Plans still being shaped.",
    },
    [PlanStatuses.APPROVED]: {
        status: PlanStatuses.APPROVED,
        label: "Approved",
        description: "Approved work not yet queued for execution.",
    },
    [PlanStatuses.READY_FOR_DECOMPOSITION]: {
        status: PlanStatuses.READY_FOR_DECOMPOSITION,
        label: "Ready for Decomposition",
        description: "Epics ready for child Planned Change slicing.",
    },
    [PlanStatuses.READY_FOR_WORK]: {
        status: PlanStatuses.READY_FOR_WORK,
        label: "Ready for Work",
        description: "Executable work ready for an agent.",
    },
    [PlanStatuses.IN_PROGRESS]: {
        status: PlanStatuses.IN_PROGRESS,
        label: "In Progress",
        description: "Work currently underway or reserved.",
    },
    [PlanStatuses.FAILED]: {
        status: PlanStatuses.FAILED,
        label: "Failed",
        description: "Work that needs recovery attention.",
    },
    [PlanStatuses.IMPLEMENTED]: {
        status: PlanStatuses.IMPLEMENTED,
        label: "Implemented",
        description: "Implemented work awaiting validation or closure.",
    },
    validated_ci: {
        status: "validated_ci",
        label: "Implemented",
        description: "Mechanical Validation is complete; AI review is next.",
    },
    [PlanStatuses.REVIEWED]: {
        status: PlanStatuses.REVIEWED,
        label: "Reviewed",
        description: "AI review passed; code review or delivery is next.",
    },
    validated: {
        status: "validated",
        label: "Verified",
        description: "Legacy name for verified delivery.",
    },
    [PlanStatuses.VERIFIED]: {
        status: PlanStatuses.VERIFIED,
        label: "Verified",
        description: "Reviewed work delivered to its target branch, or verified in place for a non-Git project.",
    },
    [PlanStatuses.USER_VERIFIED]: {
        status: PlanStatuses.USER_VERIFIED,
        label: "User Verified",
        description: "Work verified by the user without RunWield Workflow Validation proof.",
    },
    [PlanStatuses.CLOSED_WITHOUT_VERIFICATION]: {
        status: PlanStatuses.CLOSED_WITHOUT_VERIFICATION,
        label: "Closed without Verification",
        description: "Work manually accepted or ended without Workflow Validation.",
    },
    [PlanStatuses.ON_HOLD]: {
        status: PlanStatuses.ON_HOLD,
        label: "On Hold",
        description: "Paused work that should stay out of active planning.",
    },
};

export const ACTION_META = {
    [PLAN_LIFECYCLE_ACTIONS.MOVE_STATUS]: {
        action: PLAN_LIFECYCLE_ACTIONS.MOVE_STATUS,
        label: "Move status",
        description: "Move among manual board statuses through Plan Lifecycle.",
    },
    [PLAN_LIFECYCLE_ACTIONS.USER_VERIFY]: {
        action: PLAN_LIFECYCLE_ACTIONS.USER_VERIFY,
        label: "Mark as User Verified",
        description: "Record user attestation without setting verifiedAt or Delivery Evidence.",
    },
    [PLAN_LIFECYCLE_ACTIONS.CLOSE_WITHOUT_VERIFICATION]: {
        action: PLAN_LIFECYCLE_ACTIONS.CLOSE_WITHOUT_VERIFICATION,
        label: "Close without verification",
        description: "Terminally close without setting verifiedAt.",
    },
    [PLAN_LIFECYCLE_ACTIONS.PUT_ON_HOLD]: {
        action: PLAN_LIFECYCLE_ACTIONS.PUT_ON_HOLD,
        label: "Put on hold",
        description: "Pause this Plan without mutating child Plans.",
    },
    [PLAN_LIFECYCLE_ACTIONS.RESUME_FROM_HOLD]: {
        action: PLAN_LIFECYCLE_ACTIONS.RESUME_FROM_HOLD,
        label: "Resume from hold",
        description: "Resume to the recorded heldFromStatus after Resume Check.",
    },
    [PLAN_LIFECYCLE_ACTIONS.RESET_TO_DRAFT]: {
        action: PLAN_LIFECYCLE_ACTIONS.RESET_TO_DRAFT,
        label: "Reset status to draft",
        description:
            "Clear hold/worktree/recovery metadata after any physical worktree attempt is explicitly resolved.",
    },
};

function sha256Hex(value: string): string {
    return createHash("sha256").update(value).digest("hex");
}

const ACTIVE_STATUSES: string[] = [
    PlanStatuses.DRAFT,
    PlanStatuses.APPROVED,
    PlanStatuses.READY_FOR_DECOMPOSITION,
    PlanStatuses.READY_FOR_WORK,
    PlanStatuses.IN_PROGRESS,
    PlanStatuses.FAILED,
    PlanStatuses.IMPLEMENTED,
    "validated_ci",
    PlanStatuses.REVIEWED,
];
const CLOSED_STATUSES: string[] = [
    PlanStatuses.VERIFIED,
    PlanStatuses.USER_VERIFIED,
    PlanStatuses.CLOSED_WITHOUT_VERIFICATION,
];
const ON_HOLD_STATUSES: string[] = [PlanStatuses.ON_HOLD];
const PLAN_STATUSES = [...ACTIVE_STATUSES, ...CLOSED_STATUSES, ...ON_HOLD_STATUSES];

export const BOARD_SCREENS = {
    active: {
        id: "active",
        path: "/",
        title: "Plan Board",
        eyebrow: "Workspace view",
        description: "Active work grouped by RunWield Plan Status.",
        statuses: ACTIVE_STATUSES,
    },
    closed: {
        id: "closed",
        path: "/closed",
        title: "Closed Plans",
        eyebrow: "Plan Board",
        description: "Terminal Plans separated from day-to-day planning.",
        statuses: CLOSED_STATUSES,
    },
    onHold: {
        id: "onHold",
        path: "/on-hold",
        title: "On Hold",
        eyebrow: "Plan Board",
        description: "Paused Plans that are neither active nor complete.",
        statuses: ON_HOLD_STATUSES,
    },
};

export type PlanReadAvailability = { kind: "ready" } | { kind: "pending"; message: string };

export interface WorkspacePlanMetadata {
    planId?: string;
    title?: string;
    status?: string;
    classification?: string;
    type?: string;
    summary?: string;
    complexity?: string;
    workKind?: string;
    implementedAt?: string;
    executionMode?: string;
    workRecord?: { recordId: string };
    tickets?: WorkspaceTicketReference[];
    createdAt?: string;
    updatedAt?: string;
    parentPlan?: string;
    parentPlanId?: string;
    dependsOn?: string[];
    dependencies?: string[];
    order?: number;
    worktreeStatus?: string;
    worktreeBranch?: string;
    humanReviewMode?: string;
    closedWithoutVerificationReason?: string;
    closedWithoutVerificationAt?: string;
    userVerifiedAt?: string;
    userVerificationNote?: string;
    verifiedAt?: string;
    heldFromStatus?: string;
    heldAt?: string;
    holdReason?: string;
    failureReason?: string;
    failedAt?: string;
    epicCompletionMode?: string;
    epicDoneEnoughSummary?: string;
    epicDoneEnoughAt?: string;
    executionAgent?: string;
    validationPhase?: "mechanical" | "semantic" | "delivery";
    deliveryEvidence?: { mode: string; landingBranch?: string; commit?: string };
}

export interface WorkspaceTicketReference {
    url: string;
}

export interface WorkspacePlanDocument {
    resource: "plan";
    planId: string;
    planName: string;
    body: string;
    revision: string;
    bodyHash: string;
    writable: boolean;
    documents: { name: "plan"; role: "Plan body" }[];
}

export interface WorkspacePlanDependency {
    dependency: string;
    planId: string;
    name: string;
    status: string | null;
    state: "missing" | "unverified" | "verified";
}

export interface WorkspacePlanDiagnostic {
    kind: "malformed";
    name: string;
    planId: string;
    relativePath: string;
    message: string;
}

function isKnownStatus(status: string): status is PlanStatus {
    return status !== "validated_ci" && PLAN_STATUSES.includes(status);
}

function statusOption(status: string) {
    const meta = STATUS_META[status] || { status, label: status, description: "" };
    return { status, label: meta.label, description: meta.description };
}

function lifecycleActionsForAttrs(attrs: WorkspacePlanMetadata, savedState?: PlanState) {
    const status = attrs.status && isKnownStatus(attrs.status) ? attrs.status : PlanStatuses.DRAFT;
    const heldFromStatus = attrs.heldFromStatus;
    const state: PlanState = savedState ?? {
        ...initialState(),
        status,
        heldFromStatus: heldFromStatus && isKnownStatus(heldFromStatus) ? heldFromStatus : null,
    };
    const allowedManualTargetStatuses = ACTIVE_STATUSES.filter(
        (target): target is PlanStatus =>
            isKnownStatus(target) &&
            target !== status &&
            target !== PlanStatuses.DRAFT &&
            canTransition(state, { type: "manual_move", status: target }),
    );
    return {
        metadata: ACTION_META,
        allowedManualTargetStatuses,
        manualTargetOptions: allowedManualTargetStatuses.map(statusOption),
        canCloseWithoutVerification: !CLOSED_STATUSES.includes(status),
        // A draft has no approved work to verify.
        canUserVerify:
            status !== PlanStatuses.DRAFT &&
            canTransition(state, { type: "user_verify", at: "", note: "User verified." }),
        canPutOnHold:
            status !== PlanStatuses.ON_HOLD &&
            canTransition(state, { type: "set_status", status: PlanStatuses.ON_HOLD }),
        canResumeFromHold: status === PlanStatuses.ON_HOLD && state.heldFromStatus !== null,
        canResetToDraft:
            status === PlanStatuses.ON_HOLD && canTransition(state, { type: "set_status", status: PlanStatuses.DRAFT }),
        blockedReasons: {
            move_status: "Plan Lifecycle does not allow that status change.",
            user_verify: "This Plan cannot be marked User Verified in its current status.",
            close_without_verification: "This Plan is already closed.",
            put_on_hold: "This Plan cannot be put on hold in its current status.",
            resume_from_hold: "This Plan has no saved status to resume.",
            reset_to_draft: "Only on-hold Plans can be reset to draft here.",
        },
        terminalMessage: CLOSED_STATUSES.includes(status) ? "This Plan is closed." : "",
        holdMessage: status === PlanStatuses.ON_HOLD ? "On-hold Plans can be resumed or reset to draft." : "",
        dnd: {
            cardId: `plan-${attrs.planId || ""}`,
            allowedTargetStatuses: allowedManualTargetStatuses,
        },
    };
}

interface ColumnsForStatusesOptions {
    topLevelOnly?: boolean;
}

interface SerializePlanErrorResult {
    error: string;
    repair: string;
    blockedReason?: string;
}

interface PlanSummaryResource {
    planId: string;
    planName?: string;
    name: string;
    relativePath: string;
    attrs: WorkspacePlanMetadata;
    revision?: string;
    readAvailability?: PlanReadAvailability;
    state?: PlanState;
}

export interface PlanDetailResource extends PlanSummaryResource {
    body?: string;
    markdown?: string;
    packageDocument?: WorkspacePlanDocument;
    bodyHash?: string;
    workspaceKey?: string;
    capabilities?: PlanDetailCapabilities;
}

interface PlanDetailCapabilities {
    bodyEditing?: boolean;
}

type BoardPlan = Pick<WorkspacePlanSummary, "name" | "status"> & {
    attrs: WorkspacePlanMetadata;
    hierarchyRole: string;
} & Partial<
        Pick<
            WorkspacePlanSummary,
            "planId" | "parentPlanId" | "isEpic" | "blockedByDependencies" | "missingDependencyCount"
        >
    >;
export type WorkspacePlanSummary = ReturnType<typeof serializePlanSummary>;
type WorkspacePlanDetail = ReturnType<typeof serializePlanDetail>;

export function serializePlanSummary(resource: PlanSummaryResource) {
    const attrs = { ...resource.attrs, planId: resource.planId };
    const status = attrs.status || PlanStatuses.DRAFT;
    const isEpic = attrs.classification === "PROJECT";
    const isChild = Boolean(attrs.parentPlanId || attrs.parentPlan);
    return {
        planId: resource.planId,
        readAvailability: resource.readAvailability ?? { kind: "ready" as const },
        revision: resource.revision || "",
        planName: resource.planName || resource.name,
        name: resource.planName || resource.name,
        attrs,
        relativePath: resource.relativePath,
        status,
        statusLabel: statusOption(status).label,
        actions: resource.readAvailability?.kind === "pending" ? null : lifecycleActionsForAttrs(attrs, resource.state),
        classification: attrs.classification || "PLANNED_CHANGE",
        title: attrs.title || resource.planName || resource.name,
        summary: attrs.summary || "",
        complexity: attrs.complexity || "",
        createdAt: attrs.createdAt || "",
        parentPlan: attrs.parentPlan || "",
        dependsOn: attrs.dependencies ?? attrs.dependsOn ?? [],
        dependencies: attrs.dependencies ?? [],
        worktreeStatus: attrs.worktreeStatus || "",
        worktreeBranch: attrs.worktreeBranch || "",
        humanReviewMode: attrs.humanReviewMode || "",
        closedWithoutVerificationReason: attrs.closedWithoutVerificationReason || "",
        userVerifiedAt: attrs.userVerifiedAt || "",
        userVerificationNote: attrs.userVerificationNote || "",
        heldFromStatus: attrs.heldFromStatus || "",
        heldAt: attrs.heldAt || "",
        holdReason: attrs.holdReason || "",
        failureReason: attrs.failureReason || "",
        failedAt: attrs.failedAt || "",
        workRecord: attrs.workRecord ?? null,
        epicCompletionMode: attrs.epicCompletionMode || "",
        epicDoneEnoughSummary: attrs.epicDoneEnoughSummary || "",
        epicDoneEnoughAt: attrs.epicDoneEnoughAt || "",
        doneEnough: attrs.epicCompletionMode === "done_enough",
        isEpic,
        isChild,
        hierarchyRole: isEpic
            ? "epic"
            : isChild && !attrs.parentPlan
              ? "orphan-child"
              : isChild
                ? "child"
                : "top-level",
        parentResolved: !isChild || Boolean(attrs.parentPlan),
        parentPlanId: attrs.parentPlanId || "",
        orphanReason: isChild && !attrs.parentPlan ? "The parent Plan could not be found." : "",
        dependencyStates: [] as WorkspacePlanDependency[],
        blockedByDependencies: false,
        missingDependencyCount: 0,
        unverifiedDependencyCount: 0,
    };
}

function groupPlanHierarchy<T extends BoardPlan>(plans: T[]) {
    const epics = plans.filter((plan) => plan.isEpic);
    const standalone = plans.filter((plan) => plan.hierarchyRole === "top-level");
    const orphanChildren = plans.filter((plan) => plan.hierarchyRole === "orphan-child");
    const childrenByParent = new Map<string, T[]>();
    for (const plan of plans.filter((candidate) => candidate.hierarchyRole === "child")) {
        const parent = plan.parentPlanId || plan.attrs.parentPlan || "";
        const children = childrenByParent.get(parent) || [];
        children.push(plan);
        childrenByParent.set(parent, children);
    }
    for (const children of childrenByParent.values()) {
        children.sort(
            (left, right) =>
                (left.attrs.order ?? Number.MAX_SAFE_INTEGER) - (right.attrs.order ?? Number.MAX_SAFE_INTEGER) ||
                left.name.localeCompare(right.name),
        );
    }
    return { epics, standalone, orphanChildren, childrenByParent };
}

export function countChildPlanProgress(children: readonly Pick<BoardPlan, "status">[]) {
    const verified = children.filter((plan) => plan.status === PlanStatuses.VERIFIED).length;
    const userVerified = children.filter((plan) => plan.status === PlanStatuses.USER_VERIFIED).length;
    const active = children.filter((plan) => ACTIVE_STATUSES.some((status) => status === plan.status)).length;
    const byStatus: Record<string, number> = {};
    for (const child of children) byStatus[child.status] = (byStatus[child.status] || 0) + 1;
    return {
        total: children.length,
        verified,
        userVerified,
        active,
        failed: byStatus[PlanStatuses.FAILED] || 0,
        remaining: children.length - verified - userVerified,
        byStatus,
    };
}

function annotatePlanDependencies(plans: WorkspacePlanSummary[], allPlans: Map<string, Plan>) {
    return plans.map((plan) => {
        const dependencyStates = plan.dependsOn.map((id): WorkspacePlanDependency => {
            const dependency = allPlans.get(id);
            const status = dependency?.state.status ?? null;
            return {
                dependency: id,
                planId: id,
                name: dependency?.name ?? id,
                status,
                state: !status ? "missing" : isComplete(status) ? "verified" : "unverified",
            };
        });
        const missingDependencyCount = dependencyStates.filter((dependency) => dependency.state === "missing").length;
        const unverifiedDependencyCount = dependencyStates.filter(
            (dependency) => dependency.state === "unverified",
        ).length;
        return {
            ...plan,
            dependencyStates,
            missingDependencyCount,
            unverifiedDependencyCount,
            blockedByDependencies: missingDependencyCount + unverifiedDependencyCount > 0,
        };
    });
}

function topLevelCardsForStatus<T extends BoardPlan>(plans: T[], status: string) {
    return plans.filter(
        (plan) => String(plan.status) === status && (plan.isEpic || plan.hierarchyRole === "top-level"),
    );
}

function orphanCardsForStatus<T extends BoardPlan>(plans: T[], status: string) {
    return plans.filter((plan) => String(plan.status) === status && plan.hierarchyRole === "orphan-child");
}

type EnrichedChild = Pick<BoardPlan, "status" | "blockedByDependencies" | "missingDependencyCount">;

function childHealth<T extends EnrichedChild>(children: T[]) {
    return {
        failed: children.filter((child) => child.status === PlanStatuses.FAILED),
        held: children.filter((child) => child.status === PlanStatuses.ON_HOLD),
        blocked: children.filter((child) => child.blockedByDependencies),
        missingDependencies: children.filter((child) => (child.missingDependencyCount ?? 0) > 0),
        implemented: children.filter(
            (child) =>
                child.status === PlanStatuses.IMPLEMENTED ||
                child.status === "validated_ci" ||
                child.status === PlanStatuses.REVIEWED,
        ),
    };
}

function columnsForStatuses<T extends BoardPlan>(
    plans: T[],
    statuses: string[],
    options: ColumnsForStatusesOptions = {},
) {
    return statuses.map((status) => {
        const cards = options.topLevelOnly
            ? topLevelCardsForStatus(plans, status)
            : plans.filter((plan) => String(plan.status) === status && plan.hierarchyRole !== "orphan-child");
        const orphanChildren = orphanCardsForStatus(plans, status);
        const meta = STATUS_META[status] || {
            status,
            label: status,
            description: "",
        };
        return {
            ...meta,
            cards,
            orphanChildren,
            count: cards.length,
            repairCount: orphanChildren.length,
        };
    });
}

export function buildBoardScreen<T extends BoardPlan>(plans: T[], screenId: keyof typeof BOARD_SCREENS) {
    const screen = BOARD_SCREENS[screenId];
    const hierarchy = groupPlanHierarchy(plans);
    const childrenByParent = hierarchy.childrenByParent;
    const enrichedPlans = plans.map((plan) => {
        if (!plan.isEpic) return plan;
        const children = childrenByParent.get(plan.planId || plan.name) || [];
        return {
            ...plan,
            childProgress: countChildPlanProgress(children),
            childHealth: childHealth(children),
            childCount: children.length,
        };
    });
    return {
        ...screen,
        columns: columnsForStatuses(enrichedPlans, screen.statuses, { topLevelOnly: true }),
        orphanChildren: screen.statuses.flatMap((status) => orphanCardsForStatus(enrichedPlans, status)),
    };
}

export function buildWorkspaceBoard<T extends BoardPlan>(plans: T[]) {
    return {
        active: buildBoardScreen(plans, "active"),
        closed: buildBoardScreen(plans, "closed"),
        onHold: buildBoardScreen(plans, "onHold"),
    };
}

export function serializePlanDetail(resource: PlanDetailResource, plans?: WorkspacePlanSummary[]) {
    const summary = plans?.find((plan) => plan.planId === resource.planId) || serializePlanSummary(resource);
    return {
        ...summary,
        frontMatter: { ...resource.attrs },
        workRecord: resource.attrs.workRecord ?? null,
        packageDocument: resource.packageDocument,
        body: resource.body || "",
        bodyHash: resource.bodyHash || "",
        revision: resource.revision || summary.revision || "",
        workspaceKey: resource.workspaceKey || "",
        capabilities: resource.capabilities || { bodyEditing: false },
        markdown: resource.markdown || "",
        readOnly: true,
    };
}

function serializeEpicDetail(epic: WorkspacePlanDetail, plans: WorkspacePlanSummary[]) {
    const hierarchy = groupPlanHierarchy(plans);
    const children = hierarchy.childrenByParent.get(epic.planId) || [];
    return {
        ...epic,
        detailKind: "epic",
        childProgress: countChildPlanProgress(children),
        childHealth: childHealth(children),
        childColumns: columnsForStatuses(children, [...ACTIVE_STATUSES, ...CLOSED_STATUSES, ...ON_HOLD_STATUSES]),
        children,
    };
}

function serializeNonEpicDetail(plan: WorkspacePlanDetail, plans: WorkspacePlanSummary[]) {
    const parent = plans.find((candidate) => candidate.planId === plan.parentPlanId);
    return { ...plan, detailKind: "plan", inheritedEpicTickets: parent?.attrs.tickets ?? [] };
}

export function serializePlanError<ErrorValue>(error: ErrorValue): SerializePlanErrorResult {
    const message = (error instanceof Error ? error.message : String(error)).replace(
        /(^|[\s("'`=:])(?:[A-Za-z]:)?[\/][^\s"'`<>)]*/g,
        "$1[workspace path]",
    );
    return {
        error: message,
        repair:
            error instanceof PlanInUse
                ? "Return to the client working on this Plan or take over from a working client."
                : "Check the saved Project and reload the Plan.",
    };
}

export function openWorkspaceProject(cwd: string) {
    const project = projects.inspect(cwd);
    if (!project) throw new Error("Project not found.");
    return project;
}

export function openRegisteredWorkspaceProject(projectId: string, registry: Pick<OwnerProjects, "requireActiveRoot">) {
    const id = parseProjectId(projectId);
    if (!id) throw new Error("Project not found.");
    const project = openWorkspaceProject(registry.requireActiveRoot(id));
    if (project.id !== id) throw new Error("Project not found.");
    return project;
}

function projectPlanResource(plan: Plan, parent?: Entry): PlanDetailResource {
    const { state, settings } = plan;
    const validation = planTriage(plan);
    const completion = state.completion;
    const publication = state.publication;
    const planStatus =
        state.status === PlanStatuses.IMPLEMENTED && state.validation.status === "passed"
            ? "validated_ci"
            : state.status;
    const bodyHash = planBodyHash(plan.body);
    const revision = planRevision(plan);
    return {
        planId: plan.id,
        name: plan.name,
        relativePath: parent ? `${parent.name} / ${plan.name}` : plan.name,
        revision,
        body: plan.body,
        markdown: plan.body,
        bodyHash,
        state,
        packageDocument: {
            resource: "plan",
            planId: plan.id,
            planName: plan.name,
            body: plan.body,
            bodyHash,
            revision,
            writable: !plan.archived,
            documents: [{ name: "plan", role: "Plan body" }],
        },
        attrs: {
            planId: plan.id,
            title: plan.body.match(/^#\s+(.+)$/m)?.[1]?.trim() || plan.name,
            status: planStatus,
            classification: plan.type === "change" ? "PLANNED_CHANGE" : "PROJECT",
            type: plan.type === "change" ? undefined : plan.type,
            workKind: typeof settings.workKind === "string" ? settings.workKind : undefined,
            summary: typeof settings.summary === "string" ? settings.summary : undefined,
            complexity: typeof settings.complexity === "string" ? settings.complexity : undefined,
            order: typeof settings.order === "number" ? settings.order : undefined,
            executionAgent: typeof settings.executionAgent === "string" ? settings.executionAgent : undefined,
            parentPlan: parent?.name,
            parentPlanId: plan.parentId,
            dependencies: plan.dependencies,
            heldFromStatus: state.heldFromStatus ?? undefined,
            heldAt: state.heldAt,
            holdReason: state.holdReason,
            closedWithoutVerificationReason: state.closedWithoutVerificationReason,
            closedWithoutVerificationAt: state.closedAt,
            verifiedAt: completion?.kind === "runwield" ? completion.at : undefined,
            userVerifiedAt: completion?.kind === "user" ? completion.at : undefined,
            userVerificationNote: completion?.kind === "user" ? completion.note : undefined,
            failureReason:
                state.validation.status === "failed" && !validation.validationCiSkipped
                    ? state.validation.reason
                    : publication.status === "failed"
                      ? publication.reason
                      : undefined,
            deliveryEvidence:
                publication.status === "published"
                    ? { mode: "published", landingBranch: publication.landingBranch, commit: publication.commit }
                    : publication.status === "in_place"
                      ? { mode: "in_place" }
                      : undefined,
            validationPhase: validation.validationPhase ?? (
                state.status === PlanStatuses.IMPLEMENTED
                    ? state.validation.status === "passed"
                        ? "semantic"
                        : "mechanical"
                    : state.status === PlanStatuses.REVIEWED
                      ? "delivery"
                      : undefined),
        },
    };
}

type WorkspaceStore = ReturnType<typeof openPlanStore>;

export function draftPlanActionBlocker(plan: Plan) {
    if (plan.archived || plan.state.status !== PlanStatuses.DRAFT || plan.state.completion)
        return "This Plan is no longer an active draft. Refresh its progress.";
    if (plan.state.executionResetPending)
        return "Finish the saved worktree reset before continuing planning or opening review.";
    return null;
}

export async function readWorkspacePlan(store: WorkspaceStore, planId: string) {
    const plan = await store.plans.get(planId);
    if (plan.id !== planId || plan.archived) throw new Error("Plan not found.");
    return plan;
}

export async function loadWorkspacePlanCatalog(store: WorkspaceStore) {
    const [active, archived] = await Promise.all([store.plans.list(), store.plans.list(true)]);
    const entries = new Map([...active, ...archived].map((entry) => [entry.id, entry]));
    const diagnostics: WorkspacePlanDiagnostic[] = [];
    const saved = new Map<string, Plan>();
    for (const entry of active) {
        try {
            saved.set(entry.id, await store.plans.get(entry.id));
        } catch (error) {
            diagnostics.push({
                kind: "malformed",
                name: entry.name,
                planId: entry.id,
                relativePath: entry.name,
                message: serializePlanError(error).error,
            });
        }
    }
    const resources = active.flatMap((entry) => {
        const plan = saved.get(entry.id);
        return plan && !plan.archived
            ? [projectPlanResource(plan, plan.parentId ? entries.get(plan.parentId) : undefined)]
            : [];
    });
    const archivedIds = new Set(archived.map((entry) => entry.id));
    const archivedDependencies = new Set(
        resources.flatMap((resource) => resource.attrs.dependencies ?? []).filter((id) => archivedIds.has(id)),
    );
    for (const id of archivedDependencies) {
        try {
            saved.set(id, await store.plans.get(id));
        } catch (error) {
            const entry = entries.get(id)!;
            diagnostics.push({
                kind: "malformed",
                name: entry.name,
                planId: id,
                relativePath: entry.name,
                message: serializePlanError(error).error,
            });
        }
    }
    const plans = annotatePlanDependencies(resources.map(serializePlanSummary), saved);
    return { resources, plans, diagnostics };
}

export async function loadPlanSummaries(cwd: string) {
    return (await loadPlanSummaryCatalog(cwd)).plans;
}

export async function loadPlanSummaryCatalog(cwd: string) {
    const { plans, diagnostics } = await loadWorkspacePlanCatalog(openPlanStore(openWorkspaceProject(cwd)));
    return { plans, diagnostics };
}

export function loadPlanDetail(cwd: string, planId: string) {
    return loadWorkspaceDetail(cwd, planId);
}

export async function loadWorkspaceDetail(cwd: string, planId: string, options: WorkspacePlanDetailOptions = {}) {
    return await loadProjectWorkspaceDetail(openWorkspaceProject(cwd), planId, options);
}

export async function loadRegisteredWorkspaceDetail(
    projectId: string,
    registry: Pick<OwnerProjects, "requireActiveRoot">,
    planId: string,
    options: WorkspacePlanDetailOptions = {},
) {
    return await loadProjectWorkspaceDetail(
        openRegisteredWorkspaceProject(projectId, registry),
        planId,
        options,
        false,
    );
}

async function loadProjectWorkspaceDetail(
    project: Project,
    planId: string,
    options: WorkspacePlanDetailOptions,
    bodyEditing = true,
) {
    if (options.documentName) throw new Error("Plan document not found.");
    const store = openPlanStore(project);
    const plan = await readWorkspacePlan(store, planId);
    const parent = plan.parentId ? (await store.plans.list()).find((entry) => entry.id === plan.parentId) : undefined;
    const resource = projectPlanResource(plan, parent);
    resource.workspaceKey = sha256Hex(project.id);
    resource.capabilities = { bodyEditing: bodyEditing && !options.reviewOnly && plan.type === "change" };
    const [{ plans }, records] = await Promise.all([loadWorkspacePlanCatalog(store), store.workRecords.list()]);
    const record = records.find((entry) => entry.planIds.includes(plan.id));
    if (record) resource.attrs.workRecord = { recordId: record.id };
    return projectWorkspaceDetail(resource, plans);
}

export function projectWorkspaceDetail(resource: PlanDetailResource, plans: WorkspacePlanSummary[]) {
    const detail = serializePlanDetail(resource, plans);
    return detail.isEpic ? serializeEpicDetail(detail, plans) : serializeNonEpicDetail(detail, plans);
}

export class StaleWorkspacePlanBodyError extends Error {
    constructor(readonly currentBodyHash: string) {
        super("The Plan changed since you opened it. Reload before saving.");
    }
}

export async function saveWorkspacePlanBody(
    cwd: string,
    planId: string,
    body: string,
    expectedBodyHash: string | undefined,
    expectedRevision: string,
    allowProjectPlan = false,
) {
    const project = openWorkspaceProject(cwd);
    const store = openPlanStore(project);
    await readWorkspacePlan(store, planId);
    const writer = await store.plans.lock(planId, "Workspace");
    try {
        const current = await readWorkspacePlan(store, planId);
        if (current.type !== "change" && !allowProjectPlan)
            throw new Error("Project Plan bodies cannot be edited here.");
        if (
            (expectedBodyHash !== undefined && planBodyHash(current.body) !== expectedBodyHash) ||
            planRevision(current) !== expectedRevision
        ) {
            throw new StaleWorkspacePlanBodyError(planBodyHash(current.body));
        }
        await store.plans.write({ id: current.id, body, expectedHash: planBodyHash(current.body) }, writer);
    } finally {
        await store.plans.unlock(writer);
    }
    return await loadProjectWorkspaceDetail(project, planId, {});
}

export interface ResumeCheck {
    ok: boolean;
    warnings: string[];
    failures: string[];
    message: string;
}

export async function runWorkspaceResumeCheck(
    cwd: string,
    attrs: Pick<WorkspacePlanMetadata, "planId" | "status" | "heldFromStatus">,
): Promise<ResumeCheck> {
    if (!attrs.planId) throw new Error("A Plan ID is required for the Resume Check.");
    return await checkPlanResume(openWorkspaceProject(cwd), attrs.planId);
}

export interface WorkspaceLifecycleRequest {
    action?: string;
    expectedRevision?: string;
    targetStatus?: string;
    holdReason?: string;
    acceptResumeWarnings?: boolean;
    closedWithoutVerificationReason?: string;
    userVerificationNote?: string;
}

function workspaceLifecycleEvent(state: PlanState, request: WorkspaceLifecycleRequest | null) {
    let event: ProgressEvent;
    let message: string;
    const at = new Date().toISOString();
    switch (request?.action) {
        case PLAN_LIFECYCLE_ACTIONS.MOVE_STATUS: {
            const status = request.targetStatus;
            if (!status || !isKnownStatus(status)) throw new Error("Unknown or missing targetStatus.");
            if (
                !lifecycleActionsForAttrs({ status: state.status }, state).allowedManualTargetStatuses.includes(status)
            ) {
                throw new Error(`Cannot manually move this Plan to ${statusOption(status).label}.`);
            }
            event = { type: "set_status", status };
            message = `Plan moved to ${statusOption(status).label}.`;
            break;
        }
        case PLAN_LIFECYCLE_ACTIONS.USER_VERIFY:
            if (typeof request.userVerificationNote !== "string" || !request.userVerificationNote.trim()) {
                throw new Error("A User Verification note is required.");
            }
            event = { type: "user_verify", at, note: request.userVerificationNote.trim() };
            message = "Plan marked User Verified.";
            break;
        case PLAN_LIFECYCLE_ACTIONS.CLOSE_WITHOUT_VERIFICATION:
            if (
                typeof request.closedWithoutVerificationReason !== "string" ||
                !request.closedWithoutVerificationReason.trim()
            ) {
                throw new Error("A close-without-verification reason is required.");
            }
            event = {
                type: "set_status",
                status: PlanStatuses.CLOSED_WITHOUT_VERIFICATION,
                reason: request.closedWithoutVerificationReason.trim(),
                at,
            };
            message = "Plan closed without verification.";
            break;
        case PLAN_LIFECYCLE_ACTIONS.PUT_ON_HOLD:
            event = {
                type: "set_status",
                status: PlanStatuses.ON_HOLD,
                reason: typeof request.holdReason === "string" ? request.holdReason.trim() : undefined,
                at,
            };
            message = "Plan put on hold.";
            break;
        case PLAN_LIFECYCLE_ACTIONS.RESUME_FROM_HOLD:
            if (state.status !== PlanStatuses.ON_HOLD || !state.heldFromStatus)
                throw new Error("The Plan has no saved status to resume.");
            event = { type: "set_status", status: state.heldFromStatus };
            message = `Plan resumed to ${statusOption(state.heldFromStatus).label}.`;
            break;
        case PLAN_LIFECYCLE_ACTIONS.RESET_TO_DRAFT:
            if (state.status !== PlanStatuses.ON_HOLD)
                throw new Error("Only on-hold Plans can be reset to draft here.");
            event = { type: "set_status", status: PlanStatuses.DRAFT };
            message = "Plan reset to draft.";
            break;
        default:
            throw new Error("Unknown lifecycle action.");
    }
    return { event, message };
}

export function applyWorkspaceLifecycleActionInMemory(
    plan: WorkspacePlanSummary,
    payload: WorkspaceLifecycleRequest | null,
) {
    const { attrs } = plan;
    const state: PlanState = {
        ...initialState(),
        status: attrs.status && isKnownStatus(attrs.status) ? attrs.status : PlanStatuses.DRAFT,
        heldFromStatus: attrs.heldFromStatus && isKnownStatus(attrs.heldFromStatus) ? attrs.heldFromStatus : null,
    };
    const { event, message } = workspaceLifecycleEvent(state, payload);
    const next = transition(state, event);
    const completion = next.completion;
    const updated = {
        ...attrs,
        status: next.status,
        heldFromStatus: next.heldFromStatus ?? undefined,
        heldAt: next.heldAt,
        holdReason: next.holdReason,
        closedWithoutVerificationReason: next.closedWithoutVerificationReason,
        closedWithoutVerificationAt: next.closedAt,
        userVerifiedAt: completion?.kind === "user" ? completion.at : undefined,
        userVerificationNote: completion?.kind === "user" ? completion.note : undefined,
    };
    return {
        plan: { ...plan, ...serializePlanSummary({ ...plan, attrs: updated, state: next }) },
        message,
    };
}

export async function applyWorkspaceLifecycleAction(
    cwd: string,
    planId: string,
    request: WorkspaceLifecycleRequest | null,
) {
    if (typeof request?.expectedRevision !== "string")
        throw new Error("Workspace lifecycle action requires expectedRevision.");
    const project = openWorkspaceProject(cwd);
    const store = openPlanStore(project);
    const current = await readWorkspacePlan(store, planId);
    const action = workspaceLifecycleEvent(current.state, request);
    const observed = await loadPlanActionEvidence(cwd, planId);
    if (observed.kind !== "success") {
        return { blocked: true, status: 409, body: { error: serializePlanError(observed.message).error } };
    }
    let resumeCheck: ResumeCheck | undefined;
    if (request.action === PLAN_LIFECYCLE_ACTIONS.RESUME_FROM_HOLD) {
        resumeCheck = await runWorkspaceResumeCheck(cwd, {
            planId,
            status: current.state.status,
            heldFromStatus: current.state.heldFromStatus ?? undefined,
        });
        if (!resumeCheck.ok || (resumeCheck.warnings.length && !request.acceptResumeWarnings)) {
            return { blocked: true, status: 409, body: { error: resumeCheck.message, resumeCheck } };
        }
    }
    const result = await executePlanAction(cwd, {
        ...request,
        planId,
        action: request.action as PlanActionName,
        expectedRevision: request.expectedRevision,
        expectedStatus: observed.evidence.status,
        expectedWorktree: observed.evidence.worktree,
    });
    if (result.kind !== "success") {
        return { blocked: true, status: 409, body: { error: serializePlanError(result.message).error } };
    }
    let message = action.message;
    if (request.action === PLAN_LIFECYCLE_ACTIONS.USER_VERIFY) {
        try {
            const { openNativeWorkRecordRecording } = await import("@runwield/session-runtime/host/work-records");
            const result = await openNativeWorkRecordRecording(cwd, { store }).automatic(planId);
            message = `${message} ${result.message}`;
        } catch (error) {
            message = `${message} Work Record recording failed. ${serializePlanError(error).error}`;
        }
    }
    return {
        blocked: false,
        body: {
            plan: await loadWorkspaceDetail(cwd, planId),
            board: await loadBoard(cwd),
            actions: ACTION_META,
            message,
            resumeCheck,
        },
    };
}

function hierarchyForPlans<T extends BoardPlan>(plans: T[], statuses: string[]) {
    const hierarchy = groupPlanHierarchy(plans);
    const allowed = new Set(statuses);
    const hasAllowedStatus = (plan: T) => allowed.has(String(plan.status));
    return {
        epics: hierarchy.epics
            .map((epic) => {
                const allChildren = hierarchy.childrenByParent.get(epic.planId || epic.name) || [];
                const children = allChildren.filter(hasAllowedStatus);
                return {
                    ...epic,
                    childProgress: countChildPlanProgress(allChildren),
                    childHealth: childHealth(allChildren),
                    children,
                };
            })
            .filter((epic) => hasAllowedStatus(epic) || epic.children.length > 0),
        standalone: hierarchy.standalone.filter(hasAllowedStatus),
        orphanChildren: hierarchy.orphanChildren.filter(hasAllowedStatus),
    };
}

export function buildBoardGroups<T extends BoardPlan>(plans: T[]) {
    return {
        active: hierarchyForPlans(plans, ACTIVE_STATUSES),
        closed: hierarchyForPlans(plans, CLOSED_STATUSES),
        onHold: hierarchyForPlans(plans, ON_HOLD_STATUSES),
    };
}

export async function loadBoard(cwd: string) {
    return buildBoardFromCatalog(await loadPlanSummaryCatalog(cwd));
}

export async function loadRegisteredProjectBoard(
    projectId: string,
    registry: Pick<OwnerProjects, "requireActiveRoot">,
) {
    return buildBoardFromCatalog(await loadRegisteredPlanSummaryCatalog(projectId, registry));
}

export async function loadRegisteredPlanSummaryCatalog(
    projectId: string,
    registry: Pick<OwnerProjects, "requireActiveRoot">,
) {
    const store = openPlanStore(openRegisteredWorkspaceProject(projectId, registry));
    const { plans, diagnostics } = await loadWorkspacePlanCatalog(store);
    return { plans, diagnostics };
}

function buildBoardFromCatalog({ plans, diagnostics }: Awaited<ReturnType<typeof loadPlanSummaryCatalog>>) {
    return { plans, groups: buildBoardGroups(plans), screens: buildWorkspaceBoard(plans), diagnostics };
}

export function workspaceMetadata(cwd: string) {
    return {
        projectName: cwd.split(/[\\/]/).filter(Boolean).at(-1) || cwd,
        readOnly: true,
        supportedViews: ["active", "closed", "on-hold"],
        statuses: {
            active: ACTIVE_STATUSES,
            closed: CLOSED_STATUSES,
            onHold: ON_HOLD_STATUSES,
        },
        capabilities: {
            board: true,
            detail: true,
            epicDetail: true,
            markdownView: true,
            mutations: true,
            lifecycleActions: true,
            dragDrop: true,
            bodyEditing: true,
        },
    };
}
