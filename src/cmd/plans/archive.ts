import { checkoutWorkflowPreparation } from "@runwield/plans/checkout-workflow-preparation";
import { checkoutPlanLocations } from "@runwield/plans/checkout-plan-locations";
import { checkoutPlanDocuments } from "@runwield/plans/checkout-plan-documents";
import { readLocalHomeStore } from "@runwield/plans/local-plan-owner";
import type { ArchivedPlanEntry, PlanListEntry as PlanEntry } from "@runwield/plans/project-plan-catalog";

import { admitProjectWithIdentityChoice } from "../../ui/tui/project-identity-entry.ts";
import { discoverPlanDocumentRoot } from "../../plan-store/index.ts";

/**
 * @module cmd/plans/archive
 * Archive, list, and restore saved Plans.
 */

import { parseArgs } from "../../shared/cli-args.ts";
import { relative } from "node:path";
import { CLI_BIN, getCwd } from "../../constants.ts";
import {
    archiveObservedPlan,
    restoreObservedPlan,
    observeCheckoutPlan,
    archivedPlanProjectRoot,
    type ObservedCheckoutPlan,
} from "../../plan-store/index.ts";
import { isChildFeaturePlan } from "@runwield/plans/format";

import { formatArchiveRetentionNudge } from "../../shared/plan-archive-retention.ts";
import {
    confirmMissingManagedProjectDirectory,
    confirmProjectDirectory,
    DirectoryStartupCanceled,
} from "../../ui/tui/directory-warning.ts";

async function confirmArchivePlanRoot(cwd: string, name: string): Promise<void> {
    const target = await discoverPlanDocumentRoot(cwd, name);
    const confirmed = target.missingExecutionCheckout
        ? await confirmMissingManagedProjectDirectory(target.path)
        : await confirmProjectDirectory(target.path);
    if (!confirmed) throw new DirectoryStartupCanceled("Project startup canceled");
    if (!(await admitProjectWithIdentityChoice(cwd))) throw new DirectoryStartupCanceled("Project startup canceled");
    await checkoutWorkflowPreparation.prepareWorkflow(cwd, name);
}

type PlanStatus = PlanEntry["attrs"]["status"];

interface ArchiveOptions {
    reason?: string;
    force?: boolean;
}

interface BulkArchivePlanEntry {
    name: string;
    relativePath: string;
}

interface BulkArchivePlanFailure extends BulkArchivePlanEntry {
    message: string;
}

interface BulkArchiveResult {
    matched: BulkArchivePlanEntry[];
    archived: BulkArchivePlanEntry[];
    failed: BulkArchivePlanFailure[];
}

function printArchiveHelp(): void {
    console.log(`Usage:
  ${CLI_BIN} plans archive
  ${CLI_BIN} plans archive <plan-name-or-id> [--reason <text>] [--force]
  ${CLI_BIN} plans archive --all --status <status> [--reason <text>] [--force]
  ${CLI_BIN} plans archive restore <archived-plan-name-or-id>

Archived Plans remain available through the Plan store. Restore keeps the saved Plan name and ID.`);
}

function printArchivedPlans(plans: ArchivedPlanEntry[]): void {
    if (plans.length === 0) {
        console.log("[RunWield] No archived plans found.");
        return;
    }
    console.log("\n[RunWield] Archived plans:\n");
    for (const plan of plans) {
        console.log(`  ${plan.name}`);
        if (plan.readAvailability?.kind === "pending")
            console.log(`    ${plan.readAvailability.message || "Workflow details pending."}`);
        console.log(`    Path: ${plan.relativePath}`);
        if (plan.planId) console.log(`    Plan ID: ${plan.planId}`);
        console.log(`    Status: ${plan.status}`);
        console.log(`    Summary: ${plan.summary || "(none)"}`);
        if (plan.attrs.archivedAt) console.log(`    Archived: ${plan.attrs.archivedAt}`);
        else if (plan.attrs.archivedAt === "") console.log("    Archive date: unknown");
        if (plan.attrs.archiveReason) console.log(`    Reason: ${plan.attrs.archiveReason}`);
        console.log();
    }
}

async function printArchiveRetentionNudge(cwd: string): Promise<void> {
    const nudge = await formatArchiveRetentionNudge(cwd);
    if (nudge) console.log(`[RunWield] ${nudge}`);
}

function printBulkArchiveResult(result: BulkArchiveResult, status: string): void {
    if (result.matched.length === 0) {
        console.log(`[RunWield] No active Plans with status ${status} found.`);
        return;
    }

    console.log(`[RunWield] Bulk archive for status ${status}:`);
    for (const plan of result.archived) console.log(`  Archived ${plan.name} to ${plan.relativePath}`);
    for (const plan of result.failed) {
        console.log(`  Failed ${plan.name} (${plan.relativePath}): ${plan.message}`);
    }
    console.log(
        `[RunWield] Archived ${result.archived.length}/${result.matched.length} matching Plan(s); ${result.failed.length} failed.`,
    );
}

function isChildFeatureArchiveCandidate(plan: PlanEntry): boolean {
    return isChildFeaturePlan(plan);
}

function normalizePlanNameArgument(target: string): string {
    return target
        .trim()
        .replace(/^docs\/plans\//i, "")
        .replace(/\.md$/i, "");
}

async function resolveActiveArchiveTarget(cwd: string, target: string): Promise<ObservedCheckoutPlan> {
    const normalized = normalizePlanNameArgument(target);
    const catalog = await checkoutPlanDocuments.open(cwd).list();
    const named = catalog.find((plan) => plan.name === normalized);
    const identified = catalog.filter((plan) => plan.attrs.planId === target);
    if (!named && identified.length > 1)
        throw new Error(`Duplicate planId values found for ${target}; use a Plan name instead.`);
    const normalizedName = named?.name || identified[0]?.name || normalized;
    const observed = (await checkoutPlanLocations.inspect(cwd, normalizedName)).plan;
    await confirmArchivePlanRoot(cwd, normalizedName);
    const byName = (await checkoutPlanLocations.inspect(cwd, normalizedName)).plan;
    if (byName)
        return await observeCheckoutPlan(cwd, {
            ...(observed?.attrs.planId ? observed : byName),
            planName: normalizedName,
        });
    const matches = (await checkoutPlanDocuments.open(cwd).list()).filter((plan) => plan.attrs.planId === target);
    if (matches.length > 1) throw new Error(`Duplicate planId values found for ${target}; use a Plan name instead.`);
    if (matches.length !== 1) throw new Error(`Active Plan not found: ${target}`);
    await confirmArchivePlanRoot(cwd, matches[0].name);
    const loaded = await checkoutPlanDocuments.open(cwd).load(matches[0].name);
    if (!loaded) throw new Error(`Active Plan not found: ${matches[0].name}`);
    return await observeCheckoutPlan(cwd, { ...loaded, planName: matches[0].name });
}

async function archivePlansByStatusTransactionally(
    cwd: string,
    status: PlanStatus,
    archiveOptions: ArchiveOptions,
): Promise<BulkArchiveResult> {
    for (const plan of await checkoutPlanDocuments.open(cwd).list())
        await checkoutWorkflowPreparation.prepareWorkflow(cwd, plan.name);
    const plans = await checkoutPlanDocuments.open(cwd).list();
    const childrenByParent = new Map<string, PlanEntry[]>();
    for (const plan of plans) {
        if (!isChildFeatureArchiveCandidate(plan)) continue;
        const parentPlan = plan.attrs.parentPlan || "";
        const children = childrenByParent.get(parentPlan) || [];
        children.push(plan);
        childrenByParent.set(parentPlan, children);
    }
    for (const children of childrenByParent.values()) children.sort((a, b) => a.name.localeCompare(b.name));
    const matchingParentPlans = plans
        .filter((plan) => !isChildFeatureArchiveCandidate(plan) && plan.attrs.status === status)
        .sort((a, b) => a.name.localeCompare(b.name));
    const matchingPlans = matchingParentPlans.flatMap((plan) => [plan, ...(childrenByParent.get(plan.name) || [])]);
    const observedPlans = new Map<string, ObservedCheckoutPlan | Error>();
    for (const plan of matchingPlans) {
        try {
            const { plan: loaded } = await checkoutPlanLocations.inspect(cwd, plan.name);
            if (!loaded) throw new Error(`Active Plan not found: ${plan.name}`);
            if (
                loaded.attrs.status !== plan.attrs.status ||
                (plan.attrs.planId && loaded.attrs.planId !== plan.attrs.planId)
            )
                throw new Error(`Plan changed while selecting Plans to archive: ${plan.name}`);
            observedPlans.set(plan.name, await observeCheckoutPlan(cwd, { ...loaded, planName: plan.name }));
        } catch (error) {
            observedPlans.set(plan.name, error instanceof Error ? error : new Error(String(error)));
        }
    }
    for (const plan of matchingPlans) {
        if (!(observedPlans.get(plan.name) instanceof Error)) await confirmArchivePlanRoot(cwd, plan.name);
    }
    const matched = matchingPlans.map((plan) => ({ name: plan.name, relativePath: relative(cwd, plan.path) }));
    const archived: BulkArchivePlanEntry[] = [];
    const failed: BulkArchivePlanFailure[] = [];
    const now = new Date().toISOString();
    for (const parentPlan of matchingParentPlans) {
        const queue = [
            { plan: parentPlan, options: archiveOptions },
            ...(childrenByParent.get(parentPlan.name) || []).map((plan) => ({
                plan,
                options: { ...archiveOptions, force: true },
            })),
        ];
        for (const item of queue) {
            try {
                const observed = observedPlans.get(item.plan.name)!;
                if (observed instanceof Error) throw observed;
                const result = await archiveObservedPlan(cwd, observed, {
                    ...item.options,
                    now,
                });
                archived.push({ name: result.name, relativePath: result.relativePath });
            } catch (error) {
                failed.push({
                    name: item.plan.name,
                    relativePath: relative(cwd, item.plan.path),
                    message: error instanceof Error ? error.message : String(error),
                });
                if (item.plan.name === parentPlan.name) break;
            }
        }
    }
    return { matched, archived, failed };
}

export async function runPlansArchiveCommand(argv: string[]): Promise<void> {
    return await readLocalHomeStore(
        getCwd(),
        () => runPlansArchiveCommandInScope(argv),
        () => runPlansArchiveCommandInScope(argv),
    );
}

async function runPlansArchiveCommandInScope(argv: string[]): Promise<void> {
    const parsed = parseArgs(argv, {
        boolean: ["help", "force", "all"],
        string: ["reason", "to", "status"],
        alias: { h: "help" },
    });

    if (parsed.help) {
        printArchiveHelp();
        return;
    }

    const positionals = parsed._.map(String);
    if (positionals[0] === "restore") {
        if (parsed.to !== undefined) throw new Error("Archive restore keeps the saved Plan name and ID. Remove --to.");
        if (parsed.all) throw new Error("Cannot use --all with archive restore.");
        if (parsed.status !== undefined) throw new Error("Cannot use --status with archive restore.");
        const target = positionals[1];
        if (!target) throw new Error("Missing archived Plan name or id for restore.");
        if (positionals.length > 2) throw new Error(`Unexpected restore argument: ${positionals[2]}`);
        const source = await checkoutPlanDocuments.open(getCwd()).archived(target);
        const root = await archivedPlanProjectRoot(getCwd(), target);
        if (!(await confirmProjectDirectory(root))) return;
        if (!(await admitProjectWithIdentityChoice(root))) return;
        if (!source) throw new Error(`Archived Plan not found: ${target}`);
        const restored = await restoreObservedPlan(getCwd(), {
            planName: source.name,
            planId: source.attrs.planId,
            revision: source.revision,
        });
        console.log(`[RunWield] Restored ${target} to ${restored.relativePath}`);
        return;
    }

    if (parsed.to !== undefined) throw new Error("Unexpected archive option: --to");

    if (parsed.all) {
        if (parsed.status === undefined) throw new Error("Missing --status for bulk archive.");
        if (positionals.length > 0) throw new Error(`Unexpected archive argument with --all: ${positionals[0]}`);
        const result = await archivePlansByStatusTransactionally(getCwd(), parsed.status as PlanStatus, {
            reason: parsed.reason,
            force: Boolean(parsed.force),
        });
        printBulkArchiveResult(result, parsed.status);
        if (result.archived.length > 0) await printArchiveRetentionNudge(getCwd());
        if (result.failed.length > 0) throw new Error(`Bulk archive failed for ${result.failed.length} Plan(s).`);
        return;
    }

    if (parsed.status !== undefined) throw new Error("--status requires --all for bulk archive.");

    if (positionals.length === 0) {
        printArchivedPlans(await checkoutPlanDocuments.open(getCwd()).archives());
        return;
    }

    if (positionals.length > 1) throw new Error(`Unexpected archive argument: ${positionals[1]}`);
    const target = await resolveActiveArchiveTarget(getCwd(), positionals[0]);
    const archived = await archiveObservedPlan(getCwd(), target, {
        reason: parsed.reason,
        force: Boolean(parsed.force),
    });
    console.log(`[RunWield] Archived ${positionals[0]} to ${archived.relativePath}`);
    await printArchiveRetentionNudge(getCwd());
}
