import { defineTool } from "@earendil-works/pi-coding-agent";
import { hasPlanEdits, openPlanStore, planBodyHash, type WritePlan } from "@runwield/plan-store";
import { projects } from "@runwield/projects";
import { toolRegistry } from "@runwield/tools";
import { planSettingsFromTriage, planTriage, type TriageMeta } from "@runwield/workflow/state";
import { submitPlanForReview, type PlanReviewToolResult } from "../plan-review-submission.ts";
import { withReviewWriter } from "../plan-review.ts";
import { claimPlanningCheckout } from "../planning-checkout.ts";
import type { NativePlanSubmissionSession } from "../plan-review-submission/session.ts";

const { definition } = toolRegistry.get("write_plan");

interface DraftReceipt {
    id?: string;
    name?: string;
    hash?: string;
}

type WritePlanDetails = (NonNullable<PlanReviewToolResult["details"]> & DraftReceipt) | null;

export function createWritePlanTool(
    cwd: string,
    hostedSession: NativePlanSubmissionSession,
    triageMeta?: TriageMeta,
    agentName?: string,
) {
    return defineTool<typeof definition.parameters, WritePlanDetails>({
        ...definition,
        async execute(toolCallId, { mode, ...params }, signal, onUpdate) {
            const edits: WritePlan = params;
            if (!edits.id) {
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
            if (!hasPlanEdits(edits))
                throw new Error('No Plan changes supplied. Use read_plan to read, or mode: "review" to submit.');
            hostedSession.getManagedOperationCapability()?.assertLive();
            signal?.throwIfAborted();
            const project = edits.id ? projects.inspect(cwd) : await projects.open(cwd);
            if (!project) throw new Error("No saved Project for this folder.");
            const identity = hostedSession.getManagedMetadata();
            if (identity && identity.projectId !== project.id)
                throw new Error("The Session belongs to a different Project.");
            const { plans } = openPlanStore(project);
            const writer = edits.id ? hostedSession.getPlanningWriter?.(project.id, edits.id) : undefined;
            const plan = await plans.write(edits, writer, cwd);
            const details = { id: plan.id, name: plan.name, hash: planBodyHash(plan.body) };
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
