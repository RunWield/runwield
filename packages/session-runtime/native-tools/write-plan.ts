import { initialPlanSettings, type TriageMeta } from "@runwield/workflow/state";
import { createHash } from "node:crypto";
import { defineTool } from "@earendil-works/pi-coding-agent";
import { toolRegistry } from "@runwield/tools";
import { openPlanStore, type PlanWriter } from "@runwield/plan-store";
import { projects, type Project } from "@runwield/projects";
import { claimPlanningCheckout, planningCheckoutTarget } from "../planning-checkout.ts";
import { withReviewWriter } from "../plan-review.ts";
import type { PlanningPlanWriter } from "../runtime/workflow-options.ts";

const { definition } = toolRegistry.get("write_plan");

interface DraftReceipt {
    id: string;
    name: string;
    hash: string;
}

interface PlanningSession {
    recordPlanAssociation(association: { planId: string; planName: string; purpose: "planning" }): void;
    getPlanningWriter?(projectId: string, planId: string): PlanWriter | undefined;
    keepDraftOpen?(project: Project, lease: PlanningPlanWriter): Promise<void>;
}

const digest = (body: string) => createHash("sha256").update(body).digest("hex");

export function createWritePlanTool(cwd: string, session: PlanningSession, triage?: TriageMeta) {
    return defineTool<typeof definition.parameters, DraftReceipt>({
        ...definition,
        async execute(_callId, params) {
            const { id, name, body, expectedHash, type, parentId, dependencies } = params;
            if (!id && (!name?.trim() || !body?.trim())) throw new Error("Give a new Plan a name and Markdown body.");
            if (!id && expectedHash) throw new Error("An expected hash needs a saved Plan ID.");
            if (id && body === undefined && Object.keys(params).some((key) => key !== "id"))
                throw new Error("To read a draft, pass only its ID.");
            if (body !== undefined && !body.trim()) throw new Error("Write a nonempty Markdown body.");
            const { targetBranch, executionAgent, collaborationRecommendation } = params;
            if (id && (targetBranch || executionAgent || collaborationRecommendation))
                throw new Error("Supply initial settings only when writing a new Plan.");
            const project = id ? projects.inspect(cwd) : await projects.open(cwd);
            if (!project) throw new Error("No saved Project for this folder.");
            const { plans } = openPlanStore(project);
            const saved = id ? await plans.get(id) : undefined;
            if (id && id !== saved?.id) throw new Error("Use the stable Plan ID to read or update a draft.");
            if (body !== undefined && saved && digest(saved.body) !== expectedHash)
                throw new Error("Read the current Plan by ID before editing. Use the returned hash.");
            // A family child without its own target uses its family's target.
            const implicitTarget = id || parentId ? undefined : await planningCheckoutTarget(project, cwd);
            const input = { name, body: body!, type, parentId, dependencies, review: true };
            const plan = saved
                ? body === undefined
                    ? saved
                    : await plans.write(
                          { ...input, id: saved.id, expectedBody: saved.body },
                          session.getPlanningWriter?.(project.id, saved.id),
                      )
                : await plans.createPlanningDraft(
                      {
                          ...input,
                          initialSettings: initialPlanSettings({
                              ...triage,
                              targetBranch:
                                  targetBranch ?? (parentId ? undefined : (triage?.targetBranch ?? implicitTarget)),
                              executionAgent: executionAgent ?? triage?.executionAgent,
                              collaborationRecommendation:
                                  collaborationRecommendation ?? triage?.collaborationRecommendation,
                          }),
                      },
                      cwd,
                  );
            const details = { id: plan.id, name: plan.name, hash: digest(plan.body) };
            let text = `${plan.name} (${plan.id})\nHash ${details.hash}`;
            if (body === undefined) text += "\n\n" + plan.body;
            else {
                text = "Saved " + text;
                const claimed = await claimPlanningCheckout(project, cwd, plan.id).catch((error: Error) => {
                    text +=
                        "\nThe draft was saved, but its checkout link failed. Open it by ID to retry. " + error.message;
                    return false;
                });
                if (claimed && session.keepDraftOpen && !session.getPlanningWriter?.(project.id, plan.id)) {
                    try {
                        await withReviewWriter(
                            plans,
                            plan,
                            `Planning ${plan.name}`,
                            () => Promise.resolve(false),
                            (writer, retain) =>
                                session.keepDraftOpen!(project, { projectId: project.id, writer, retain }),
                        );
                    } catch (error) {
                        text +=
                            "\nThe checkout was linked, but could not stay open for editing. " +
                            (error instanceof Error ? error.message : String(error));
                    }
                }
                try {
                    session.recordPlanAssociation({ planId: plan.id, planName: plan.name, purpose: "planning" });
                } catch (error) {
                    text +=
                        "\nThe draft was saved, but its Session link failed. " +
                        (error instanceof Error ? error.message : String(error));
                }
            }
            return { content: [{ type: "text", text }], details };
        },
    });
}
