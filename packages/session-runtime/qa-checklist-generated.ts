import { toolRegistry } from "@runwield/tools";
import { type AgentToolResult, defineTool } from "@earendil-works/pi-coding-agent";
import { projects } from "@runwield/projects";
import { openPlanStore } from "@runwield/plan-store";
import { workflowEvents } from "@runwield/workflow/events";
import type { HostedSession } from "@runwield/session-runtime/host";

const definition = toolRegistry.get("qa_checklist_generated").definition;

type QaChecklistGeneratedDetails = {
    outcome: "recorded" | "already_present" | "rejected";
    relativePath?: string;
    reason?: string;
};

type QaChecklistGeneratedResult = AgentToolResult<QaChecklistGeneratedDetails>;

export type QaChecklistGeneratedToolOptions = {
    projectRoot: string;
    epicPlanName: string;
    childPlanName: string;
    childHeading: string;
    hostedSession?: HostedSession;
};

export function createQaChecklistGeneratedTool(options: QaChecklistGeneratedToolOptions) {
    const tool = defineTool<typeof definition.parameters, QaChecklistGeneratedDetails>({
        ...definition,

        async execute(toolCallId, params): Promise<QaChecklistGeneratedResult> {
            try {
                const { plans } = openPlanStore(await projects.open(options.projectRoot));
                const parent = await plans.get(options.epicPlanName);
                const entry = (await plans.list()).find(
                    (child) =>
                        child.parentId === parent.id &&
                        (child.name === options.childPlanName || child.id === options.childPlanName),
                );
                if (!entry) throw new Error("The checklist needs an existing child of this Epic.");
                const existing = options.hostedSession?.getActiveExecutionWorkflow()?.writer;
                const writer = existing?.id === entry.id ? existing : await plans.lock(entry.id, "QA checklist");
                let status: "recorded" | "already_present";
                try {
                    const current = await plans.checkWriter(writer);
                    if (current.state.manualQa) status = "already_present";
                    else {
                        await plans.advance(writer, {
                            type: "manual_qa",
                            markdown: options.childHeading + "\n\n" + params.checklistMarkdown,
                        });
                        status = "recorded";
                    }
                } finally {
                    if (existing !== writer) await plans.unlock(writer);
                }
                const result = { status, relativePath: "qa/" + entry.id };
                const details = { outcome: result.status, relativePath: result.relativePath };
                if (options.hostedSession) {
                    workflowEvents(options.hostedSession).publish({
                        toolCallId,
                        kind: "qa_checklist_generated",
                        payload: {
                            outcome: result.status,
                            qaName: options.childPlanName,
                            artifactPath: result.relativePath,
                        },
                    });
                }
                return {
                    content: [
                        {
                            type: "text",
                            text:
                                result.status === "already_present"
                                    ? `Manual QA checklist already exists in ${result.relativePath}.`
                                    : `Manual QA checklist recorded in ${result.relativePath}.`,
                        },
                    ],
                    details,
                };
            } catch (error) {
                const reason = error instanceof Error ? error.message : String(error);
                return {
                    content: [{ type: "text", text: `Manual QA checklist was not recorded: ${reason}` }],
                    details: { outcome: "rejected", reason },
                };
            }
        },
    });
    Object.assign(tool, { __runwieldQaChecklistOptions: options });
    return tool;
}
