import { checkoutPlanArchive, type BulkArchivePlansResult } from "@runwield/plans/checkout-archive";
import { checkoutPlanDocuments } from "@runwield/plans/checkout-plan-documents";
import { readLocalHomeStore } from "@runwield/plans/local-plan-owner";
import type { ArchivedPlanEntry } from "@runwield/plans/project-plan-catalog";

import { admitProjectWithIdentityChoice } from "../../../tui/project-identity-entry.ts";
import { discoverPlanDocumentRoot } from "@runwield/plans/checkout-plan-resolution";

/**
 * @module cmd/plans/archive
 * Archive, list, and restore saved Plans.
 */

import { parseArgs } from "../../args.ts";
import { CLI_BIN } from "@runwield/resources/cli-name";
import { getCwd } from "@runwield/resources/home";
import { formatArchiveRetentionNudge } from "./archive-retention-nudge.ts";
import {
    confirmMissingManagedProjectDirectory,
    confirmProjectDirectory,
    DirectoryStartupCanceled,
} from "../../../tui/directory-warning.ts";

async function confirmArchivePlanRoot(cwd: string, name: string): Promise<void> {
    const target = await discoverPlanDocumentRoot(cwd, name);
    const confirmed = target.missingExecutionCheckout
        ? await confirmMissingManagedProjectDirectory(target.path)
        : await confirmProjectDirectory(target.path);
    if (!confirmed) throw new DirectoryStartupCanceled("Project startup canceled");
    if (!(await admitProjectWithIdentityChoice(cwd))) throw new DirectoryStartupCanceled("Project startup canceled");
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

function printBulkArchiveResult(result: BulkArchivePlansResult, status: string): void {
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

function normalizePlanNameArgument(target: string): string {
    return target
        .trim()
        .replace(/^docs\/plans\//i, "")
        .replace(/\.md$/i, "");
}

async function resolveActiveArchiveTarget(cwd: string, target: string) {
    const normalized = normalizePlanNameArgument(target);
    const catalog = await checkoutPlanDocuments.open(cwd).list();
    const named = catalog.find((plan) => plan.name === normalized);
    const identified = catalog.filter((plan) => plan.attrs.planId === target);
    if (!named && identified.length > 1)
        throw new Error(`Duplicate planId values found for ${target}; use a Plan name instead.`);
    const selected = named ?? identified[0];
    const name = selected?.name ?? normalized;
    const observed = await checkoutPlanArchive.observeActive(cwd, name, selected);
    await confirmArchivePlanRoot(cwd, name);
    return observed;
}

export async function runPlansArchiveCommand(argv: string[]): Promise<void> {
    return await readLocalHomeStore(
        getCwd(),
        () => runPlansArchiveCommandInScope(argv, true),
        () => runPlansArchiveCommandInScope(argv, false),
    );
}

async function admitArchiveProject(cwd: string): Promise<boolean> {
    return (await confirmProjectDirectory(cwd)) && Boolean(await admitProjectWithIdentityChoice(cwd));
}

async function runPlansArchiveCommandInScope(argv: string[], hasPassiveOwner: boolean): Promise<void> {
    const cwd = getCwd();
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
        if (!hasPassiveOwner && !(await admitArchiveProject(cwd))) return;
        const source = await checkoutPlanArchive.observeArchived(cwd, target);
        if (!source) throw new Error(`Archived Plan not found: ${target}`);
        if (!(await admitArchiveProject(source.projectRoot))) return;
        const restored = await checkoutPlanArchive.restoreObserved(cwd, source);
        console.log(`[RunWield] Restored ${target} to ${restored.relativePath}`);
        return;
    }

    if (parsed.to !== undefined) throw new Error("Unexpected archive option: --to");

    if (parsed.all) {
        if (parsed.status === undefined) throw new Error("Missing --status for bulk archive.");
        if (positionals.length > 0) throw new Error(`Unexpected archive argument with --all: ${positionals[0]}`);
        const selection = await checkoutPlanArchive.prepareBulk(cwd, parsed.status);
        for (const name of selection.planNamesToConfirm) await confirmArchivePlanRoot(cwd, name);
        const result = await selection.archive({
            reason: parsed.reason,
            force: Boolean(parsed.force),
        });
        printBulkArchiveResult(result, parsed.status);
        if (result.archived.length > 0) await printArchiveRetentionNudge(cwd);
        if (result.failed.length > 0) throw new Error(`Bulk archive failed for ${result.failed.length} Plan(s).`);
        return;
    }

    if (parsed.status !== undefined) throw new Error("--status requires --all for bulk archive.");

    if (positionals.length === 0) {
        printArchivedPlans(await checkoutPlanDocuments.open(cwd).archives());
        return;
    }

    if (positionals.length > 1) throw new Error(`Unexpected archive argument: ${positionals[1]}`);
    if (!hasPassiveOwner && !(await admitArchiveProject(cwd))) return;
    if (
        parsed.force &&
        (await checkoutPlanArchive.abandonLostExecution(cwd, normalizePlanNameArgument(positionals[0])))
    )
        console.log(`[RunWield] The original execution of ${positionals[0]} is gone; recorded it as abandoned.`);
    const target = await resolveActiveArchiveTarget(cwd, positionals[0]);
    const archived = await checkoutPlanArchive.archiveObserved(cwd, target, {
        reason: parsed.reason,
        force: Boolean(parsed.force),
    });
    console.log(`[RunWield] Archived ${positionals[0]} to ${archived.relativePath}`);
    await printArchiveRetentionNudge(cwd);
}
