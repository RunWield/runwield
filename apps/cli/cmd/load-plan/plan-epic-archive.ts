import { checkoutPlanArchive } from "@runwield/plans/checkout-archive";
import { checkoutPlanDocuments } from "@runwield/plans/checkout-plan-documents";
/**
 * @module cmd/load-plan/plan-epic-archive
 * Archive a terminal Epic with its child Plans.
 */

import { CLI_BIN } from "@runwield/resources/cli-name";
import {
    compareChildPlansByOrder,
    isRecoverableWorktreeStatus,
    isTerminalArchivableStatus,
} from "@runwield/plans/format";

import { startBackgroundArchive } from "./archive-background.ts";
import { formatEpicProgressSummary } from "./plan-epic-children.ts";
import type { PlanFrontMatter } from "@runwield/plans";
import type { CheckoutPlanObservation } from "@runwield/plans/checkout-plan-locations";
import type { PlanListEntry } from "@runwield/plans/project-plan-catalog";
import type { UiAPI } from "../../../tui/api.ts";

export interface ArchiveEpicPlanRef {
    planName: string;
    revision?: string;
    attrs: PlanFrontMatter;
}

export interface ArchiveEpicOptions {
    projectRoot: string;
    plan: ArchiveEpicPlanRef;
    uiAPI: UiAPI;
}

function blockingWorktreePlans(plans: PlanListEntry[]): PlanListEntry[] {
    return plans.filter((entry) => isRecoverableWorktreeStatus(entry.attrs.worktreeStatus));
}

export async function archiveEpicWithChildren({ projectRoot, plan, uiAPI }: ArchiveEpicOptions): Promise<boolean> {
    if (!isTerminalArchivableStatus(plan.attrs.status)) {
        uiAPI.appendSystemMessage(
            `Epics with status ${plan.attrs.status} cannot be archived from this menu.`,
            true,
            "RunWield",
        );
        return false;
    }

    const loadedEpic = await checkoutPlanDocuments.open(projectRoot).load(plan.planName);
    if (!loadedEpic) {
        uiAPI.appendSystemMessage(`Epic not found: ${plan.planName}`, true, "RunWield");
        return false;
    }
    if (
        (plan.revision && loadedEpic.revision !== plan.revision) ||
        (plan.attrs.planId && loadedEpic.attrs.planId !== plan.attrs.planId) ||
        loadedEpic.attrs.status !== plan.attrs.status
    ) {
        uiAPI.appendSystemMessage("The selected Epic changed. Reload it before archiving.", true, "RunWield");
        return false;
    }
    const epicEntry: PlanListEntry = { name: plan.planName, path: loadedEpic.path, attrs: loadedEpic.attrs };
    const children = (await checkoutPlanDocuments.open(projectRoot).children(plan.planName)).sort(
        compareChildPlansByOrder,
    );
    const allPlans = [epicEntry, ...children];
    const blockers = blockingWorktreePlans(allPlans);
    if (blockers.length > 0) {
        const details = blockers.map((entry) => `${entry.name} (${entry.attrs.worktreeStatus})`).join(", ");
        uiAPI.appendSystemMessage(
            `Cannot archive Epic because these Plans have recoverable worktreeStatus values: ${details}. Resolve or abandon the worktrees before archiving.`,
            true,
            "RunWield",
        );
        return false;
    }

    const unfinishedChildren = children.filter((child) => !isTerminalArchivableStatus(child.attrs.status)).length;
    let observedEpic: CheckoutPlanObservation;
    let observedChildren: CheckoutPlanObservation[];
    try {
        observedEpic = await checkoutPlanArchive.observeActive(projectRoot, epicEntry.name, epicEntry);
        if (observedEpic.revision !== loadedEpic.revision)
            throw new Error("The selected Epic changed. Reload it before archiving.");
        observedChildren = await Promise.all(
            children.map((child) => checkoutPlanArchive.observeActive(projectRoot, child.name, child)),
        );
    } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        uiAPI.appendSystemMessage(reason, true, "RunWield");
        return false;
    }
    const confirmationMessage = [
        ...(children.length > 0 ? [formatEpicProgressSummary(children)] : []),
        `Archive Epic will archive ${children.length} child Plan(s) with the Epic. ${unfinishedChildren} child Plan(s) are not at a terminal archivable status.`,
        `Restore later with: ${CLI_BIN} plans archive restore <name>`,
    ].join("\n");
    uiAPI.appendSystemMessage(confirmationMessage, false, "RunWield");
    const answer = await uiAPI.promptSelect("Archive this Epic and its child Plans?", [
        { value: "confirm", label: "Archive Epic and child Plans" },
        { value: "cancel", label: "Cancel" },
    ]);
    if (answer !== "confirm") {
        uiAPI.appendSystemMessage("Epic archive canceled.", false, "RunWield");
        return false;
    }

    startBackgroundArchive({
        projectRoot,
        planName: plan.planName,
        uiAPI,
        archive: async () => {
            const { archived, cleanupMessage } = await checkoutPlanArchive.archiveEpicFamily(
                projectRoot,
                observedEpic,
                observedChildren,
            );
            if (cleanupMessage) uiAPI.appendSystemMessage(cleanupMessage, false, "RunWield");

            const archivedList = archived.map((entry) => `- ${entry.name}: ${entry.relativePath}`).join("\n");
            const archivedArtifacts = archived.flatMap((entry) => entry.artifacts || []);
            const artifactList =
                archivedArtifacts.length > 0
                    ? `\nMoved Epic Artifact(s):\n${archivedArtifacts
                          .map((entry) => `- ${entry.fileName}: ${entry.relativePath}`)
                          .join("\n")}`
                    : "";
            return `Archived Epic and child Plans:\n${archivedList}${artifactList}\nRestore with: ${CLI_BIN} plans archive restore <name>`;
        },
    });
    return true;
}
