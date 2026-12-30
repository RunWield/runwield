import { stat } from "node:fs/promises";
import { join } from "node:path";
import { stdin } from "node:process";
import { approvalHash, openPlanStore, PlanInUse, type Plan } from "@runwield/plan-store";
import { openRegistry, projects, type Project } from "@runwield/projects";
import { getCwd } from "@runwield/resources/home";
import {
    cleanDeliveredPlan,
    deliveredWorktreePublication,
    inspectDeliveredPlanCleanup,
} from "@runwield/workflow/delivered-cleanup";
import { inspectPublicationStageCleanup, removeCleanPublicationStage } from "@runwield/workflow/isolated-publication";
import { verifyPublication } from "@runwield/workflow/publication";
import { doctorCheckMessage } from "./doctor-messages.ts";
import { openLocalPlanStore, openLocalProject, parseStoreArgs, readAnswer } from "./local-store.ts";

export async function runPlansUnlockCommand(argv: string[]) {
    const parsed = parseStoreArgs(argv);
    if (parsed._.length !== 1) throw new Error("Usage: wld plans unlock <name-or-id>");
    const { plans } = await openLocalPlanStore();
    const plan = await plans.get(String(parsed._[0]));
    const released = await plans.clearLock(plan.id, async (owner) => {
        if (!stdin.isTTY) throw new Error("Confirm unlocking the Plan in an interactive terminal.");
        const answer = await readAnswer(`Unlock ${plan.name}? ${owner} will lose write access. [y/N]`);
        return answer === "yes" || answer === "y";
    });
    console.log(released ? "[RunWield] Plan unlocked." : "[RunWield] No lock changed.");
}

async function deliveredLeftovers(project: Project, plan: Plan, repair: boolean, label: string, issues: string[]) {
    const publication = deliveredWorktreePublication(plan);
    if (!publication) return;
    const cleanup = await inspectDeliveredPlanCleanup(project, plan);
    const stage = await inspectPublicationStageCleanup(project, plan.id, publication.commit).catch((error: Error) => {
        issues.push(`${label}: Could not inspect publication staging. ${error.message}`);
        return undefined;
    });
    if (cleanup.kind !== "ready" && cleanup.kind !== "kept" && !stage) return;

    const describeKept = (result: Extract<typeof cleanup, { kind: "ready" | "kept" }>) => {
        for (const { path, branch, reason } of result.leftovers)
            issues.push(`${label}: Keep ${path} (${branch}). ${reason}`);
    };
    if (!repair) {
        if (cleanup.kind === "ready") {
            const status = cleanup.needsRemoteConfirmation
                ? "Repair must confirm the remote landing branch"
                : "Safe to clean up";
            issues.push(`${label}: ${status}: ${cleanup.path} (${cleanup.branch}).`);
        }
        if (cleanup.kind === "ready" || cleanup.kind === "kept") describeKept(cleanup);
        if (stage) {
            let status = "Keep";
            if (stage.cleanup.kind !== "keep") {
                status = publication.remote
                    ? "Repair must confirm the remote landing branch before removing"
                    : (await verifyPublication(project, publication))
                      ? "Safe to remove"
                      : "Keep";
            }
            const reason = stage.cleanup.kind === "keep" ? ` ${stage.cleanup.reason}` : "";
            issues.push(`${label}: ${status} publication staging checkout ${stage.path}.${reason}`);
        }
        return;
    }

    const { plans } = openPlanStore(project);
    let writer;
    try {
        writer = await plans.lock(plan.id, "plans doctor", undefined, { allowArchived: true });
    } catch (error) {
        if (!(error instanceof PlanInUse)) throw error;
        issues.push(`${label}: Skipped cleanup because the Plan is in use.`);
        return;
    }
    try {
        const result = await cleanDeliveredPlan(project, writer);
        if (result.kind === "removed" || result.kind === "kept") {
            if (result.removed?.worktreeRemoved) console.log(`${label}: Removed worktree ${result.removed.path}.`);
            for (const branch of result.removed?.branches ?? [])
                console.log(`${label}: Cleared local branch and reservation ${branch}.`);
            if (result.kind === "removed" && !result.removed.worktreeRemoved && !result.removed.branches.length)
                console.log(`${label}: Released the worktree registration for ${result.removed.path}.`);
            if (result.kind === "kept") describeKept(result);
        }
        if (stage) {
            const removed =
                stage.cleanup.kind !== "keep" &&
                (await plans.withMaintenanceWriter(writer, async (current) => {
                    const delivery = deliveredWorktreePublication(current);
                    if (delivery && (await verifyPublication(project, delivery)))
                        return removeCleanPublicationStage(project, current.id, delivery.commit);
                }));
            if (removed) console.log(`${label}: Removed publication staging checkout ${stage.path}.`);
            else {
                const reason = stage.cleanup.kind === "keep" ? ` ${stage.cleanup.reason}` : "";
                issues.push(`${label}: Kept publication staging checkout ${stage.path}.${reason}`);
            }
        }
    } finally {
        await plans.unlock(writer);
    }
}

export async function runPlansDoctorCommand(argv: string[]) {
    const parsed = parseStoreArgs(argv, { boolean: ["check", "repair"] });
    if (parsed._.length || (parsed.check && parsed.repair))
        throw new Error("Usage: wld plans doctor [--check | --repair]");
    if (parsed.help) {
        console.log(
            "Check saved Plans, dependencies, and delivered worktrees and branches without changing files. Use --repair to remove safe delivery leftovers and restore a missing Project marker.",
        );
        return;
    }
    const project = parsed.repair ? await openLocalProject() : projects.inspect(getCwd());
    if (!project) {
        console.log("[RunWield] No saved Project found.");
        return;
    }
    const { plans } = openPlanStore(project);
    const registry = openRegistry(project);
    const entries = [...(await plans.list()), ...(await plans.list(true))];
    const ids = new Set(entries.map((e) => e.id));
    const seen = new Set<string>();
    const issues: string[] = [];
    for (const entry of entries) {
        const label = `${entry.name} (${entry.id})`;
        if (seen.has(entry.id)) {
            issues.push(`${label} has a duplicate Plan ID.`);
            continue;
        }
        seen.add(entry.id);
        try {
            const plan = await plans.readSavedById(entry.id);
            if (plan.state.approvedHash !== null && approvalHash(plan.body) !== plan.state.approvedHash)
                issues.push(`${label} changed after approval. Review the new body before continuing.`);
            for (const dependency of plan.dependencies)
                if (!ids.has(dependency)) issues.push(`${label} needs missing Plan ${dependency}.`);
            if (deliveredWorktreePublication(plan)) {
                await deliveredLeftovers(project, plan, Boolean(parsed.repair), label, issues);
                continue;
            }
            const worktree = (await registry.get(entry.id))?.worktree;
            if (worktree) {
                const folder = await stat(join(project.path, worktree)).catch((error: NodeJS.ErrnoException) => {
                    if (error.code === "ENOENT") return undefined;
                    throw error;
                });
                if (!folder?.isDirectory()) issues.push(`${label} needs worktree ${worktree}.`);
            }
        } catch (error) {
            issues.push(`${label} needs attention. ${error instanceof Error ? error.message : String(error)}`);
        }
    }
    for (const issue of issues) console.log(issue);
    console.log(
        parsed.repair
            ? `[RunWield] Opened Project ${project.id}. Found ${issues.length} Plan issues.`
            : doctorCheckMessage(issues.length),
    );
}
