import { basename, join } from "node:path";
import {
    approvalHash,
    openPlanStore,
    planRevision,
    type Plan,
    type PlanExecution,
    type PlanStatus,
} from "@runwield/plan-store";
import { extractYaml, splitYamlFrontMatter, type FrontMatterRecord } from "@runwield/parsing/front-matter";
import { openRegistry, projects, projectGit, type Project } from "@runwield/projects";
import { planTriage, type TriageMeta } from "@runwield/workflow/state";

export interface GoldenPlanMetadata extends TriageMeta {
    deliveryEvidence?: {
        mode: "worktree_merge" | "non_git_in_place";
        executionCommit?: string;
        targetBranch?: string;
        targetHeadBeforeMerge?: string;
    };
    validatedCommit?: string;
    failureReason?: string;
    epics?: string[];
    epicDeliveryTargetBranch?: string;
    workRecord?: { recordId: string; status: "recorded" };
}

export interface GoldenWorktreeObservation {
    id: string;
    path: string;
    branch: string;
    baseBranch: string;
    planId: string;
    planName: string;
    status: "active" | "completed" | "execution_failed" | "validation_failed" | "merge_conflict";
}

export const PROJECT_MARKER_IGNORE = ".wld/project.json\n";

export function parseGoldenPlan(text: string) {
    return splitYamlFrontMatter(text) ? extractYaml(text) : { attrs: {} as FrontMatterRecord, body: text };
}

export async function observeGoldenPlan(project: Project, plan: Plan) {
    const registered = await openRegistry(project).get(plan.id);
    const worktreePath = registered?.worktree && join(project.path, registered.worktree);
    const { execution, publication, validation } = plan.state;
    const worktree = execution?.mode === "worktree" ? execution : undefined;
    const publicationReceipt = publication.status === "published" ? publication : undefined;
    const registryStatus = worktreePath ? worktreeObservationStatus(plan) : undefined;
    const record = (await openPlanStore(project).workRecords.list()).find(({ planIds }) => planIds.includes(plan.id));
    const attrs: GoldenPlanMetadata = {
        ...planTriage(plan),
        status: plan.state.status,
        executionMode: execution?.mode,
        parentPlan: plan.parentId,
        worktreeId: worktreePath && basename(worktreePath),
        worktreePath,
        worktreeBranch: registered?.worktree ? (await projectGit.worktree(project, plan.id))?.branch : undefined,
        worktreeBaseBranch: worktree?.baseBranch,
        worktreeStatus: registryStatus,
        validatedCommit: worktree?.implementationCommit,
        ...(record && { workRecord: { recordId: record.id, status: "recorded" as const } }),
        ...(publicationReceipt && {
            deliveryEvidence: {
                mode: "worktree_merge",
                executionCommit: worktree?.implementationCommit,
                targetBranch: publicationReceipt.landingBranch,
                targetHeadBeforeMerge: worktree?.baseCommit,
            },
        }),
        ...(publication.status === "in_place" && { deliveryEvidence: { mode: "non_git_in_place" } }),
        ...(validation.status === "failed" && { failureReason: validation.reason }),
    };
    return { plan, name: plan.name, attrs, markdown: plan.body, body: plan.body, revision: planRevision(plan) };
}

function worktreeObservationStatus(plan: Plan): GoldenWorktreeObservation["status"] {
    if (plan.state.validation.status === "failed") return "validation_failed";
    if (plan.state.status === "failed") return "execution_failed";
    if (["implemented", "reviewed", "verified", "user_verified"].includes(plan.state.status)) return "completed";
    return "active";
}

export async function observeGoldenWorktrees(root: string) {
    const project = projects.inspect(root);
    const entries: GoldenWorktreeObservation[] = [];
    if (!project) return { entries };
    const { plans } = openPlanStore(project);
    for (const { id } of [...(await plans.list()), ...(await plans.list(true))]) {
        const worktree = await projectGit.worktree(project, id);
        if (!worktree) continue;
        const plan = await plans.get(id);
        const execution = plan.state.execution;
        entries.push({
            ...worktree,
            baseBranch: execution?.mode === "worktree" ? execution.baseBranch : "main",
            planName: plan.name,
            status: worktreeObservationStatus(plan),
        });
    }
    return { entries };
}

export function goldenPlans(root: string) {
    const available = () => projects.inspect(root);
    return {
        async load(name: string) {
            const project = available();
            if (!project) return null;
            const { plans } = openPlanStore(project);
            try {
                return await observeGoldenPlan(project, await plans.get(name));
            } catch (error) {
                if (error instanceof Error && error.message.startsWith("Document not found:")) return null;
                throw error;
            }
        },
        async list() {
            const project = available();
            return project ? await openPlanStore(project).plans.list() : [];
        },
        async children(name: string) {
            const project = available();
            if (!project) return [];
            const { plans } = openPlanStore(project);
            const parent = await plans.get(name);
            const entries = (await plans.list()).filter(({ parentId }) => parentId === parent.id);
            return await Promise.all(
                entries.map(async ({ id }) => await observeGoldenPlan(project, await plans.get(id))),
            );
        },
    };
}

function planType(attrs: FrontMatterRecord) {
    if (attrs.type === "sequence") return "sequence";
    if (attrs.type === "epic" || attrs.classification === "PROJECT") return "epic";
    return "change";
}

export async function seedGoldenPlan(root: string, name: string, text: string) {
    const project = await projects.open(root);
    const { plans } = openPlanStore(project);
    const { attrs, body } = parseGoldenPlan(text);
    const original = await goldenPlans(root).load(name);
    const parentName = typeof attrs.parentPlan === "string" ? attrs.parentPlan : undefined;
    const parent = parentName ? await plans.get(parentName) : undefined;
    const initialSettings: Plan["initialSettings"] = {};
    for (const key of [
        "classification",
        "summary",
        "routingIntent",
        "order",
        "executionAgent",
        "collaborationRecommendation",
        "targetBranch",
        "deliveryBranch",
        "workKind",
    ]) {
        const value = attrs[key];
        if (typeof value === "string" || typeof value === "number") initialSettings[key] = value;
    }
    if (Array.isArray(attrs.affectedPaths)) initialSettings.affectedPaths = attrs.affectedPaths.join("\n");
    const plan = original
        ? await plans.write({ id: original.plan.id, body, expectedBody: original.body })
        : await plans.write({ name, parentId: parent?.id, body, type: planType(attrs), initialSettings });
    if (attrs.status === plan.state.status) return plan;
    if (attrs.status === "draft" || attrs.status === undefined) return plan;

    const writer = await plans.lock(plan.id, "Golden Plan fixture");
    try {
        if (attrs.status === "user_verified")
            return await plans.advance(writer, {
                type: "user_verify",
                at: new Date().toISOString(),
                note: "Verified by the Golden scenario user.",
            });
        const approved = await plans.approve(plan.id, approvalHash(body), writer);
        if (attrs.status === "approved") return approved;
        if (attrs.status === "on_hold") return await plans.advance(writer, { type: "set_status", status: "on_hold" });
        if (attrs.status === "ready_for_work" || attrs.status === "ready_for_decomposition")
            return await plans.advance(writer, { type: "set_status", status: attrs.status });
        throw new Error(
            `Seed ${name} at an approved status, then use execution actions to reach ${String(attrs.status)}.`,
        );
    } finally {
        await plans.unlock(writer);
    }
}

export async function advanceGoldenPlan(project: Project, plan: Plan, status: PlanStatus, execution?: PlanExecution) {
    const { plans } = openPlanStore(project);
    const writer = await plans.lock(plan.id, "Golden Plan fixture");
    try {
        let current = await plans.get(plan.id);
        if (current.state.status === "draft")
            current = await plans.approve(plan.id, approvalHash(current.body), writer);
        if (current.state.status === status) return current;
        if (
            ["approved", "ready_for_work"].includes(current.state.status) &&
            ["in_progress", "implemented", "reviewed", "failed"].includes(status)
        )
            current = await plans.start(writer, undefined, execution);
        if (current.state.status === "in_progress" && (status === "implemented" || status === "reviewed"))
            current = await plans.advance(writer, {
                type: "implement",
                commit: execution?.mode === "worktree" ? execution.implementationCommit : undefined,
            });
        return current.state.status === status ? current : await plans.advance(writer, { type: "set_status", status });
    } finally {
        await plans.unlock(writer);
    }
}
