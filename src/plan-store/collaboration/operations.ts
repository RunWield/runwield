import { checkoutWorkflowPreparation } from "@runwield/plans/checkout-workflow-preparation";
import { checkoutPlanLocations } from "@runwield/plans/checkout-plan-locations";
import { checkoutPlanDocuments } from "@runwield/plans/checkout-plan-documents";
import type { CollaborationIntent } from "@runwield/plans/collaboration-operation-receipts";
/** Named personal-owner collaboration operations. Network capabilities never come from the execution checkout. */
import type { CollaborationResult } from "@runwield/plans/collaboration-operation-receipts";
import type { PlanId } from "@runwield/plans";
import { projects } from "@runwield/projects";
import { selectLocalPlanAccess } from "@runwield/plans/checkout-access-host";
export async function executeCollaborationIntent(
    cwd: string,
    intent: CollaborationIntent,
    expectedPlanId?: PlanId,
    replayShareServer?: string,
    replayPushServer?: string,
): Promise<CollaborationResult> {
    if (intent.action === "share")
        return {
            action: "share",
            value: await (
                await import("./sharing.ts")
            ).executeOwnedPlanShare(cwd, intent.options, expectedPlanId, replayShareServer),
        };
    if (intent.action === "push")
        return {
            action: "push",
            value: await (
                await import("./push.ts")
            ).executeOwnedPlanPush(cwd, intent.options, expectedPlanId, replayPushServer),
        };
    if (intent.action === "pull")
        return {
            action: "pull",
            value: await (await import("./pull.ts")).executeOwnedPlanPull(cwd, intent.options, expectedPlanId),
        };
    if (!intent.options.force && !intent.options.confirmation)
        throw new Error("Unshare requires the execution terminal's explicit confirmation.");
    const result = await (
        await import("./unshare.ts")
    ).executeOwnedPlanUnshare(cwd, intent.options, undefined, expectedPlanId);
    if (result.action !== "removed")
        throw new Error("Unshare requires the execution terminal's explicit confirmation.");
    const { action: _action, ...value } = result;
    return { action: "unshare", value };
}

/** Collaboration edits personal documents; only local execution-account sources need workflow preparation. */
export async function prepareCollaborationPlan(cwd: string, name: string, planId?: PlanId): Promise<void> {
    if (projects.home.current()) {
        if (!(await checkoutPlanDocuments.open(cwd).load(name))) throw new Error("Collaboration Plan is unavailable.");
        return;
    }
    const selection = planId ? await selectLocalPlanAccess(cwd, planId, true) : undefined;
    await checkoutWorkflowPreparation.prepareWorkflow(cwd, name, selection);
}
export async function collaborationPlanLocation(cwd: string, name: string, options: { readOnly?: boolean } = {}) {
    if (projects.home.current()) return { documentRoot: cwd, plan: await checkoutPlanDocuments.open(cwd).load(name) };
    return options.readOnly
        ? await checkoutPlanLocations.inspect(cwd, name)
        : await checkoutPlanLocations.resolve(cwd, name);
}
