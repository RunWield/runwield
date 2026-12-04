import { checkoutPlanDocuments } from "@runwield/plans/checkout-plan-documents";
import type { PlanResource } from "@runwield/plans/project-plan-catalog";
import { inspectCheckoutWorktrees } from "@runwield/project-runtime/retained-worktrees";
import { plans } from "@runwield/plans";
import { parseProjectId, type ProjectRegistry } from "@runwield/projects";
import type { WorkRecordMnemotecaPort } from "@runwield/plans/work-record-mnemoteca";
import type { PlanActionName } from "@runwield/workflow/plan-actions";
import { loadPlanDetail as readPlanDetail } from "../../../plan-store/index.ts";
import { checkoutPlanAccess } from "@runwield/plans/checkout-access";

/**
 * Server-only Plan adapter for the read-only Workspace.
 */

import {
    type PlanFrontMatter,
    countChildPlanProgress,
    groupPlanHierarchy,
    isChildFeaturePlan,
    isProjectPlan,
    resolveSiblingChildPlanDependencyStates,
} from "@runwield/plans/format";
import {
    editCheckoutPlanBody,
    openRegisteredPlanDocuments,
    readCheckoutPlanDisplayCatalog,
} from "../../../plan-store/index.ts";
import { openProjectPlanStore } from "@runwield/plans/store";
import {
    type PlanEvent,
    type PlanEventDetails,
    type PlanStatus,
    ACTIVE_PLAN_STATUSES as ACTIVE_STATUSES,
    CLOSED_PLAN_STATUSES as CLOSED_STATUSES,
    ON_HOLD_PLAN_STATUSES as ON_HOLD_STATUSES,
    PLAN_STATUSES,
} from "@runwield/plans/lifecycle";
import { isSharedPlanLocked, SHARED_PLAN_LOCK_REPAIR, SharedPlanLockError } from "@runwield/plans/collaboration-lock";
import { getWorktreeStatus, inspectExecutionWorktreeMergeRisk } from "@runwield/project-runtime/retained-worktree-git";
import {
    autoGenerateWorkRecordForCompletedPlan,
    formatWorkRecordAutoGenerationResult,
} from "../../../shared/work-records/auto-generation.ts";
import { executePlanAction } from "../../../plan-store/index.ts";
import { loadPlanActionEvidence } from "@runwield/plans/workflow-observations";
import { PLAN_LIFECYCLE_ACTIONS } from "../constants.ts";

export type WorkspacePlanDetailOptions = { reviewOnly?: boolean; documentName?: string };

interface StatusMetadata {
    status: string;
    label: string;
    description: string;
}

export const STATUS_META: Record<string, StatusMetadata> = {
    draft: {
        status: "draft",
        label: "Draft",
        description: "Plans still being shaped.",
    },
    approved: {
        status: "approved",
        label: "Approved",
        description: "Approved work not yet queued for execution.",
    },
    ready_for_decomposition: {
        status: "ready_for_decomposition",
        label: "Ready for Decomposition",
        description: "Epics ready for child Planned Change slicing.",
    },
    ready_for_work: {
        status: "ready_for_work",
        label: "Ready for Work",
        description: "Executable work ready for an agent.",
    },
    in_progress: {
        status: "in_progress",
        label: "In Progress",
        description: "Work currently underway or reserved.",
    },
    failed: {
        status: "failed",
        label: "Failed",
        description: "Work that needs recovery attention.",
    },
    implemented: {
        status: "implemented",
        label: "Implemented",
        description: "Implemented work awaiting validation or closure.",
    },
    validated_ci: {
        status: "validated_ci",
        label: "Implemented",
        description: "Tests and CI passed; AI review is next.",
    },
    reviewed: {
        status: "reviewed",
        label: "Reviewed",
        description: "AI review passed; code review or delivery is next.",
    },
    validated: {
        status: "validated",
        label: "Verified",
        description: "Legacy name for verified delivery.",
    },
    verified: {
        status: "verified",
        label: "Verified",
        description: "Reviewed work delivered to its target branch, or verified in place for a non-Git project.",
    },
    user_verified: {
        status: "user_verified",
        label: "User Verified",
        description: "Work verified by the user without RunWield Workflow Validation proof.",
    },
    closed_without_verification: {
        status: "closed_without_verification",
        label: "Closed without Verification",
        description: "Work manually accepted or ended without Workflow Validation.",
    },
    on_hold: {
        status: "on_hold",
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

async function sha256Hex(value: string): Promise<string> {
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
    return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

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

// Payloads and stored front matter can originate outside TypeScript.
function safeObject(value: unknown): Record<string, unknown> {
    return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

type WorkspacePlanFrontMatter = Partial<PlanFrontMatter> & {
    title?: string;
    dependsOn?: string[];
};

function workspaceSafeFrontMatter(value: WorkspacePlanFrontMatter): WorkspacePlanFrontMatter {
    const frontMatter: WorkspacePlanFrontMatter = { ...safeObject(value) };
    delete frontMatter.worktreePath;
    if (frontMatter.classification !== "PROJECT") delete frontMatter.type;
    return frontMatter;
}

function stringArray(value: string[] | undefined): string[] {
    return Array.isArray(value) ? value.filter((item) => typeof item === "string") : [];
}

function isKnownStatus(status: string): boolean {
    return PLAN_STATUSES.includes(status);
}

function statusOption(status: string) {
    const meta = STATUS_META[status] || { status, label: status, description: "" };
    return { status, label: meta.label, description: meta.description };
}

function sanitizeWorkspaceMessage(message: string, sensitivePaths: string[] = []) {
    let sanitized = message;
    for (const sensitivePath of sensitivePaths.filter(Boolean)) {
        sanitized = sanitized.split(sensitivePath).join("[workspace path]");
    }
    return sanitized.replace(/(?:[A-Za-z]:)?[\\/][^\s"'`<>)]*/g, "[workspace path]");
}

function sanitizeWorkspaceMessages(messages: string[], sensitivePaths: string[]) {
    return messages.map((message) => sanitizeWorkspaceMessage(message, sensitivePaths));
}

function lifecycleActionsForAttrs(attrs: Partial<PlanFrontMatter>) {
    const status = String(attrs.status || "draft");
    const metadata = plans.lifecycle.actionsFor(status as PlanStatus, attrs);
    return {
        metadata: ACTION_META,
        allowedManualTargetStatuses: metadata.allowedManualTargetStatuses,
        manualTargetOptions: metadata.allowedManualTargetStatuses.map(statusOption),
        canCloseWithoutVerification: metadata.canCloseWithoutVerification,
        canUserVerify: metadata.canUserVerify,
        canPutOnHold: metadata.canPutOnHold,
        canResumeFromHold: metadata.canResumeFromHold,
        canResetToDraft: metadata.canResetToDraft,
        blockedReasons: metadata.blockedReasons,
        terminalMessage: CLOSED_STATUSES.includes(status)
            ? "Closed Plans are complete. Reopen or revise the Plan before making changes."
            : "",
        holdMessage: status === "on_hold" ? "On-hold Plans can be resumed or reset to draft." : "",
        dnd: {
            cardId: `plan-${String(attrs.planId || "")}`,
            allowedTargetStatuses: metadata.allowedManualTargetStatuses,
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

interface PlanSummaryResource extends Partial<Pick<PlanResource, "readAvailability" | "revision">> {
    planId: string;
    planName?: string;
    name: string;
    relativePath: string;
    attrs: WorkspacePlanFrontMatter;
}

export interface PlanDetailResource extends PlanSummaryResource, Partial<Pick<PlanResource, "body" | "markdown">> {
    packageDocument?: Awaited<ReturnType<typeof import("../../../plan-store/index.ts").readPlanDocuments>>;
    bodyHash?: string;
    workspaceKey?: string;
    capabilities?: PlanDetailCapabilities;
}

interface PlanDetailCapabilities {
    bodyEditing?: boolean;
}

type BoardPlan = Pick<WorkspacePlanSummary, "name" | "attrs" | "status" | "hierarchyRole"> &
    Partial<Pick<WorkspacePlanSummary, "isEpic" | "dependsOn" | "blockedByDependencies" | "missingDependencyCount">>;

type PlanDependencyStates = ReturnType<typeof resolveSiblingChildPlanDependencyStates>;
export type WorkspacePlanSummary = ReturnType<typeof serializePlanSummary>;
type WorkspacePlanDetail = ReturnType<typeof serializePlanDetail>;

export function serializePlanSummary(resource: PlanSummaryResource) {
    const attrs = workspaceSafeFrontMatter(resource.attrs);
    const status = String(attrs.status || "draft");
    attrs.planId = resource.planId;
    const dependencyStates: PlanDependencyStates = [];
    return {
        planId: resource.planId,
        readAvailability: resource.readAvailability || { kind: "ready" },
        revision: resource.revision || "",
        planName: resource.planName || resource.name,
        name: resource.planName || resource.name,
        attrs,
        relativePath: resource.relativePath,
        status,
        statusLabel: statusOption(status).label,
        actions: resource.readAvailability?.kind === "pending" ? null : lifecycleActionsForAttrs(attrs),
        classification: attrs.classification || ("PLANNED_CHANGE" as const),
        title: attrs.title || resource.planName || resource.name,
        summary: attrs.summary || "",
        complexity: attrs.complexity || "",
        createdAt: attrs.createdAt || "",
        parentPlan: attrs.parentPlan || "",
        dependsOn: stringArray(attrs.dependencies).length
            ? stringArray(attrs.dependencies)
            : stringArray(attrs.dependsOn),
        dependencies: stringArray(attrs.dependencies),
        worktreeStatus: attrs.worktreeStatus || ("" as const),
        worktreeBranch: attrs.worktreeBranch || "",
        humanReviewMode: attrs.humanReviewMode || ("" as const),
        closedWithoutVerificationReason: attrs.closedWithoutVerificationReason || "",
        userVerifiedAt: attrs.userVerifiedAt || "",
        userVerificationNote: attrs.userVerificationNote || "",
        workRecord: attrs.workRecord || null,
        heldFromStatus: attrs.heldFromStatus || "",
        heldAt: attrs.heldAt || "",
        holdReason: attrs.holdReason || "",
        failureReason: attrs.failureReason || "",
        failedAt: attrs.failedAt || "",
        epicCompletionMode: attrs.epicCompletionMode || ("" as const),
        epicDoneEnoughSummary: attrs.epicDoneEnoughSummary || "",
        epicDoneEnoughAt: attrs.epicDoneEnoughAt || "",
        doneEnough: attrs.epicCompletionMode === "done_enough",
        isEpic: isProjectPlan(attrs),
        isChild: isChildFeaturePlan(resource),
        hierarchyRole: isProjectPlan(attrs) ? "epic" : isChildFeaturePlan(resource) ? "child" : "top-level",
        parentResolved: !isChildFeaturePlan(resource),
        parentPlanId: "",
        orphanReason: "",
        dependencyStates,
        blockedByDependencies: false,
        missingDependencyCount: 0,
        unverifiedDependencyCount: 0,
    };
}

function annotatePlanHierarchy(plans: WorkspacePlanSummary[]) {
    const epicsByName = new Map(plans.filter((plan) => plan.isEpic).map((plan) => [plan.name, plan]));
    return plans.map((plan) => {
        const parentEpic = plan.isChild ? epicsByName.get(plan.parentPlan) : undefined;
        const hierarchyRole = plan.isEpic
            ? "epic"
            : plan.isChild && !parentEpic
              ? "orphan-child"
              : plan.isChild
                ? "child"
                : "top-level";
        return {
            ...plan,
            hierarchyRole,
            parentResolved: plan.isChild ? Boolean(parentEpic) : true,
            parentPlanId: parentEpic?.planId || "",
            orphanReason:
                plan.isChild && !parentEpic
                    ? `parentPlan \"${plan.parentPlan}\" does not match a loaded PROJECT Epic.`
                    : "",
        };
    });
}

function enrichPlanSetDependencies(plans: WorkspacePlanSummary[]) {
    const byParent = new Map<string, WorkspacePlanSummary[]>();
    for (const plan of plans.filter((item) => item.isChild)) {
        const siblings = byParent.get(plan.parentPlan) || [];
        siblings.push(plan);
        byParent.set(plan.parentPlan, siblings);
    }
    return plans.map((plan) => {
        if (!plan.isChild) return plan;
        const dependencySource = plan.parentResolved ? byParent.get(plan.parentPlan) || [] : [];
        return enrichChildrenWithDependencies([plan], plan.parentPlan, dependencySource)[0];
    });
}

function enrichChildrenWithDependencies<T extends BoardPlan>(
    children: T[],
    parentPlanName: string,
    dependencySource: T[] = children,
) {
    return children.map((child) => {
        const dependencyStates = resolveSiblingChildPlanDependencyStates(
            parentPlanName,
            child.dependsOn,
            dependencySource,
        );
        const missingDependencyCount = dependencyStates.filter((entry) => entry.state === "missing").length;
        const unverifiedDependencyCount = dependencyStates.filter((entry) => entry.state === "unverified").length;
        return {
            ...child,
            dependencyStates,
            blockedByDependencies: missingDependencyCount + unverifiedDependencyCount > 0,
            missingDependencyCount,
            unverifiedDependencyCount,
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

type EnrichedChild = Pick<WorkspacePlanSummary, "status" | "blockedByDependencies" | "missingDependencyCount">;

function childHealth<T extends EnrichedChild>(children: T[]) {
    return {
        failed: children.filter((child) => child.status === "failed"),
        held: children.filter((child) => child.status === "on_hold"),
        blocked: children.filter((child) => child.blockedByDependencies),
        missingDependencies: children.filter((child) => child.missingDependencyCount > 0),
        implemented: children.filter(
            (child) => child.status === "implemented" || child.status === "validated_ci" || child.status === "reviewed",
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
        const children = enrichChildrenWithDependencies(childrenByParent.get(plan.name) || [], plan.name);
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
        frontMatter: workspaceSafeFrontMatter(resource.attrs),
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
    const children = enrichChildrenWithDependencies(hierarchy.childrenByParent.get(epic.name) || [], epic.name);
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
    if (!plan.isChild) return { ...plan, detailKind: "plan", inheritedEpicTickets: [] };
    const parentEpic = plans.find((candidate) => candidate.name === plan.parentPlan && candidate.isEpic);
    const siblings = plans.filter((candidate) => candidate.parentPlan === plan.parentPlan && candidate.isChild);
    const dependencySource = plan.parentResolved ? siblings : [];
    const dependencyStates = resolveSiblingChildPlanDependencyStates(plan.parentPlan, plan.dependsOn, dependencySource);
    const missingDependencyCount = dependencyStates.filter((entry) => entry.state === "missing").length;
    const unverifiedDependencyCount = dependencyStates.filter((entry) => entry.state === "unverified").length;
    return {
        ...plan,
        dependencyStates,
        blockedByDependencies: missingDependencyCount + unverifiedDependencyCount > 0,
        missingDependencyCount,
        unverifiedDependencyCount,
        inheritedEpicTickets: Array.isArray(parentEpic?.attrs?.tickets) ? parentEpic.attrs.tickets : [],
        detailKind: "plan",
    };
}

export function serializePlanError<ErrorValue>(error: ErrorValue): SerializePlanErrorResult {
    const message = (error instanceof Error ? error.message : String(error)).replace(
        /(^|[\s("'`=:])(?:[A-Za-z]:)?[\\/][^\s"'`<>)]*/g,
        "$1[workspace path]",
    );
    if (error instanceof SharedPlanLockError) {
        return { error: message, blockedReason: error.blockedReason, repair: error.repair };
    }
    const repair =
        message.includes("Duplicate planId") || message.includes("duplicate")
            ? "Repair duplicate planId values in Plan front matter so each non-archived Plan has a unique planId."
            : "Check Plan front matter and ensure the requested planId belongs to a non-archived Plan in this checkout.";
    return { error: message, repair };
}

export async function loadPlanSummaries(cwd: string) {
    const resources = await checkoutPlanAccess.captureReadContext()(cwd, () =>
        checkoutPlanDocuments.open(cwd).resources(),
    );
    return summarizePlanResources(resources);
}

/**
 * Browser-safe, display-only catalog. Detail and action callers keep the strict reader.
 */
export async function loadPlanSummaryCatalog(cwd: string) {
    const { resources, diagnostics } = await readCheckoutPlanDisplayCatalog(cwd);
    return { plans: summarizePlanResources(resources), diagnostics };
}

function summarizePlanResources(resources: PlanSummaryResource[]) {
    return enrichPlanSetDependencies(annotatePlanHierarchy(resources.map(serializePlanSummary)));
}

export async function loadPlanDetail(cwd: string, planId: string) {
    const resource = await checkoutPlanDocuments.open(cwd).byId(planId);
    const summaries = await loadPlanSummaries(cwd);
    return serializePlanDetail(resource, summaries);
}

export async function loadWorkspaceDetail(cwd: string, planId: string, options: WorkspacePlanDetailOptions = {}) {
    return await checkoutPlanAccess.captureReadContext()(cwd, () => loadWorkspaceDetailInProject(cwd, planId, options));
}

export async function loadRegisteredWorkspaceDetail(
    projectId: string,
    registry: ProjectRegistry,
    planId: string,
    options: WorkspacePlanDetailOptions = {},
) {
    const documents = openRegisteredPlanDocuments(projectId, registry);
    if (options.documentName) {
        const resource = await documents.unidentifiedDocument(options.documentName);
        return serializePlanDetail({ ...resource, capabilities: { bodyEditing: false } });
    }
    const detail = await documents.detail(planId, options.reviewOnly);
    if (options.reviewOnly) return serializeReviewDetail(detail);
    return serializeEditableDetail(detail, detail.resources, registry.requireActiveRoot(projectId));
}

/** @param {string} cwd @param {string} planId @param {WorkspacePlanDetailOptions} options */
async function loadWorkspaceDetailInProject(cwd: string, planId: string, options: WorkspacePlanDetailOptions) {
    if (options.documentName) {
        const resource = (await checkoutPlanDocuments.open(cwd).resources()).find(
            (candidate) => !candidate.planId && candidate.planName === options.documentName,
        );
        if (!resource) throw new Error("Plan document not found.");
        const { assertReadablePlanResource } = await import("./project-artifacts.ts");
        await assertReadablePlanResource(cwd, resource);
        return serializePlanDetail({ ...resource, capabilities: { bodyEditing: false } });
    }
    const detail = await readPlanDetail(cwd, planId, options.reviewOnly);
    if (options.reviewOnly) return serializeReviewDetail(detail);
    return serializeEditableDetail(detail, await checkoutPlanDocuments.open(cwd).resources(), cwd);
}

type LoadedPlanDetail = Awaited<ReturnType<typeof readPlanDetail>>;

function serializeReviewDetail({ resource, document: packageDocument }: LoadedPlanDetail) {
    return { ...serializePlanDetail({ ...resource, packageDocument }), path: resource.path };
}

async function serializeEditableDetail(
    { resource, document: packageDocument, bodyEditing }: LoadedPlanDetail,
    resources: PlanSummaryResource[],
    workspaceRoot: string,
) {
    return projectWorkspaceDetail(
        {
            ...resource,
            packageDocument,
            workspaceKey: await sha256Hex(workspaceRoot),
            capabilities: { bodyEditing },
        },
        summarizePlanResources(resources),
    );
}

/**
 * Project a Plan resource through the same detail shape used by production and
 * the dev-only in-memory Workspace.
 */
export function projectWorkspaceDetail(resource: PlanDetailResource, plans: WorkspacePlanSummary[]) {
    const detail = serializePlanDetail(resource, plans);
    return detail.isEpic ? serializeEpicDetail(detail, plans) : serializeNonEpicDetail(detail, plans);
}

export async function saveWorkspacePlanBody(
    cwd: string,
    planId: string,
    body: string,
    expectedBodyHash: string,
    expectedRevision: string,
) {
    const { resource, resources } = await editCheckoutPlanBody(cwd, planId, {
        body,
        expectedBodyHash,
        expectedRevision,
    });
    return projectWorkspaceDetail(
        {
            ...resource,
            workspaceKey: await sha256Hex(cwd),
            capabilities: { bodyEditing: true },
        },
        summarizePlanResources([...resources.filter((current) => current.planId !== planId), resource]),
    );
}

export interface ResumeCheck {
    ok: boolean;
    warnings: string[];
    failures: string[];
    message: string;
}

export async function runWorkspaceResumeCheck(cwd: string, attrs: WorkspacePlanFrontMatter): Promise<ResumeCheck> {
    if (attrs.status !== "on_hold" || !attrs.heldFromStatus) {
        return {
            ok: false,
            warnings: [],
            failures: ["Resume from hold requires status on_hold and heldFromStatus metadata."],
            message: "Resume Check failed.",
        };
    }
    const warnings: string[] = [];
    const failures: string[] = [];
    const worktreePath = typeof attrs.worktreePath === "string" ? attrs.worktreePath : "";
    const worktreeBranch = typeof attrs.worktreeBranch === "string" ? attrs.worktreeBranch : "";
    const baseline = typeof attrs.holdStalenessBaseline === "string" ? attrs.holdStalenessBaseline : "";

    if (!worktreePath && !worktreeBranch && !baseline) {
        return {
            ok: true,
            warnings,
            failures,
            message: "Resume Check passed; there was no recorded worktree or staleness state to inspect.",
        };
    }

    if (worktreePath) {
        try {
            const status = await getWorktreeStatus({
                projectRoot: cwd,
                path: worktreePath,
                branch: worktreeBranch,
                baseTree: baseline,
            });
            if (!status.exists) failures.push("Recorded worktree path is missing.");
            if (status.exists && worktreeBranch && !status.branch) {
                failures.push("Recorded worktree branch could not be determined for verification.");
            }
            if (worktreeBranch && status.branch && status.branch !== worktreeBranch) {
                failures.push(
                    `Recorded worktree branch ${worktreeBranch} does not match current branch ${status.branch}.`,
                );
            }
            if (status.exists && !status.clean) warnings.push("Recorded worktree has uncommitted changes.");
        } catch {
            failures.push("Could not inspect recorded worktree status.");
        }
    }

    if (worktreeBranch) {
        const attempt =
            typeof attrs.worktreeId === "string" && attrs.worktreeId
                ? inspectCheckoutWorktrees(cwd)?.forAttempt(attrs.worktreeId)
                : undefined;
        const risk =
            attempt && (await attempt.read())
                ? await attempt.inspectIntegration({})
                : await inspectExecutionWorktreeMergeRisk({ projectRoot: cwd, branch: worktreeBranch });
        const sensitivePaths = [cwd, worktreePath];
        warnings.push(...sanitizeWorkspaceMessages(risk.warnings, sensitivePaths));
        failures.push(...sanitizeWorkspaceMessages(risk.failures, sensitivePaths));
    }

    if (baseline) {
        warnings.push(
            "Recorded hold staleness baseline exists, but Workspace cannot fully prove affected-path freshness yet.",
        );
    }

    return {
        ok: failures.length === 0,
        warnings,
        failures,
        message: failures.length
            ? "Resume Check failed."
            : warnings.length
              ? "Resume Check needs confirmation."
              : "Resume Check passed.",
    };
}

interface LifecyclePayloadOptions {
    requireRevision?: boolean;
}

interface LifecyclePlan extends WorkspacePlanSummary {
    frontMatter?: WorkspacePlanFrontMatter;
}

function validateLifecycleActionPayload(payload: unknown, options: LifecyclePayloadOptions = {}) {
    const body = safeObject(payload);
    const action = typeof body.action === "string" ? body.action : "";
    if (!Object.values(PLAN_LIFECYCLE_ACTIONS).includes(action)) {
        throw new Error("Unknown lifecycle action.");
    }
    if (options.requireRevision && typeof body.expectedRevision !== "string") {
        throw new Error("Workspace lifecycle action requires expectedRevision.");
    }
    if (action === PLAN_LIFECYCLE_ACTIONS.MOVE_STATUS) {
        const targetStatus = typeof body.targetStatus === "string" ? body.targetStatus : "";
        if (!targetStatus || !isKnownStatus(targetStatus)) throw new Error("Unknown or missing targetStatus.");
    }
    if (action === PLAN_LIFECYCLE_ACTIONS.CLOSE_WITHOUT_VERIFICATION) {
        const reason =
            typeof body.closedWithoutVerificationReason === "string" ? body.closedWithoutVerificationReason.trim() : "";
        if (!reason) throw new Error("A close-without-verification reason is required.");
        body.closedWithoutVerificationReason = reason;
    }
    if (action === PLAN_LIFECYCLE_ACTIONS.USER_VERIFY) {
        const note = typeof body.userVerificationNote === "string" ? body.userVerificationNote.trim() : "";
        if (!note) throw new Error("A User Verification note is required.");
        body.userVerificationNote = note;
    }
    return body;
}

/**
 * Apply a Workspace lifecycle action to an already-loaded Plan without writing
 * its markdown file. This is intentionally limited to the Astro dev server;
 * production commits through the project-bound Plan lifecycle.
 */
export function applyWorkspaceLifecycleActionInMemory<T extends LifecyclePlan>(plan: T, payload: unknown) {
    const request = validateLifecycleActionPayload(payload);
    const attrs: WorkspacePlanFrontMatter = { ...safeObject(plan.attrs), ...safeObject(plan.frontMatter) };
    const currentStatus = String(attrs.status || plan.status || "draft") as PlanStatus;
    const action = String(request.action);
    const metadata = plans.lifecycle.actionsFor(currentStatus, attrs);
    const details: PlanEventDetails = { triageMeta: attrs };
    let event: PlanEvent = "manual_status_change";
    let message = "Plan lifecycle action applied.";

    if (action === PLAN_LIFECYCLE_ACTIONS.MOVE_STATUS) {
        const targetStatus = String(request.targetStatus);
        if (!metadata.allowedManualTargetStatuses.includes(targetStatus as PlanStatus)) {
            throw new Error(metadata.blockedReasons.move_status || `Manual move to ${targetStatus} is blocked.`);
        }
        details.manualTargetStatus = targetStatus as PlanStatus;
        message = `Plan moved to ${statusOption(targetStatus).label}.`;
    } else if (action === PLAN_LIFECYCLE_ACTIONS.USER_VERIFY) {
        if (!metadata.canUserVerify) throw new Error(metadata.blockedReasons.user_verify);
        event = "manual_user_verified";
        details.userVerificationNote = request.userVerificationNote as string;
        message = "Plan marked User Verified. RunWield Workflow Validation was not claimed.";
    } else if (action === PLAN_LIFECYCLE_ACTIONS.CLOSE_WITHOUT_VERIFICATION) {
        if (!metadata.canCloseWithoutVerification) throw new Error(metadata.blockedReasons.close_without_verification);
        event = "manual_closed_without_verification";
        details.closedWithoutVerificationReason = request.closedWithoutVerificationReason as string;
        message = "Plan closed without Workflow Validation.";
    } else if (action === PLAN_LIFECYCLE_ACTIONS.PUT_ON_HOLD) {
        if (!metadata.canPutOnHold) throw new Error(metadata.blockedReasons.put_on_hold);
        event = "plan_held";
        if (typeof request.holdReason === "string") details.holdReason = request.holdReason;
        details.heldFromStatus = currentStatus;
        details.holdStalenessBaseline =
            typeof attrs.executionBaselineTree === "string" ? attrs.executionBaselineTree : undefined;
        message =
            attrs.classification === "PROJECT"
                ? "Epic put on hold. Child Plan statuses were not changed."
                : "Plan put on hold.";
    } else if (action === PLAN_LIFECYCLE_ACTIONS.RESUME_FROM_HOLD) {
        if (!metadata.canResumeFromHold) throw new Error(metadata.blockedReasons.resume_from_hold);
        event = "hold_resumed";
        details.heldFromStatus = attrs.heldFromStatus!;
        message = `Plan resumed to ${statusOption(String(attrs.heldFromStatus)).label}.`;
    } else if (action === PLAN_LIFECYCLE_ACTIONS.RESET_TO_DRAFT) {
        if (!metadata.canResetToDraft) throw new Error(metadata.blockedReasons.reset_to_draft);
        if (attrs.worktreeStatus && !["merged", "abandoned", "none"].includes(String(attrs.worktreeStatus))) {
            throw new Error("Reset to draft is blocked until the recorded worktree attempt is abandoned or settled.");
        }
        event = "hold_reset_to_draft";
        message = "Held Plan reset to draft after worktree attempt resolution.";
    }

    const nextAttrs = plans.lifecycle.changesFor(event, currentStatus, details);
    const nextSummary = serializePlanSummary({
        planId: plan.planId,
        planName: plan.planName || plan.name,
        name: plan.planName || plan.name,
        relativePath: plan.relativePath,
        attrs: nextAttrs,
    });
    return {
        plan: {
            ...plan,
            ...nextSummary,
            attrs: nextAttrs,
            frontMatter: nextAttrs,
        },
        message,
    };
}

export interface WorkspaceLifecycleActionOptions {
    mnemotecaPort: WorkRecordMnemotecaPort;
}

export async function applyWorkspaceLifecycleAction(
    cwd: string,
    planId: string,
    payload: unknown,
    options: WorkspaceLifecycleActionOptions,
) {
    const request = validateLifecycleActionPayload(payload, { requireRevision: true });
    const evidenceResult = await loadPlanActionEvidence(cwd, planId);
    if (evidenceResult.kind !== "success") throw new Error(evidenceResult.message);
    const resource = await checkoutPlanDocuments.open(cwd).byId(planId);
    const attrs: WorkspacePlanFrontMatter = safeObject(resource.attrs);
    if (isSharedPlanLocked(attrs)) {
        const lockError = new SharedPlanLockError(attrs);
        return {
            blocked: true,
            status: 409,
            body: { error: lockError.message, blockedReason: lockError.blockedReason, repair: SHARED_PLAN_LOCK_REPAIR },
        };
    }
    let resumeCheck = null;
    const action = String(request.action);
    if (action === PLAN_LIFECYCLE_ACTIONS.RESUME_FROM_HOLD) {
        resumeCheck = await runWorkspaceResumeCheck(cwd, attrs);
        if (resumeCheck.failures.length) {
            return {
                blocked: true,
                status: 409,
                body: { error: resumeCheck.message, resumeCheck, blockedReason: resumeCheck.failures.join(" ") },
            };
        }
        if (resumeCheck.warnings.length && request.acceptResumeWarnings !== true) {
            return {
                blocked: true,
                status: 409,
                body: { error: resumeCheck.message, resumeCheck, requiresConfirmation: true },
            };
        }
    }
    const result = await executePlanAction(cwd, {
        planId,
        expectedRevision: String(request.expectedRevision),
        expectedStatus: evidenceResult.evidence.status,
        expectedWorktree: evidenceResult.evidence.worktree,
        action: action as PlanActionName,
        targetStatus: typeof request.targetStatus === "string" ? request.targetStatus : undefined,
        holdReason: typeof request.holdReason === "string" ? request.holdReason : undefined,
        acceptResumeWarnings: request.acceptResumeWarnings === true,
        userVerificationNote:
            typeof request.userVerificationNote === "string" ? request.userVerificationNote : undefined,
        closedWithoutVerificationReason:
            typeof request.closedWithoutVerificationReason === "string"
                ? request.closedWithoutVerificationReason
                : undefined,
    });
    if (result.kind === "refresh_required") {
        return { blocked: true, status: 409, body: { error: result.message, result } };
    }
    if (result.kind === "recovery_required") {
        return { blocked: true, status: 409, body: { error: result.message, result } };
    }
    if (result.kind !== "success") throw new Error(result.message);
    let message = result.message;
    if (action === PLAN_LIFECYCLE_ACTIONS.CLOSE_WITHOUT_VERIFICATION || action === PLAN_LIFECYCLE_ACTIONS.USER_VERIFY) {
        let workRecordResult;
        try {
            workRecordResult = await autoGenerateWorkRecordForCompletedPlan({
                cwd,
                planName: result.evidence.planName,
                mnemotecaPort: options.mnemotecaPort,
            });
        } catch (error) {
            const reason = error instanceof Error ? error.message : String(error);
            workRecordResult = {
                status: "failed" as const,
                planName: result.evidence.planName,
                error: reason,
                message: formatWorkRecordAutoGenerationResult({
                    status: "failed",
                    planName: result.evidence.planName,
                    error: reason,
                    message: "",
                }),
            };
        }
        message = `${message} ${workRecordResult.message}`;
    }
    return {
        blocked: false,
        body: {
            plan: await loadWorkspaceDetail(cwd, planId),
            board: await loadBoard(cwd),
            actions: ACTION_META,
            message,
            ...(resumeCheck ? { resumeCheck } : {}),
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
                const allChildren = enrichChildrenWithDependencies(
                    hierarchy.childrenByParent.get(epic.name) || [],
                    epic.name,
                );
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

export async function loadRegisteredProjectBoard(projectId: string, registry: ProjectRegistry) {
    return buildBoardFromCatalog(await loadRegisteredPlanSummaryCatalog(projectId, registry));
}

export async function loadRegisteredPlanSummaryCatalog(projectId: string, registry: ProjectRegistry) {
    const id = parseProjectId(projectId);
    if (!id) throw new Error("Project not found.");
    const { resources, diagnostics } = await openProjectPlanStore(id, { registry }).list();
    return { plans: summarizePlanResources(resources), diagnostics };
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
