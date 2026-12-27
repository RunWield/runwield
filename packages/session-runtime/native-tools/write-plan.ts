import { defineTool } from "@earendil-works/pi-coding-agent";
import {
    hasPlanEdits,
    openPlanStore,
    planBodyHash,
    planTitle,
    type PlanCleanupReceipt,
    type WritePlan,
} from "@runwield/plan-store";
import { projects } from "@runwield/projects";
import { toolRegistry } from "@runwield/tools";
import { planSettingsFromTriage, planTriage, type TriageMeta } from "@runwield/workflow/state";
import { submitPlanForReview, type PlanReviewToolResult } from "../plan-review-submission.ts";
import { withReviewWriter } from "../plan-review.ts";
import { claimPlanningCheckout } from "../planning-checkout.ts";
import type { NativePlanSubmissionSession } from "../plan-review-submission/session.ts";

const { definition, prepareCleanup } = toolRegistry.get("write_plan");

interface PlanWriteReceipt {
    id?: string;
    name?: string;
    hash?: string;
    cleanup?: PlanCleanupReceipt;
}

type WritePlanDetails = (NonNullable<PlanReviewToolResult["details"]> & PlanWriteReceipt) | null;

export function createWritePlanTool(
    cwd: string,
    hostedSession: NativePlanSubmissionSession,
    triageMeta?: TriageMeta,
    agentName?: string,
) {
    return defineTool<typeof definition.parameters, WritePlanDetails>({
        ...definition,
        async execute(toolCallId, input, signal, onUpdate) {
            const cleanup = prepareCleanup(input);
            const { mode, userVerificationNote: _note, ...params } = input;
            const edits: WritePlan = params;
            if (cleanup && agentName !== "planner" && agentName !== "architect")
                throw new Error("Only Planner and Architect can clean up Plans.");
            if (!cleanup && !edits.id) {
                if (!edits.name?.trim() || !edits.body?.trim())
                    throw new Error("Give a new Plan a name and Markdown body.");
                if (edits.expectedHash !== undefined) throw new Error("An expected hash needs a saved Plan ID.");
                const settings = planSettingsFromTriage(triageMeta ?? {});
                // A child without its own target inherits its family's target.
                if (edits.parentId) delete settings.targetBranch;
                edits.settings = { ...settings, ...edits.settings };
            }
            if (mode === "review")
                return submitPlanForReview({
                    toolCallId,
                    edits,
                    hostedSession,
                    cwd,
                    triageMeta,
                    agentName,
                    signal,
                    onUpdate,
                });
            if (!cleanup && !hasPlanEdits(edits))
                throw new Error('No Plan changes supplied. Use read_plan to read, or mode: "review" to submit.');
            hostedSession.getManagedOperationCapability()?.assertLive();
            signal?.throwIfAborted();
            const project = cleanup || edits.id ? projects.inspect(cwd) : await projects.open(cwd);
            if (!project) throw new Error("No saved Project for this folder.");
            const identity = hostedSession.getManagedMetadata();
            if (identity && identity.projectId !== project.id)
                throw new Error("The Session belongs to a different Project.");
            const { plans } = openPlanStore(project);
            const writerFor = (id: string) => hostedSession.getPlanningWriter?.(project.id, id);
            if (cleanup) {
                const receipt = await plans.cleanup(cleanup, writerFor);
                const outcome = receipt.mode === "delete" ? "Deleted" : "Archived";
                const completion =
                    receipt.mode === "verify_and_archive" ? ` Recorded User Verification for ${receipt.id}.` : "";
                let text = `${outcome} Plan IDs: ${receipt.affectedIds.join(", ")}.${completion}`;
                try {
                    for (const id of receipt.affectedIds) await hostedSession.leaveDraft?.(id);
                } catch (error) {
                    text += ` Could not release the Session's draft writer: ${error instanceof Error ? error.message : String(error)}`;
                }
                return { content: [{ type: "text", text }], details: { id: receipt.id, cleanup: receipt } };
            }
            const writer = edits.id ? writerFor(edits.id) : undefined;
            const plan =
                !edits.id && agentName === "product-planner"
                    ? await plans.beginProductDraft(edits, undefined, cwd)
                    : await plans.write(edits, writer, cwd);
            const details = {
                id: plan.id,
                name: plan.name,
                hash: planBodyHash(plan.body),
                planTitle: planTitle(plan.body, plan.name),
            };
            let text = `Saved ${details.name} (${details.id})\nHash ${details.hash}`;
            const claimed = await claimPlanningCheckout(project, cwd, plan.id).catch((error: Error) => {
                text += "\nThe draft was saved, but its checkout link failed. Retry the save. " + error.message;
                return false;
            });
            if (claimed && !hostedSession.getPlanningWriter?.(project.id, plan.id)) {
                try {
                    await withReviewWriter(
                        plans,
                        plan,
                        `Planning ${plan.name}`,
                        () => Promise.resolve(false),
                        (writer, retain) =>
                            hostedSession.keepDraftOpen(project, { projectId: project.id, writer, retain }),
                    );
                } catch (error) {
                    text +=
                        "\nThe checkout was linked, but could not stay open for editing. " +
                        (error instanceof Error ? error.message : String(error));
                }
            }
            try {
                hostedSession.recordPlanAssociation({ planId: plan.id, planName: plan.name, purpose: "planning" });
            } catch (error) {
                text +=
                    "\nThe draft was saved, but its Session link failed. " +
                    (error instanceof Error ? error.message : String(error));
            }
            hostedSession.setWorkflowExecutionContext({
                planName: plan.name,
                triageMeta: planTriage(plan, triageMeta),
            });
            return { content: [{ type: "text", text }], details };
        },
    });
}
