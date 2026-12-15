import { checkoutPlanDocuments } from "@runwield/plans/checkout-plan-documents";
import { checkoutPlanAccess } from "@runwield/plans/checkout-access";
import { readLocalHomeStore } from "@runwield/plans/local-plan-owner";
import type { PlanListEntry as PlanEntry } from "@runwield/plans/project-plan-catalog";

import { runPlansHistoryCommand } from "./history.ts";
import { runPlansImportCommand } from "./import.ts";
/**
 * @module cmd/plans
 * List and manage saved Plans.
 */

import { DirectoryStartupCanceled } from "../../../tui/directory-warning.ts";
import { admitProjectWithIdentityChoice } from "../../../tui/project-identity-entry.ts";
import { parseArgs } from "../../args.ts";
import { getCwd } from "@runwield/resources/home";
import { countChildPlanProgress, groupPlanHierarchy } from "@runwield/plans/format";

import { printCommandHelp } from "../help/index.ts";
import { runPlansArchiveCommand } from "./archive.ts";
import { runPlansDoctorCommand } from "./doctor.ts";
import { runPlansPullCommand } from "./pull.ts";
import { runPlansPruneCommand } from "./prune.ts";
import { runPlansPushCommand } from "./push.ts";
import { runPlansReadCommand } from "./read.ts";
import { runPlansShareCommand } from "./share.ts";
import { runPlansUiCommand } from "./ui.ts";
import { runPlansUnshareCommand } from "./unshare.ts";
import { SYSTEM_BROWSER_PORT } from "@runwield/resources/browser";
import { enter } from "@runwield/project-runtime";

function isHelp(argv: string[]): boolean {
    return argv.includes("--help") || argv.includes("-h");
}

async function enterUnlessHelp(argv: string[]): Promise<void> {
    if (!isHelp(argv)) {
        const checkout = await admitProjectWithIdentityChoice(getCwd());
        if (!checkout) throw new DirectoryStartupCanceled("Project startup canceled");
        await enter(checkout);
    }
}

function formatChildProgress(children: PlanEntry[]): string {
    const { verified, active, failed, onHold, remaining, total } = countChildPlanProgress(children);
    const label = total === 1 ? "Planned Change" : "Planned Changes";
    const parts = [`${verified}/${total} ${label} verified`];
    if (active > 0) parts.push(`${active} active/implemented`);
    if (onHold > 0) parts.push(`${onHold} on hold`);
    if (remaining > 0) parts.push(`${remaining} remaining`);
    if (failed > 0) parts.push(`${failed} failed`);
    return parts.join(" — ");
}

function formatEpicCompletionState(epic: PlanEntry): string {
    if (epic.attrs.epicCompletionMode !== "done_enough") return "";
    return " — done enough for now";
}

async function printPlanDetails(cwd: string, plan: PlanEntry, indent: string): Promise<void> {
    if (plan.readAvailability?.kind === "pending") console.log(`${indent}${plan.readAvailability.message}`);
    console.log(
        `${indent}Status: ${plan.attrs.status} | Classification: ${plan.attrs.classification} | Complexity: ${plan.attrs.complexity}`,
    );
    if (plan.attrs.status === "on_hold") {
        console.log(`${indent}Held from: ${plan.attrs.heldFromStatus || "unknown"}`);
        if (plan.attrs.holdReason) console.log(`${indent}Reason: ${plan.attrs.holdReason}`);
    }
    console.log(`${indent}Summary: ${plan.attrs.summary || "(none)"}`);
    if (plan.attrs.worktreeId) {
        // A registry problem can hide the worktree summary but must leave the saved Plan visible.
        const attempt = await checkoutPlanAccess.readRecoveryAttempt(cwd, plan.attrs.planId).catch(() => null);
        if (attempt && attempt.id === plan.attrs.worktreeId) {
            console.log(`${indent}Worktree: ${attempt.status} (${attempt.branch})`);
        } else if (attempt !== undefined) {
            console.log(`${indent}Worktree: unavailable`);
        }
    }
    console.log(`${indent}Created: ${plan.attrs.createdAt}`);
}

async function printTopLevelPlan(cwd: string, plan: PlanEntry): Promise<void> {
    console.log(`  ${plan.name}`);
    await printPlanDetails(cwd, plan, "    ");
    console.log();
}

export async function runPlansCommand(argv: string[]): Promise<void> {
    return await readLocalHomeStore(
        getCwd(),
        () => runPlansCommandInStore(argv),
        () => runPlansCommandInStore(argv),
    );
}
async function runPlansCommandInStore(argv: string[]): Promise<void> {
    const [subcommand] = argv;
    if (subcommand === "history") return await runPlansHistoryCommand(argv.slice(1));
    if (subcommand === "import") {
        await runPlansImportCommand(argv.slice(1));
        return;
    }
    if (subcommand === "ui") {
        await runPlansUiCommand(argv.slice(1), { browser: SYSTEM_BROWSER_PORT });
        return;
    }
    if (subcommand === "archive") {
        await runPlansArchiveCommand(argv.slice(1));
        return;
    }
    if (subcommand === "doctor") {
        await runPlansDoctorCommand(argv.slice(1));
        return;
    }
    if (subcommand === "read") {
        await runPlansReadCommand(argv.slice(1));
        return;
    }
    if (subcommand === "share") {
        await enterUnlessHelp(argv.slice(1));
        await runPlansShareCommand(argv.slice(1));
        return;
    }
    if (subcommand === "pull") {
        await enterUnlessHelp(argv.slice(1));
        await runPlansPullCommand(argv.slice(1));
        return;
    }
    if (subcommand === "prune") {
        await enterUnlessHelp(argv.slice(1));
        await runPlansPruneCommand(argv.slice(1));
        return;
    }
    if (subcommand === "push") {
        await enterUnlessHelp(argv.slice(1));
        await runPlansPushCommand(argv.slice(1));
        return;
    }
    if (subcommand === "unshare") {
        await enterUnlessHelp(argv.slice(1));
        await runPlansUnshareCommand(argv.slice(1));
        return;
    }

    const parsed = parseArgs(argv, {
        boolean: ["help"],
        alias: { h: "help" },
    });

    if (parsed.help) {
        printCommandHelp("plans");
        return;
    }

    const cwd = getCwd();
    const plans = await checkoutPlanDocuments.open(cwd).list();
    if (plans.length === 0) {
        console.log("[RunWield] No saved plans found. Use wld plans import <file-or-folder> to import existing Plans.");
        return;
    }

    const { epics, childrenByParent, standalone, orphanChildren } = groupPlanHierarchy(plans);
    const activeEpics = epics.filter((epic) => epic.attrs.status !== "on_hold");
    const heldEpics = epics.filter((epic) => epic.attrs.status === "on_hold");
    const activeStandalone = standalone.filter((plan) => plan.attrs.status !== "on_hold");
    const heldStandalone = standalone.filter((plan) => plan.attrs.status === "on_hold");
    const activeOrphans = orphanChildren.filter((plan) => plan.attrs.status !== "on_hold");
    const heldOrphans = orphanChildren.filter((plan) => plan.attrs.status === "on_hold");

    console.log("\n[RunWield] Saved plans:\n");

    const printEpic = async (epic: PlanEntry): Promise<void> => {
        const children = childrenByParent.get(epic.name) || [];
        console.log(`  ${epic.name}`);
        await printPlanDetails(cwd, epic, "    ");
        console.log(`    Progress: ${formatChildProgress(children)}${formatEpicCompletionState(epic)}`);
        if (epic.attrs.epicDoneEnoughSummary) {
            console.log(`    Done enough: ${epic.attrs.epicDoneEnoughSummary}`);
        }
        if (children.length > 0) {
            console.log("    Planned Changes:");
            for (const child of children) {
                console.log(`      - ${child.name}`);
                await printPlanDetails(cwd, child, "        ");
            }
        }
        console.log();
    };

    if (activeEpics.length > 0) {
        console.log("Epics:");
        for (const epic of activeEpics) await printEpic(epic);
    }

    if (activeStandalone.length > 0) {
        console.log("Standalone plans:");
        for (const plan of activeStandalone) await printTopLevelPlan(cwd, plan);
    }

    if (activeOrphans.length > 0) {
        console.log("Orphaned child plans:");
        for (const plan of activeOrphans) await printTopLevelPlan(cwd, plan);
    }

    const onHoldPlans = [...heldEpics, ...heldStandalone, ...heldOrphans];
    if (onHoldPlans.length > 0) {
        console.log("On Hold:");
        for (const plan of onHoldPlans) {
            if (heldEpics.includes(plan)) await printEpic(plan);
            else await printTopLevelPlan(cwd, plan);
        }
    }
}
