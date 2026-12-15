import { defineTool, type AgentToolResult } from "@earendil-works/pi-coding-agent";
import { openPlanStore, type WorkRecord } from "@runwield/plan-store";
import { projects } from "@runwield/projects";
import { toolRegistry } from "@runwield/tools";

const definition = toolRegistry.get("work_record_read").definition;

interface WorkRecordReadToolOptions {
    cwd: string;
    accessMode?: "current" | "all";
}

interface WorkRecordReadDetails {
    accessMode: "current" | "all";
    record: WorkRecord | null;
}

type WorkRecordReadResult = AgentToolResult<WorkRecordReadDetails> & { isError?: boolean };

export function createWorkRecordReadTool({ cwd, accessMode = "current" }: WorkRecordReadToolOptions) {
    return defineTool<typeof definition.parameters, WorkRecordReadDetails>({
        ...definition,
        async execute(_toolCallId, { recordId }): Promise<WorkRecordReadResult> {
            try {
                const project = projects.inspect(cwd);
                if (!project) throw new Error("No saved Project for this folder.");
                const id = recordId.trim().toLowerCase();
                const record = await openPlanStore(project).workRecords.get(id);
                if (record.id !== id || (accessMode === "current" && (record.archived || record.supersededBy)))
                    throw new Error(`No accessible Work Record with ID "${recordId}".`);
                const details = [
                    `Work Record: ${record.name} (${record.id})`,
                    ...(record.archived ? ["Archived"] : []),
                    ...(record.supersededBy ? [`Superseded by ${record.supersededBy}`] : []),
                    ...(record.planIds.length ? [`Source Plans: ${record.planIds.join(", ")}`] : []),
                ];
                return {
                    content: [{ type: "text", text: details.join("\n") + "\n\n" + record.body }],
                    details: { accessMode, record },
                };
            } catch (error) {
                return {
                    content: [{ type: "text", text: error instanceof Error ? error.message : String(error) }],
                    details: { accessMode, record: null },
                    isError: true,
                };
            }
        },
    });
}
