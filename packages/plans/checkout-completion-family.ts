import { checkoutWorkflowPreparation } from "./checkout-workflow-preparation.ts";
import { checkoutPlanDocuments } from "./checkout-plan-documents.ts";
import { projects } from "@runwield/projects";
import { checkoutPlanAccess } from "./checkout-access.ts";

import { captureForegroundProcess } from "@runwield/resources/process";
import { readFile as fsReadFile } from "node:fs/promises";
/** Child completion combines current definitions with already-published branch history. */
import { join } from "node:path";

import { listControllerDocumentWorktrees } from "./workflow-controller.ts";

export async function findCompletionSiblings(cwd: string, parentPlan: string) {
    if (checkoutPlanAccess.hasCanonicalAccess()) return await checkoutPlanDocuments.open(cwd).children(parentPlan);
    const primaryRoot = projects.checkout.primaryRoot(cwd);
    const primary = await checkoutPlanDocuments.open(primaryRoot).children(parentPlan);
    if (primaryRoot === cwd) return primary;
    const selected = await listControllerDocumentWorktrees(primaryRoot);
    const attempt = selected.find((entry) => entry.path === cwd);
    if (!attempt) return primary;
    const siblings = new Map(primary.map((child) => [child.name, child]));
    for (const child of await checkoutPlanDocuments.open(cwd).children(parentPlan)) {
        // A live or reopened sibling already has an authoritative document in the
        // primary catalog. Never replace it with another branch's copy.
        if (selected.some((entry) => entry.planName === child.name)) continue;
        if (child.attrs.status !== "validated" && child.attrs.status !== "verified") continue;
        const primaryChild = await checkoutPlanDocuments.open(primaryRoot).load(child.name);
        if (
            primaryChild &&
            (primaryChild.attrs.planId !== child.attrs.planId ||
                primaryChild.attrs.parentPlan !== child.attrs.parentPlan)
        )
            continue;
        if (await checkoutPlanDocuments.open(primaryRoot).archived(child.name)) continue;
        // The attempt's recorded target snapshot must contain this exact completed
        // document. A status edited into the checkout is not publication evidence.
        const committed = await captureForegroundProcess("git", {
            cwd,
            env: { GIT_NO_LAZY_FETCH: "1" },
            args: ["show", `${attempt.baseCommit}:docs/plans/${child.name}.md`],
        });
        if (
            committed.success &&
            new TextDecoder().decode(committed.stdout) ===
                (await fsReadFile(join(cwd, `docs/plans/${child.name}.md`), "utf8"))
        )
            siblings.set(child.name, child);
    }
    return [...siblings.values()];
}

/** A lifecycle action confirms publication before reading completion siblings. */
export async function prepareCompletionSiblings(cwd: string, parentPlan: string, childInTransaction?: string) {
    const primaryRoot = projects.checkout.primaryRoot(cwd);
    const definitions = new Map(
        (await checkoutPlanDocuments.open(primaryRoot).children(parentPlan)).map((child) => [child.name, primaryRoot]),
    );
    for (const child of await checkoutPlanDocuments.open(cwd).children(parentPlan)) definitions.set(child.name, cwd);
    // The selected retained child validates and prepares its own generation under the family locks.
    for (const [name, root] of definitions)
        if (name !== childInTransaction) await checkoutWorkflowPreparation.prepareWorkflow(root, name);
    return await findCompletionSiblings(cwd, parentPlan);
}
